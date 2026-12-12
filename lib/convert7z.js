// Converts .7z archives to .zip.
//
// Extraction is done by the 7-Zip command line tool (7zz / 7z / 7za), since there
// is no maintained pure-JS 7z decoder. Re-packing into .zip uses `archiver`, the
// same library the zip jobs use.

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const archiver = require("archiver");

const SEVEN_ZIP_CANDIDATES = ["7zz", "7z", "7za"];

let cachedBinary;

// Returns the path/name of a usable 7-Zip binary, or null when none is installed.
// SEVEN_ZIP_BIN overrides auto-detection.
function findSevenZip() {
  if (cachedBinary !== undefined) {
    return cachedBinary;
  }
  const candidates = process.env.SEVEN_ZIP_BIN ? [process.env.SEVEN_ZIP_BIN] : SEVEN_ZIP_CANDIDATES;
  cachedBinary = null;
  for (const bin of candidates) {
    const probe = spawnSync(bin, ["i"], { stdio: "ignore", windowsHide: true });
    if (!probe.error) {
      cachedBinary = bin;
      break;
    }
  }
  return cachedBinary;
}

function is7zFile(name) {
  return name.toLowerCase().endsWith(".7z");
}

function zipPathFor(archivePath) {
  return archivePath.slice(0, -".7z".length) + ".zip";
}

// Finds .7z files under dirPath. Skips hidden folders such as our own temp dirs.
async function find7zFiles(dirPath, { recursive = true } = {}) {
  const found = [];
  const entries = await fsp.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (recursive && !entry.name.startsWith(".")) {
        found.push(...(await find7zFiles(abs, { recursive })));
      }
    } else if (entry.isFile() && is7zFile(entry.name)) {
      found.push(abs);
    }
  }
  found.sort();
  return found;
}

function extract7z(archivePath, destDir, { onProgress, signal } = {}) {
  const bin = findSevenZip();
  if (!bin) {
    return Promise.reject(
      new Error("7-Zip is not installed. Install 7zip/p7zip (7zz, 7z or 7za) or set SEVEN_ZIP_BIN.")
    );
  }

  return new Promise((resolve, reject) => {
    // -p with an unlikely password makes encrypted archives fail fast instead of prompting.
    const args = ["x", archivePath, `-o${destDir}`, "-y", "-bsp1", "-bso0", "-bse2", "-pzippergui-no-password"];
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stderr = "";

    const onAbort = () => child.kill("SIGKILL");
    if (signal) {
      if (signal.aborted) onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk) => {
      const matches = chunk.toString().match(/(\d{1,3})%/g);
      if (matches && onProgress) {
        onProgress(Math.min(100, parseInt(matches[matches.length - 1], 10)));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        reject(new Error("Cancelled."));
        return;
      }
      if (code === 0) {
        resolve();
        return;
      }
      const message = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" ");
      if (/wrong password|encrypted/i.test(stderr)) {
        reject(new Error("Archive is password-protected; it can't be converted automatically."));
        return;
      }
      reject(new Error(`7-Zip exited with code ${code}${message ? `: ${message}` : ""}`));
    });
  });
}

function zipDirectory(sourceDir, outputPath, { level = 9, onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputPath);
    const archive = archiver("zip", { zlib: { level } });
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const onAbort = () => {
      try {
        archive.abort();
      } catch (_err) {}
      output.destroy();
      fail(new Error("Cancelled."));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }

    output.on("close", () => {
      if (signal) signal.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      resolve(archive.pointer());
    });
    output.on("error", fail);
    archive.on("error", fail);
    archive.on("warning", (err) => {
      if (err.code !== "ENOENT") fail(err);
    });
    archive.on("progress", (progress) => {
      const processed = progress?.entries?.processed ?? 0;
      const total = progress?.entries?.total ?? 0;
      if (onProgress && total > 0) onProgress(Math.round((processed / total) * 100));
    });

    archive.pipe(output);
    archive.directory(sourceDir, false);
    archive.finalize().catch(fail);
  });
}

// Converts one .7z file into a .zip.
//
// options:
//   outputPath  where to write the zip (default: same folder and name, .zip extension)
//   tmpDir      parent for the temporary extraction folder (default: os.tmpdir())
//   overwrite   replace an existing zip (default: false, which throws)
//   deleteSource remove the .7z after a successful conversion (default: false)
//   level       zip compression level 0-9 (default: 9)
//   onProgress  called with { phase: "extract" | "zip", percent }
//   signal      AbortSignal to cancel
//
// Returns { outputPath, bytesWritten }.
async function convert7zToZip(archivePath, options = {}) {
  const {
    outputPath = zipPathFor(archivePath),
    tmpDir = os.tmpdir(),
    overwrite = false,
    deleteSource = false,
    level = 9,
    onProgress,
    signal
  } = options;

  if (!overwrite) {
    try {
      await fsp.access(outputPath);
      throw Object.assign(new Error(`${path.basename(outputPath)} already exists.`), { code: "EEXIST" });
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }

  await fsp.mkdir(tmpDir, { recursive: true });
  const workDir = path.join(tmpDir, `7z2zip-${crypto.randomUUID()}`);
  const partialPath = `${outputPath}.partial`;

  try {
    await fsp.mkdir(workDir, { recursive: true });
    await extract7z(archivePath, workDir, {
      signal,
      onProgress: (percent) => onProgress?.({ phase: "extract", percent })
    });
    const bytesWritten = await zipDirectory(workDir, partialPath, {
      level,
      signal,
      onProgress: (percent) => onProgress?.({ phase: "zip", percent })
    });
    await fsp.rename(partialPath, outputPath);

    if (deleteSource) {
      await fsp.unlink(archivePath);
    }
    return { outputPath, bytesWritten };
  } catch (err) {
    await fsp.rm(partialPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  findSevenZip,
  find7zFiles,
  is7zFile,
  zipPathFor,
  convert7zToZip
};
