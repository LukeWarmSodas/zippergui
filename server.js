const express = require("express");
const path = require("path");
const fs = require("fs");
const fsp = require("fs/promises");
const archiver = require("archiver");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const {
  FORMATS,
  availableFormats,
  archiveVolumes,
  convertArchiveToZip,
  describeArchive,
  findArchives,
  findSevenZip,
  testArchivePassword,
  zipPathFor
} = require("./lib/archiveToZip");

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT_DIR = process.env.ZIP_ROOT || "/data";
const OUTPUT_DIR = process.env.ZIP_OUTPUT_DIR || "/output";
const MAX_DEPTH = Number(process.env.MAX_BROWSE_DEPTH || 5);
const JOB_STORE_PATH = process.env.JOB_STORE_PATH || path.join(OUTPUT_DIR, "jobs.json");
const RETENTION_DAYS = Number(process.env.ZIP_RETENTION_DAYS || 7);
const RETENTION_SCAN_MS = Number(process.env.RETENTION_SCAN_MS || 60_000);
const ALLOW_SOURCE_DELETE = String(process.env.ALLOW_SOURCE_DELETE || "false").toLowerCase() === "true";
const CONVERT_TMP_DIR = process.env.CONVERT_TMP_DIR || path.join(OUTPUT_DIR, ".convert-tmp");
const SETTINGS_PATH = process.env.SETTINGS_PATH || path.join(OUTPUT_DIR, "settings.json");
const AUTO_CONVERT_SCAN_MS = Number(process.env.AUTO_CONVERT_SCAN_MS || 60_000);
// An archive must be unchanged (size and mtime) for this long before auto-convert touches it,
// so files that are still being copied or downloaded are left alone.
const AUTO_CONVERT_MIN_AGE_MS = Number(process.env.AUTO_CONVERT_MIN_AGE_MS || 120_000);

function envFlag(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return String(raw).toLowerCase() === "true";
}

// Defaults come from env vars; changes made in the UI are saved to SETTINGS_PATH and win.
const settings = {
  autoConvert: envFlag("AUTO_CONVERT", false),
  autoConvertDeleteSource: envFlag("AUTO_CONVERT_DELETE_SOURCE", false),
  // Folders (relative to ZIP_ROOT) that auto-convert never looks inside.
  autoConvertExclude: normalizeExcludeList((process.env.AUTO_CONVERT_EXCLUDE || "").split(/[,\n]/)).folders
};

// Turns user-entered folder paths into clean ZIP_ROOT-relative paths like "movies/raw".
// Accepts "/folder", "folder/", backslashes, and absolute paths under ZIP_ROOT.
function normalizeExcludeList(list) {
  const folders = [];
  const invalid = [];
  for (const raw of Array.isArray(list) ? list : []) {
    let value = String(raw ?? "").trim().replaceAll("\\", "/");
    if (!value) continue;
    const rootPrefix = ROOT_DIR.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
    if (value.replace(/\/+$/, "") + "/" === rootPrefix) value = "";
    else if (value.startsWith(rootPrefix)) value = value.slice(rootPrefix.length);
    if (!value) {
      invalid.push(String(raw).trim());
      continue;
    }
    value = path.posix.normalize(value.replace(/^\/+/, "")).replace(/\/+$/, "");
    if (!value || value === "." || value === ".." || value.startsWith("../")) {
      invalid.push(String(raw).trim());
      continue;
    }
    if (!folders.includes(value)) folders.push(value);
  }
  return { folders, invalid };
}

function isExcludedFromAutoConvert(absPath) {
  const rel = path.relative(ROOT_DIR, absPath).replaceAll("\\", "/");
  return settings.autoConvertExclude.some((folder) => rel === folder || rel.startsWith(`${folder}/`));
}

const jobs = new Map();
const activeJobs = new Map();
let httpServer = null;
let shuttingDown = false;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const ARCHIVE_EXTS = new Set([".zip", ".rar", ".7z", ".tar", ".gz", ".bz2", ".xz", ".tgz", ".tbz2", ".txz"]);

function isArchiveFile(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tar.bz2") || lower.endsWith(".tar.xz")) return true;
  return ARCHIVE_EXTS.has(path.extname(lower));
}

