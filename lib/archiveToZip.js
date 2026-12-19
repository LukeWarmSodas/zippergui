// Converts .7z and .rar archives to .zip.
//
// Extraction is done by the 7-Zip command line tool (7zz / 7z / 7za), since there
// is no maintained pure-JS decoder for either format. Re-packing into .zip uses
// `archiver`, the same library the zip jobs use.
//
// RAR needs a 7-Zip build that includes the RAR codec. The official 7-Zip
// builds do; some distro packages (Alpine's 7zip, Debian's 7zip) leave it out.

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const archiver = require("archiver");

const SEVEN_ZIP_CANDIDATES = ["7zz", "7z", "7za"];
const FORMATS = ["7z", "rar"];

let cachedBinary;
let cachedRarSupport;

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

// True when the installed 7-Zip can decompress RAR (its codec list has Rar5).
function sevenZipSupportsRar() {
  if (cachedRarSupport !== undefined) {
    return cachedRarSupport;
  }
  const bin = findSevenZip();
  cachedRarSupport = false;
  if (bin) {
    const probe = spawnSync(bin, ["i"], { encoding: "utf8", windowsHide: true });
    const codecs = (probe.stdout || "").split(/^Codecs:/m)[1] || "";
    cachedRarSupport = /\bRar5\b/.test(codecs);
  }
  return cachedRarSupport;
}

// Which formats can be converted with the tools installed right now.
function availableFormats() {
  if (!findSevenZip()) return [];
  return sevenZipSupportsRar() ? [...FORMATS] : ["7z"];
}

// Describes an archive file name, or returns null if it isn't one we convert.
// Multi-volume sets are handled through their first volume only:
//   name.7z.001, name.part1.rar (or part01...), name.rar (+ name.r00, name.r01...)
// Later volumes return null so they aren't converted twice.
function describeArchive(fileName) {
  const lower = fileName.toLowerCase();
  let m;
  if (lower.endsWith(".7z")) {
    return { format: "7z", baseName: fileName.slice(0, -3), volumePattern: null };
  }
  if ((m = /^(.*)\.7z\.(\d{3})$/i.exec(fileName))) {
    if (Number(m[2]) !== 1) return null;
    return { format: "7z", baseName: m[1], volumePattern: new RegExp(`^${escapeRegExp(m[1])}\\.7z\\.\\d{3}$`, "i") };
  }
  if ((m = /^(.*)\.part(\d+)\.rar$/i.exec(fileName))) {
    if (Number(m[2]) !== 1) return null;
    return { format: "rar", baseName: m[1], volumePattern: new RegExp(`^${escapeRegExp(m[1])}\\.part\\d+\\.rar$`, "i") };
  }
  if (lower.endsWith(".rar")) {
    const base = fileName.slice(0, -4);
    return { format: "rar", baseName: base, volumePattern: new RegExp(`^${escapeRegExp(base)}\\.(rar|r\\d{2})$`, "i") };
  }
  return null;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isConvertibleArchive(name, formats = FORMATS) {
  const info = describeArchive(name);
  return Boolean(info && formats.includes(info.format));
}

function zipPathFor(archivePath) {
  const info = describeArchive(path.basename(archivePath));
  const base = info ? info.baseName : path.basename(archivePath, path.extname(archivePath));
  return path.join(path.dirname(archivePath), `${base}.zip`);
}

// All files belonging to the archive (every volume of a multi-volume set).
async function archiveVolumes(archivePath) {
  const info = describeArchive(path.basename(archivePath));
  if (!info?.volumePattern) return [archivePath];
  const dir = path.dirname(archivePath);
  const names = await fsp.readdir(dir);
  const volumes = names.filter((n) => info.volumePattern.test(n)).map((n) => path.join(dir, n));
  return volumes.length ? volumes.sort() : [archivePath];
}

// Finds convertible archives under dirPath. Skips hidden folders such as our own temp dirs.
// skipDir(absPath) can return true to leave a folder (and everything under it) out.
async function findArchives(dirPath, { recursive = true, formats = FORMATS, skipDir } = {}) {
  const found = [];
  const entries = await fsp.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (recursive && !entry.name.startsWith(".") && !skipDir?.(abs)) {
        found.push(...(await findArchives(abs, { recursive, formats, skipDir })));
      }
    } else if (entry.isFile() && isConvertibleArchive(entry.name, formats)) {
      found.push(abs);
    }
  }
  found.sort();
  return found;
}


