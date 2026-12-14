#!/usr/bin/env node
// Kept for compatibility: same as `archive-to-zip.js --formats 7z`.
process.argv.splice(2, 0, "--formats", "7z");
require("./archive-to-zip.js");