function safeResolve(baseDir, userPath = "") {
  const candidate = path.resolve(baseDir, userPath);
  const rel = path.relative(baseDir, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Path escapes allowed root.");
  }
  return candidate;
}

async function ensureDir(dirPath) {
  await fsp.mkdir(dirPath, { recursive: true });
}

function getJobsSnapshot() {
  return [...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function persistJobs() {
  const parent = path.dirname(JOB_STORE_PATH);
  await ensureDir(parent);
  const payload = JSON.stringify({ jobs: getJobsSnapshot() }, null, 2);
  await fsp.writeFile(JOB_STORE_PATH, payload, "utf8");
}

async function loadPersistedJobs() {
  try {
    const raw = await fsp.readFile(JOB_STORE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
    for (const job of list) {
      jobs.set(job.id, job);
    }
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.error("Failed to load persisted jobs:", err.message);
    }
  }
}

function makeJob(sourceRelativePath, deleteSourceAfterZip, type = "zip") {
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  return {
    id,
    type,
    sourceRelativePath,
    status: "queued",
    createdAt,
    startedAt: null,
    finishedAt: null,
    outputFile: null,
    bytesWritten: 0,
    processedEntries: 0,
    totalEntries: 0,
    progressPercent: 0,
    error: null,
    cancelledAt: null,
    deleteSourceAfterZip: Boolean(deleteSourceAfterZip)
  };
}

async function listDirectories(basePath, depth = 0, root = basePath) {
  if (depth > MAX_DEPTH) {
    return [];
  }

  const entries = await fsp.readdir(basePath, { withFileTypes: true });
  const dirs = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const absolute = path.join(basePath, entry.name);
    const relative = path.relative(root, absolute).replaceAll("\\", "/");
    const children = await listDirectories(absolute, depth + 1, root);
    dirs.push({
      name: entry.name,
      relativePath: relative,
      children
    });
  }

  dirs.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return dirs;
}

async function listSplitArchives(basePath = ROOT_DIR, root = ROOT_DIR) {
  const groups = new Map();
  async function visit(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) { await visit(absolute); continue; }
      if (!entry.isFile()) continue;
      const match = entry.name.match(/^(.*)\.(\d{3,})$/);
      if (!match) continue;
      const relativePath = path.relative(root, absolute).replaceAll("\\", "/");
      const key = `${path.dirname(relativePath)}/${match[1]}`;
      if (!groups.has(key)) groups.set(key, { base: match[1], directory: path.dirname(relativePath), parts: [] });
      const stats = await fsp.stat(absolute);
      groups.get(key).parts.push({ relativePath, name: entry.name, index: Number(match[2]), bytes: stats.size });
    }
  }
  await visit(basePath);
  return [...groups.values()]
    .map((group) => ({ ...group, parts: group.parts.sort((a, b) => a.index - b.index), outputName: group.parts[0].name.replace(/\.\d{3,}$/, "") }))
    .filter((group) => group.parts[0].index === 1 && group.parts.length > 1 && group.parts.every((part, index) => part.index === index + 1))
    .sort((a, b) => `${a.directory}/${a.base}`.localeCompare(`${b.directory}/${b.base}`));
}

function validateSplitParts(relativePaths) {
  if (!Array.isArray(relativePaths) || relativePaths.length < 2) throw new Error("Select at least two parts of a split archive.");
  const resolved = relativePaths.map((relativePath) => {
    if (typeof relativePath !== "string" || !relativePath.trim()) throw new Error("Invalid part path.");
    const absolute = safeResolve(ROOT_DIR, relativePath);
    const match = path.basename(absolute).match(/^(.*)\.(\d{3,})$/);
    if (!match) throw new Error("Selected files must be numbered archive parts (for example .001).");
    return { relativePath: relativePath.replaceAll("\\", "/"), absolute, base: match[1], directory: path.dirname(absolute), index: Number(match[2]) };
  }).sort((a, b) => a.index - b.index);
  const first = resolved[0];
  if (first.index !== 1 || resolved.some((part, i) => part.base !== first.base || part.directory !== first.directory || part.index !== i + 1)) {
    throw new Error("Select every part in order from .001 with no gaps, all from the same archive.");
  }
  if (new Set(relativePaths).size !== relativePaths.length) throw new Error("A part was selected more than once.");
  return resolved;
}