function extractArchive(archivePath, destDir, { onProgress, signal, password } = {}) {
  const bin = findSevenZip();
  if (!bin) {
    return Promise.reject(
      new Error("7-Zip is not installed. Install 7-Zip (7zz, 7z or 7za) or set SEVEN_ZIP_BIN.")
    );
  }
  const info = describeArchive(path.basename(archivePath));
  if (info?.format === "rar" && !sevenZipSupportsRar()) {
    return Promise.reject(
      new Error(`The installed 7-Zip (${bin}) has no RAR support. Install an official 7-Zip build (7zz) from 7-zip.org.`)
    );
  }

  return new Promise((resolve, reject) => {
    // -p with an unlikely password makes encrypted archives fail fast instead of prompting.
    const args = ["x", archivePath, `-o${destDir}`, "-y", "-bsp1", "-bso0", "-bse2", `-p${password || "zippergui-no-password"}`];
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
      if (/wrong password|encrypted|password/i.test(stderr)) {
        reject(new Error("Archive is password-protected; it can't be converted automatically."));
        return;
      }
      if (/missing volume/i.test(stderr)) {
        reject(new Error(`Multi-volume archive is incomplete: ${message}`));
        return;
      }
      if (/unsupported method/i.test(stderr)) {
        reject(new Error(`This 7-Zip build can't decode this archive (unsupported method). An official 7-Zip build (7zz) usually can.`));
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

// Converts one .7z or .rar file (or the first volume of a set) into a .zip.
//
// options:
//   outputPath  where to write the zip (default: same folder and name, .zip extension)
//   tmpDir      parent for the temporary extraction folder (default: os.tmpdir())
//   overwrite   replace an existing zip (default: false, which throws)
//   deleteSource remove the archive (all volumes) after a successful conversion (default: false)
//   level       zip compression level 0-9 (default: 9)
//   onProgress  called with { phase: "extract" | "zip", percent }
//   signal      AbortSignal to cancel
//
// Returns { outputPath, bytesWritten }.
async function convertArchiveToZip(archivePath, options = {}) {
  const {
    outputPath = zipPathFor(archivePath),
    tmpDir = os.tmpdir(),
    overwrite = false,
    deleteSource = false,
    level = 9,
    onProgress,
    signal,
    password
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
  const workDir = path.join(tmpDir, `tozip-${crypto.randomUUID()}`);
  const partialPath = `${outputPath}.partial`;

  try {
    await fsp.mkdir(workDir, { recursive: true });
    await extractArchive(archivePath, workDir, {
      signal,
      password,
      onProgress: (percent) => onProgress?.({ phase: "extract", percent })
    });
    const bytesWritten = await zipDirectory(workDir, partialPath, {
      level,
      signal,
      onProgress: (percent) => onProgress?.({ phase: "zip", percent })
    });
    await fsp.rename(partialPath, outputPath);

    if (deleteSource) {
      for (const volume of await archiveVolumes(archivePath)) {
        await fsp.unlink(volume);
      }
    }
    return { outputPath, bytesWritten };
  } catch (err) {
    await fsp.rm(partialPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function testArchivePassword(archivePath, password) {
  const bin = findSevenZip();
  if (!bin) return Promise.reject(new Error("Cannot verify the password because 7-Zip is not installed."));
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["t", archivePath, "-y", "-bso0", "-bse2", `-p${password}`], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) return resolve();
      if (/wrong password|encrypted|password/i.test(stderr)) return reject(new Error("That password did not unlock the archive."));
      const details = stderr.trim().split(/\r?\n/).slice(-2).join(" ");
      reject(new Error(`Archive verification failed${details ? `: ${details}` : ` (7-Zip exit ${code})`}`));
    });
  });
}

module.exports = {
  FORMATS,
  findSevenZip,
  sevenZipSupportsRar,
  availableFormats,
  describeArchive,
  isConvertibleArchive,
  zipPathFor,
  archiveVolumes,
  findArchives,
  convertArchiveToZip,
  testArchivePassword
};
