#!/usr/bin/env node
// Batch-convert .7z and .rar archives to .zip.
//
// Usage: node scripts/archive-to-zip.js [options] <file-or-folder>...
// See --help for options.

const fsp = require("fs/promises");
const path = require("path");
const {
  FORMATS,
  availableFormats,
  convertArchiveToZip,
  describeArchive,
  findArchives,
  findSevenZip,
  isConvertibleArchive,
  zipPathFor
} = require("../lib/archiveToZip");

const HELP = `Convert .7z and .rar archives to .zip.

Usage: node scripts/archive-to-zip.js [options] <file-or-folder>...

Folders are scanned for archives (recursively unless --no-recursive).
Each archive becomes a .zip with the same name next to the original.
Multi-volume sets (name.part1.rar, name.rar + name.r00, name.7z.001) are
converted once, from their first volume.

Options:
  --out-dir <dir>     Write zips to this folder instead of next to each .7z
  --formats <list>    Which archive types to convert: 7z, rar or 7z,rar
                      (default: both, or 7z only if 7-Zip lacks RAR support)
  --delete-source     Delete each archive (all volumes) after it converts
  --overwrite         Replace existing .zip files (default: skip them)
  --no-recursive      Only look at the top level of folders
  --level <0-9>       Zip compression level (default: 9)
  --tmp-dir <dir>     Where to extract temporarily (default: system temp)
  --dry-run           List what would be converted, without converting
  -h, --help          Show this help

Requires 7-Zip on PATH (7zz, 7z or 7za), or SEVEN_ZIP_BIN set to its path.
RAR needs a 7-Zip build with the RAR codec (official 7-Zip builds have it).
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
      case "--formats":
        opts.formats = next()
          .split(",")
          .map((f) => f.trim().toLowerCase().replace(/^\./, ""))
          .filter(Boolean);
        if (opts.formats.length === 0 || opts.formats.some((f) => !FORMATS.includes(f))) {
          throw new Error(`--formats must be a comma-separated list of: ${FORMATS.join(", ")}.`);
        }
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

async function collectArchives(inputs, recursive, formats) {
  const archives = new Set();
  for (const input of inputs) {
    const stat = await fsp.stat(input);
    if (stat.isDirectory()) {
      for (const file of await findArchives(input, { recursive, formats })) archives.add(file);
    } else if (isConvertibleArchive(path.basename(input), formats)) {
      archives.add(input);
    } else if (describeArchive(path.basename(input))) {
      console.warn(`Skipping ${input}: format not selected with --formats.`);
    } else {
      console.warn(`Skipping ${input}: not a .7z/.rar file (or not the first volume of a set).`);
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

  let formats = opts.formats;
  if (!formats) {
    formats = opts.dryRun || !findSevenZip() ? [...FORMATS] : availableFormats();
    if (!opts.dryRun && !formats.includes("rar")) {
      console.warn("Note: this 7-Zip has no RAR support, so only .7z files will be converted.");
    }
  }

  const archives = await collectArchives(opts.inputs, opts.recursive, formats);
  if (archives.length === 0) {
    console.log("No matching archives found.");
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
      const { bytesWritten } = await convertArchiveToZip(archive, {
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