async function runZipJob(job) {
  const sourceAbs = safeResolve(ROOT_DIR, job.sourceRelativePath);
  const sourceStats = await fsp.stat(sourceAbs);
  if (!sourceStats.isDirectory()) {
    throw new Error("Selected path is not a directory.");
  }

  await ensureDir(OUTPUT_DIR);
  const folderName = path.basename(sourceAbs);
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const outputFile = `${folderName}-${stamp}.zip`;
  const outputPath = path.join(OUTPUT_DIR, outputFile);

  job.status = "running";
  job.startedAt = new Date().toISOString();
  job.outputFile = outputFile;
  job.bytesWritten = 0;
  job.processedEntries = 0;
  job.totalEntries = 0;
  job.progressPercent = 0;

  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputPath);
    const archive = archiver("zip", { zlib: { level: 9 } });
    activeJobs.set(job.id, { archive, output, outputPath });

    output.on("close", () => {
      activeJobs.delete(job.id);
      if (job.status === "cancelled") {
        resolve();
        return;
      }
      job.status = "completed";
      job.finishedAt = new Date().toISOString();
      job.bytesWritten = archive.pointer();
      job.progressPercent = 100;
      persistJobs().catch(() => {});
      resolve();
    });

    output.on("error", (err) => {
      activeJobs.delete(job.id);
      reject(err);
    });

    archive.on("warning", (err) => {
      if (err.code === "ENOENT") {
        return;
      }
      reject(err);
    });

    archive.on("error", (err) => {
      activeJobs.delete(job.id);
      reject(err);
    });

    archive.on("progress", (progress) => {
      job.bytesWritten = archive.pointer();
      const processed = progress?.entries?.processed ?? 0;
      const total = progress?.entries?.total ?? 0;
      job.processedEntries = processed;
      job.totalEntries = total;
      job.progressPercent = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;
    });

    archive.pipe(output);
    archive.directory(sourceAbs, false);
    archive.finalize().catch(reject);
  });

  if (job.status === "completed" && job.deleteSourceAfterZip) {
    try {
      await fsp.rm(sourceAbs, { recursive: true, force: true });
    } catch (err) {
      console.error(`[delete-source] failed to remove ${sourceAbs}: ${err.message}`);
    }
  }
}

function toRootRelative(absPath) {
  return path.relative(ROOT_DIR, absPath).replaceAll("\\", "/");
}

// Converts archives into a .zip next to each one. The job's source is either a folder
// (every matching archive under it, recursively) or a single archive file.
async function runConvertJob(job, password) {
  const sourceAbs = safeResolve(ROOT_DIR, job.sourceRelativePath);
  const formats = Array.isArray(job.formats) && job.formats.length ? job.formats : ["7z"];
  const controller = new AbortController();
  const active = { cancel: () => controller.abort(), done: null };
  activeJobs.set(job.id, active);

  const work = (async () => {
    const sourceStats = await fsp.stat(sourceAbs);
    const archives = sourceStats.isDirectory() ? await findArchives(sourceAbs, { formats }) : [sourceAbs];
    job.status = "running";
    job.startedAt = new Date().toISOString();
    job.totalEntries = archives.length;
    job.processedEntries = 0;
    job.progressPercent = 0;
    job.outputs = [];
    await persistJobs();

    if (archives.length === 0) {
      throw new Error(`No ${formats.map((f) => `.${f}`).join(" or ")} files found in this folder.`);
    }

    const failures = [];
    for (const [index, archive] of archives.entries()) {
      if (controller.signal.aborted) return;
      const entry = { source: toRootRelative(archive), output: null, status: "running", error: null };
      job.outputs.push(entry);
      try {
        const result = await convertArchiveToZip(archive, {
          tmpDir: CONVERT_TMP_DIR,
          deleteSource: job.deleteSourceAfterZip,
          signal: controller.signal,
          password,
          onProgress: ({ phase, percent }) => {
            const within = phase === "extract" ? percent / 2 : 50 + percent / 2;
            job.progressPercent = Math.min(99, Math.floor(((index + within / 100) / archives.length) * 100));
          }
        });
        entry.status = "converted";
        entry.output = toRootRelative(result.outputPath);
        job.bytesWritten += result.bytesWritten;
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err.code === "EEXIST") {
          entry.status = "skipped";
          entry.error = err.message;
        } else {
          entry.status = "failed";
          entry.error = err.message;
          failures.push(`${entry.source}: ${err.message}`);
        }
      }
      job.processedEntries = index + 1;
      job.progressPercent = Math.floor(((index + 1) / archives.length) * 100);
      persistJobs().catch(() => {});
    }

    job.finishedAt = new Date().toISOString();
    if (failures.length > 0) {
      job.status = "failed";
      job.error = `${failures.length} of ${archives.length} failed. ${failures.join(" | ")}`;
    } else {
      job.status = "completed";
      job.progressPercent = 100;
    }
    await persistJobs();
  })();

  active.done = work.catch(() => {});
  try {
    await work;
  } finally {
    activeJobs.delete(job.id);
  }
}

