#!/usr/bin/env node
// Batch-convert .7z archives to .zip.
//
// Usage: node scripts/7z-to-zip.js [options] <file-or-folder>...
// See --help for options.

const fsp = require("fs/promises");
const path = require("path");
const { convert7zToZip, find7zFiles, findSevenZip, is7zFile, zipPathFor } = require("../lib/convert7z");

const HELP = `Convert .7z archives to .zip.

Usage: node scripts/7z-to-zip.js [options] <file-or-folder>...

Folders are scanned for .7z files (recursively unless --no-recursive).
Each archive becomes a .zip with the same name next to the original.

Options:
  --out-dir <dir>     Write zips to this folder instead of next to each .7z
  --delete-source     Delete each .7z after it converts successfully
  --overwrite         Replace existing .zip files (default: skip them)
  --no-recursive      Only look at the top level of folders
  --level <0-9>       Zip compression level (default: 9)
  --tmp-dir <dir>     Where to extract temporarily (default: system temp)
  --dry-run           List what would be converted, without converting
  -h, --help          Show this help

Requires 7-Zip on PATH (7zz, 7z or 7za), or SEVEN_ZIP_BIN set to its path.
Exit code is 1 if any archive fails.`;

function parseArgs(argv) {
  const opts = { inputs: [], recursive: true, overwrite: false, deleteSource: false, level: 9, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value.`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--out-dir":
        opts.outDir = path.resolve(next());
        break;
      case "--tmp-dir":
        opts.tmpDir = path.resolve(next());
        break;
      case "--level":
        opts.level = Number(next());
        if (!Number.isInteger(opts.level) || opts.level < 0 || opts.level > 9) {
          throw new Error("--level must be a whole number from 0 to 9.");
        }
        break;
      case "--delete-source":
        opts.deleteSource = true;
        break;
      case "--overwrite":
        opts.overwrite = true;
        break;
      case "--no-recursive":
        opts.recursive = false;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      default:
        if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
        opts.inputs.push(path.resolve(arg));
    }
  }
  return opts;
}

async function collectArchives(inputs, recursive) {
  const archives = new Set();
  for (const input of inputs) {
    const stat = await fsp.stat(input);
    if (stat.isDirectory()) {
      for (const file of await find7zFiles(input, { recursive })) archives.add(file);
    } else if (is7zFile(input)) {
      archives.add(input);
    } else {
      console.warn(`Skipping ${input}: not a .7z file.`);
    }
  }
  return [...archives];
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err.message}\n\n${HELP}`);
    return 2;
  }
  if (opts.help || opts.inputs.length === 0) {
    console.log(HELP);
    return opts.help ? 0 : 2;
  }
  if (!opts.dryRun && !findSevenZip()) {
    console.error("7-Zip was not found. Install it (7zz, 7z or 7za on PATH) or set SEVEN_ZIP_BIN.");
    return 2;
  }

  const archives = await collectArchives(opts.inputs, opts.recursive);
  if (archives.length === 0) {
    console.log("No .7z files found.");
    return 0;
  }
  if (opts.outDir) await fsp.mkdir(opts.outDir, { recursive: true });

  let converted = 0;
  let skipped = 0;
  let failed = 0;

  for (const [index, archive] of archives.entries()) {
    const outputPath = opts.outDir ? path.join(opts.outDir, path.basename(zipPathFor(archive))) : zipPathFor(archive);
    const label = `[${index + 1}/${archives.length}] ${archive}`;

    if (opts.dryRun) {
      console.log(`${label} -> ${outputPath}`);
      continue;
    }

    try {
      const { bytesWritten } = await convert7zToZip(archive, {
        outputPath,
        overwrite: opts.overwrite,
        deleteSource: opts.deleteSource,
        level: opts.level,
        tmpDir: opts.tmpDir
      });
      converted += 1;
      console.log(`${label} -> ${outputPath} (${(bytesWritten / 1024 / 1024).toFixed(1)} MB)`);
    } catch (err) {
      if (err.code === "EEXIST") {
        skipped += 1;
        console.log(`${label} skipped: ${err.message} Use --overwrite to replace it.`);
      } else {
        failed += 1;
        console.error(`${label} FAILED: ${err.message}`);
      }
    }
  }

  if (!opts.dryRun) {
    console.log(`\nDone. ${converted} converted, ${skipped} skipped, ${failed} failed.`);
  }
  return failed > 0 ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(err.message);
    process.exitCode = 1;
  }
);