async function cancelJob(job) {
  if (job.status !== "running" && job.status !== "queued") {
    throw new Error("Only queued or running jobs can be cancelled.");
  }
  await forceStopAndDeleteJob(job);
  await persistJobs();
}

async function forceStopAndDeleteJob(job) {
  const active = activeJobs.get(job.id);
  job.status = "cancelled";
  if (active?.cancel) {
    // Convert jobs clean up their own temp folder and partial zip once aborted.
    active.cancel();
    await active.done;
    activeJobs.delete(job.id);
  } else if (active) {
    try {
      active.archive.abort();
    } catch (_err) {}

    try {
      active.output.destroy();
    } catch (_err) {}

    activeJobs.delete(job.id);

    if (active.outputPath) {
      try {
        await fsp.unlink(active.outputPath);
      } catch (err) {
        if (err.code !== "ENOENT") {
          console.error(`Failed to delete partial zip for ${job.id}:`, err.message);
        }
      }
    }
  }

  jobs.delete(job.id);
}

async function shutdownGracefully(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  if (autoState.timer) clearTimeout(autoState.timer);
  console.log(`Received ${signal}. Stopping active zip jobs before shutdown...`);

  const targets = [...jobs.values()].filter((job) => job.status === "running" || job.status === "queued");
  for (const job of targets) {
    await forceStopAndDeleteJob(job);
  }
  await persistJobs();

  if (!httpServer) {
    process.exit(0);
    return;
  }

  await new Promise((resolve) => {
    httpServer.close(() => resolve());
  });
  process.exit(0);
}

async function applyRetention() {
  if (RETENTION_DAYS <= 0) {
    return;
  }

  const cutoffMs = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const entries = await fsp.readdir(OUTPUT_DIR, { withFileTypes: true }).catch(() => []);

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".zip")) {
      continue;
    }
    const abs = path.join(OUTPUT_DIR, entry.name);
    try {
      const stat = await fsp.stat(abs);
      if (stat.mtimeMs < cutoffMs) {
        await fsp.unlink(abs);
      }
    } catch (_err) {}
  }
}

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    rootDir: ROOT_DIR,
    outputDir: OUTPUT_DIR,
    sevenZipAvailable: Boolean(findSevenZip()),
    convertFormats: availableFormats()
  });
});

app.get("/api/folders", async (_req, res) => {
  try {
    await ensureDir(ROOT_DIR);
    const tree = await listDirectories(ROOT_DIR, 0, ROOT_DIR);
    res.json({ rootDir: ROOT_DIR, tree });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/split-archives", async (_req, res) => {
  try {
    res.json({ groups: await listSplitArchives(), allowSourceDelete: ALLOW_SOURCE_DELETE });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/split-archives/join", async (req, res) => {
  let parts;
  try { parts = validateSplitParts(req.body?.relativePaths); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  const deleteSourceAfterJoin = Boolean(req.body?.deleteSourceAfterJoin) && ALLOW_SOURCE_DELETE;
  const password = typeof req.body?.password === "string" ? req.body.password.slice(0, 1024) : "";
  const outputPath = path.join(parts[0].directory, parts[0].base);
  const tempPath = `${outputPath}.${crypto.randomUUID()}.joining`;
  try {
    for (const part of parts) {
      const stats = await fsp.stat(part.absolute);
      if (!stats.isFile()) throw new Error("A selected part is not a file.");
    }
    try { await fsp.access(outputPath); return res.status(409).json({ error: `Output already exists: ${path.basename(outputPath)}` }); }
    catch (err) { if (err.code !== "ENOENT") throw err; }
    const output = fs.createWriteStream(tempPath, { flags: "wx" });
    for (const part of parts) await pipeline(fs.createReadStream(part.absolute), output, { end: false });
    output.end();
    await new Promise((resolve, reject) => { output.once("close", resolve); output.once("error", reject); });
    if (password) await testArchivePassword(tempPath, password);
    await fsp.rename(tempPath, outputPath);
    let deletedSources = false;
    let deletionWarning = null;
    if (deleteSourceAfterJoin) {
      const outcomes = await Promise.allSettled(parts.map((part) => fsp.unlink(part.absolute)));
      deletedSources = outcomes.every((outcome) => outcome.status === "fulfilled");
      if (!deletedSources) deletionWarning = "The archive was joined, but one or more source parts could not be deleted.";
    }
    return res.json({ outputRelativePath: path.relative(ROOT_DIR, outputPath).replaceAll("\\", "/"), joinedParts: parts.length, deletedSources, deletionWarning });
  } catch (err) {
    await fsp.unlink(tempPath).catch(() => {});
    return res.status(500).json({ error: `Join failed: ${err.message}` });
  }
});

app.post("/api/jobs", async (req, res) => {
  const sourceRelativePath = (req.body?.sourceRelativePath || "").trim();
  const deleteSourceAfterZip = Boolean(req.body?.deleteSourceAfterZip) && ALLOW_SOURCE_DELETE;
  if (!sourceRelativePath) {
    return res.status(400).json({ error: "sourceRelativePath is required." });
  }

  let sourceAbs;
  try {
    sourceAbs = safeResolve(ROOT_DIR, sourceRelativePath);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    const stats = await fsp.stat(sourceAbs);
    if (!stats.isDirectory()) {
      return res.status(400).json({ error: "Path is not a directory." });
    }
  } catch (_err) {
    return res.status(404).json({ error: "Directory does not exist." });
  }

  const job = makeJob(sourceRelativePath, deleteSourceAfterZip);
  jobs.set(job.id, job);
  await persistJobs();

  runZipJob(job).catch((err) => {
    if (job.status === "cancelled") {
      return;
    }
    job.status = "failed";
    job.finishedAt = new Date().toISOString();
    job.error = err.message;
    persistJobs().catch(() => {});
  });

  return res.status(202).json({ job });
});

app.get("/api/jobs", (_req, res) => {
  const all = getJobsSnapshot();
  res.json({ jobs: all });
});

app.get("/api/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: "Job not found." });
  }
  return res.json({ job });
});

app.delete("/api/jobs/:id", async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: "Job not found." });
  }

  try {
    await cancelJob(job);
    return res.json({ deletedJobId: req.params.id });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.get("/api/download/:file", (req, res) => {
  const fileName = req.params.file;
  if (!fileName.endsWith(".zip")) {
    return res.status(400).json({ error: "Invalid file name." });
  }
  const filePath = path.join(OUTPUT_DIR, fileName);
  return res.download(filePath);
});

function startConvertJob(job, password = "") {
  jobs.set(job.id, job);
  const run = runConvertJob(job, password).catch((err) => {
    if (job.status === "cancelled") {
      return;
    }
    job.status = "failed";
    job.finishedAt = new Date().toISOString();
    job.error = err.message;
    persistJobs().catch(() => {});
  });
  return run;
}

async function handleConvertRequest(req, res, defaultFormats) {
  const sourceRelativePath = (req.body?.sourceRelativePath || "").trim();
  const deleteSource = Boolean(req.body?.deleteSourceAfterZip) && ALLOW_SOURCE_DELETE;
  const password = typeof req.body?.password === "string" ? req.body.password.slice(0, 1024) : "";
  const requested = Array.isArray(req.body?.formats) ? req.body.formats.map((f) => String(f).toLowerCase()) : defaultFormats;
  if (!sourceRelativePath) {
    return res.status(400).json({ error: "sourceRelativePath is required." });
  }
  if (!findSevenZip()) {
    return res.status(500).json({ error: "7-Zip is not installed on the server (need 7zz, 7z or 7za, or SEVEN_ZIP_BIN)." });
  }
  const unknown = requested.filter((f) => !FORMATS.includes(f));
  if (unknown.length || requested.length === 0) {
    return res.status(400).json({ error: `formats must be a list containing ${FORMATS.join(" and/or ")}.` });
  }
  const supported = availableFormats();
  const formats = requested.filter((f) => supported.includes(f));
  if (formats.length === 0) {
    return res.status(500).json({ error: "The installed 7-Zip has no RAR support. Use an official 7-Zip build (7zz)." });
  }

  let sourceAbs;
  try {
    sourceAbs = safeResolve(ROOT_DIR, sourceRelativePath);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    const stats = await fsp.stat(sourceAbs);
    if (!stats.isDirectory()) {
      return res.status(400).json({ error: "Path is not a directory." });
    }
  } catch {
    return res.status(404).json({ error: "Directory does not exist." });
  }

  const job = makeJob(sourceRelativePath, deleteSource, "convert");
  job.formats = formats;
  startConvertJob(job, password);
  await persistJobs();
  return res.status(202).json({ job });
}

// Converts .7z and/or .rar files. Body: { sourceRelativePath, deleteSourceAfterZip, formats: ["7z", "rar"] }
app.post("/api/convert", (req, res) => handleConvertRequest(req, res, availableFormats()));

// Kept for compatibility: converts only .7z files.
app.post("/api/convert-7z", (req, res) => handleConvertRequest(req, res, ["7z"]));

app.get("/api/settings", (_req, res) => {
  res.json({ settings: getSettingsView() });
});

app.put("/api/settings", async (req, res) => {
  const body = req.body || {};
  if ("autoConvert" in body) settings.autoConvert = Boolean(body.autoConvert);
  if ("autoConvertDeleteSource" in body) settings.autoConvertDeleteSource = Boolean(body.autoConvertDeleteSource);
  if ("autoConvertExclude" in body) {
    const { folders, invalid } = normalizeExcludeList(body.autoConvertExclude);
    if (!Array.isArray(body.autoConvertExclude) || invalid.length) {
      return res.status(400).json({
        error: invalid.length
          ? `These aren't folders inside the data root: ${invalid.join(", ")}`
          : "autoConvertExclude must be a list of folder paths."
      });
    }
    settings.autoConvertExclude = folders;
  }
  try {
    await persistSettings();
  } catch (err) {
    return res.status(500).json({ error: `Failed to save settings: ${err.message}` });
  }
  if (settings.autoConvert) {
    scheduleAutoConvertScan(1000);
  }
  return res.json({ settings: getSettingsView() });
});

app.post("/api/flatten", async (req, res) => {
  const sourceRelativePath = (req.body?.sourceRelativePath || "").trim();
  if (!sourceRelativePath) {
    return res.status(400).json({ error: "sourceRelativePath is required." });
  }

  let sourceAbs;
  try {
    sourceAbs = safeResolve(ROOT_DIR, sourceRelativePath);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    const stats = await fsp.stat(sourceAbs);
    if (!stats.isDirectory()) {
      return res.status(400).json({ error: "Path is not a directory." });
    }
  } catch {
    return res.status(404).json({ error: "Directory does not exist." });
  }

  const entries = await fsp.readdir(sourceAbs, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isFile()) {
    return res.status(400).json({ error: "Folder must contain exactly one file (no subdirectories)." });
  }

  const fileName = entries[0].name;
  if (!isArchiveFile(fileName)) {
    return res.status(400).json({ error: `"${fileName}" is not a recognised archive format.` });
  }

  const fileSrc = path.join(sourceAbs, fileName);
  const parentAbs = path.dirname(sourceAbs);
  const fileDest = path.join(parentAbs, fileName);

  try {
    await fsp.stat(fileDest);
    return res.status(409).json({ error: `"${fileName}" already exists in the parent directory.` });
  } catch (err) {
    if (err.code !== "ENOENT") {
      return res.status(500).json({ error: err.message });
    }
  }

  try {
    await fsp.rename(fileSrc, fileDest);
  } catch (err) {
    return res.status(500).json({ error: `Failed to move file: ${err.message}` });
  }

  try {
    const remaining = await fsp.readdir(sourceAbs);
    if (remaining.length === 0) {
      await fsp.rmdir(sourceAbs);
    }
  } catch (err) {
    console.error(`[flatten] failed to remove folder ${sourceAbs}: ${err.message}`);
  }

  return res.json({ movedFile: fileName, fromFolder: sourceRelativePath });
});

// ---- Auto-convert -------------------------------------------------------------
// When enabled, ZIP_ROOT is scanned every AUTO_CONVERT_SCAN_MS for .7z/.rar files.
// Each archive that has stopped changing gets converted to a .zip next to it (one
// at a time, each as its own job), and the archive is deleted afterwards if
// "delete source" is on and ALLOW_SOURCE_DELETE=true.

const autoState = {
  seen: new Map(), // archive path -> signature from the previous scan
  failed: new Map(), // archive path -> signature when it failed (retried only once it changes)
  timer: null,
  scanning: false,
  lastScanAt: null,
  lastError: null
};

function getSettingsView() {
  return {
    autoConvert: settings.autoConvert,
    autoConvertDeleteSource: settings.autoConvertDeleteSource,
    autoConvertExclude: settings.autoConvertExclude,
    deleteSourceAllowed: ALLOW_SOURCE_DELETE,
    formats: availableFormats(),
    sevenZipAvailable: Boolean(findSevenZip()),
    scanIntervalMs: AUTO_CONVERT_SCAN_MS,
    minAgeMs: AUTO_CONVERT_MIN_AGE_MS,
    lastScanAt: autoState.lastScanAt,
    lastError: autoState.lastError
  };
}

async function loadSettings() {
  try {
    const parsed = JSON.parse(await fsp.readFile(SETTINGS_PATH, "utf8"));
    if (typeof parsed.autoConvert === "boolean") settings.autoConvert = parsed.autoConvert;
    if (typeof parsed.autoConvertDeleteSource === "boolean") settings.autoConvertDeleteSource = parsed.autoConvertDeleteSource;
    if (Array.isArray(parsed.autoConvertExclude)) settings.autoConvertExclude = normalizeExcludeList(parsed.autoConvertExclude).folders;
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.error("Failed to load settings:", err.message);
    }
  }
}

async function persistSettings() {
  await ensureDir(path.dirname(SETTINGS_PATH));
  await fsp.writeFile(SETTINGS_PATH, JSON.stringify(settings, null, 2), "utf8");
}

// size + mtime of every volume, so a file that is still being written (or a
// multi-volume set that is still growing) looks different on each scan.
async function archiveSignature(archivePath) {
  const volumes = await archiveVolumes(archivePath);
  let newestMtime = 0;
  const parts = [];
  for (const volume of volumes) {
    const stat = await fsp.stat(volume);
    newestMtime = Math.max(newestMtime, stat.mtimeMs);
    parts.push(`${path.basename(volume)}:${stat.size}:${stat.mtimeMs}`);
  }
  return { signature: parts.join("|"), newestMtime };
}

function isArchiveBusy(relativePath) {
  for (const job of jobs.values()) {
    if (job.status !== "running" && job.status !== "queued") continue;
    if (job.sourceRelativePath === relativePath) return true;
    if (job.outputs?.some((o) => o.source === relativePath && o.status === "running")) return true;
  }
  return false;
}

async function runAutoConvertScan() {
  if (!settings.autoConvert || shuttingDown || autoState.scanning) return;
  const formats = availableFormats();
  if (formats.length === 0) {
    autoState.lastError = "7-Zip is not installed, so nothing can be converted.";
    return;
  }

  autoState.scanning = true;
  try {
    // Numbered 7-Zip volumes (archive.7z.001, .002, ...) are joined by the
    // split archive tool. Feeding each first volume to auto-convert can fail
    // while the set is incomplete or still being copied, so keep them out.
    const archives = (await findArchives(ROOT_DIR, { formats, skipDir: isExcludedFromAutoConvert }))
      .filter((archive) => !/\.\d{3,}$/.test(path.basename(archive)));
    const previous = autoState.seen;
    autoState.seen = new Map();

    for (const archive of archives) {
      if (!settings.autoConvert || shuttingDown) break;
      let sig;
      try {
        sig = await archiveSignature(archive);
      } catch {
        continue; // vanished mid-scan
      }
      autoState.seen.set(archive, sig.signature);

      const stable = previous.get(archive) === sig.signature && Date.now() - sig.newestMtime >= AUTO_CONVERT_MIN_AGE_MS;
      if (!stable) continue;
      if (autoState.failed.get(archive) === sig.signature) continue;

      const relativePath = toRootRelative(archive);
      if (isArchiveBusy(relativePath)) continue;
      try {
        await fsp.access(zipPathFor(archive));
        continue; // a zip with that name is already there
      } catch {}

      const info = describeArchive(path.basename(archive));
      const job = makeJob(relativePath, settings.autoConvertDeleteSource && ALLOW_SOURCE_DELETE, "convert");
      job.formats = [info.format];
      job.auto = true;
      await startConvertJob(job);

      if (job.status === "failed") {
        autoState.failed.set(archive, sig.signature);
        console.error(`[auto-convert] ${relativePath} failed: ${job.error}`);
      } else if (job.status === "completed") {
        autoState.failed.delete(archive);
        console.log(`[auto-convert] converted ${relativePath}`);
      }
    }

    for (const key of autoState.failed.keys()) {
      if (!autoState.seen.has(key)) autoState.failed.delete(key);
    }
    autoState.lastError = null;
  } catch (err) {
    autoState.lastError = err.message;
    console.error("[auto-convert] scan failed:", err.message);
  } finally {
    autoState.scanning = false;
    autoState.lastScanAt = new Date().toISOString();
  }
}

function scheduleAutoConvertScan(delayMs = AUTO_CONVERT_SCAN_MS) {
  if (autoState.timer) clearTimeout(autoState.timer);
  autoState.timer = null;
  if (!settings.autoConvert || shuttingDown) return;
  autoState.timer = setTimeout(() => {
    autoState.timer = null;
    runAutoConvertScan().finally(() => scheduleAutoConvertScan());
  }, delayMs);
}

async function start() {
  await ensureDir(ROOT_DIR);
  await ensureDir(OUTPUT_DIR);
  await fsp.rm(CONVERT_TMP_DIR, { recursive: true, force: true }).catch(() => {});
  await loadPersistedJobs();
  await loadSettings();
  await applyRetention();
  setInterval(() => {
    applyRetention().catch((err) => {
      console.error("Retention scan failed:", err.message);
    });
  }, RETENTION_SCAN_MS);

  httpServer = app.listen(PORT, () => {
    console.log(`Zipper GUI listening on http://localhost:${PORT}`);
    console.log(`Source root: ${ROOT_DIR}`);
    console.log(`Zip output: ${OUTPUT_DIR}`);
    console.log(`Allow source deletion: ${ALLOW_SOURCE_DELETE}`);
    const formats = availableFormats();
    console.log(`7-Zip: ${findSevenZip() || "not found"} (can convert: ${formats.length ? formats.join(", ") : "nothing"})`);
    console.log(`Auto-convert: ${settings.autoConvert ? "on" : "off"}`);
    scheduleAutoConvertScan(5000);
  });
}

process.on("SIGINT", () => {
  shutdownGracefully("SIGINT").catch((err) => {
    console.error("Shutdown failed:", err);
    process.exit(1);
  });
});

process.on("SIGTERM", () => {
  shutdownGracefully("SIGTERM").catch((err) => {
    console.error("Shutdown failed:", err);
    process.exit(1);
  });
});

start().catch((err) => {
  console.error("Failed to start service:", err);
  process.exit(1);
});
