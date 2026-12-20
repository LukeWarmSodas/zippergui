# Zipper GUI

Web UI + API for creating ZIP archives from server-side folders in the background.

Designed to run in Docker so you can mount a folder, pick subfolders from the UI, queue jobs, and download finished zip files.

## Features

- Folder tree browser for mounted source directories
- Background zip jobs (non-blocking)
- Job statuses (`queued`, `running`, `completed`, `failed`, `cancelled`)
- Cancel running/queued jobs from the UI
- Optional delete-source-after-zip setting (disabled by default)
- Split archive joiner for numbered parts such as `backup.7z.001`, `backup.7z.002`
- Persisted job history (`jobs.json`)
- Optional zip retention cleanup (disabled in compose by default)
- Download completed archives directly from the jobs table
- Convert `.7z` and `.rar` archives to `.zip` (from the UI, the API, or a standalone script)
- Optional auto-convert: watch the data folder and convert new `.7z` / `.rar` files to `.zip` automatically, deleting the originals if you want

## Quick Start (Docker Compose)

1. Copy env template and set your image name:

```bash
cp .env.example .env
```

2. In `.env`, set:

- `IMAGE_NAME=ghcr.io/<your-org-or-user>/zippergui:latest`

3. Put folders you want to zip inside `./data` (or change `DATA_PATH`).
4. Start the app:

```bash
docker compose up -d
```

5. Open [http://localhost:3000](http://localhost:3000)
6. Generated zip files are written to `./output` (or your `OUTPUT_PATH`)

## Local Development (No Docker)

```bash
npm install
npm start
```

Then open `http://localhost:3000`.

## Publish Image with GitHub Actions

This repo includes `.github/workflows/docker-publish.yml` that builds and publishes to GHCR:

- On push to `main`
- On tags like `v1.2.3`
- On manual run (`workflow_dispatch`)

Published image name:

- `ghcr.io/<repo-owner>/zippergui:<tag>`

Default tags include:

- `latest` (default branch)
- branch name
- git tag (for release tags)
- short SHA

To allow pulling from another host, make sure the package visibility/access in GitHub is configured appropriately (public image, or authenticated pulls for private packages).

## How It Works

- The UI calls backend APIs to list folders and create jobs.
- A zip job is executed asynchronously with `archiver`.
- Job metadata is saved to `JOB_STORE_PATH`.
- Completed files are stored in `ZIP_OUTPUT_DIR`.
- If retention is enabled, old zip files are deleted on an interval.
- On shutdown signals (`SIGINT`/`SIGTERM`), running/queued jobs are force-stopped, removed from job history, and partial zip files are deleted before process exit.

## API

### `GET /api/health`

Returns service health and active root/output directories.

### `GET /api/folders`

Returns the browsable folder tree under `ZIP_ROOT`.

### `GET /api/split-archives`

Scans `ZIP_ROOT` for complete numbered split archives and returns their parts. Only contiguous sequences beginning at `.001` are listed.

### `POST /api/split-archives/join`

Joins a selected archive's ordered parts into one file beside the source parts. Existing output files are left untouched.

Request body:

```json
{
  "relativePaths": ["backups/backup.7z.001", "backups/backup.7z.002"],
  "deleteSourceAfterJoin": false,
  "password": ""
}
```

Joining is a byte concatenation and does not need a password. If `password` is provided, the completed archive is verified with 7-Zip before saving. Source parts are deleted only when `ALLOW_SOURCE_DELETE=true` and the joined output has been saved successfully.

### `POST /api/jobs`

Creates a new zip job.

Request body:

```json
{
  "sourceRelativePath": "my-folder/subfolder",
  "deleteSourceAfterZip": false
}
```

`deleteSourceAfterZip` is honored only when `ALLOW_SOURCE_DELETE=true`.

### `GET /api/jobs`

Returns all jobs (newest first).

### `GET /api/jobs/:id`

Returns one job by ID.

### `DELETE /api/jobs/:id`

Cancels a `queued` or `running` job, deletes any partial zip output, and removes the job from history.

### `POST /api/convert`

Starts a background job that converts every `.7z` and `.rar` file in a folder (and its subfolders) into a `.zip` with the same name, written next to the original. Use `"."` as `sourceRelativePath` to scan all of `ZIP_ROOT`. Multi-volume sets (`name.part1.rar`, `name.rar` + `name.r00`, `name.7z.001`) are converted once from their first volume. Existing `.zip` files are left alone and the archive is reported as skipped. Password-protected, damaged or incomplete archives are reported as failed and left in place.

Request body:

```json
{
  "sourceRelativePath": "my-folder",
  "deleteSourceAfterZip": false,
  "password": "",
  "formats": ["7z", "rar"]
}
```

`formats` is optional (default: every format the server's 7-Zip can handle). `password` is optional and is used only for this conversion request; it is not persisted with the job. `deleteSourceAfterZip` deletes each archive (all its volumes) after it converts, and is honored only when `ALLOW_SOURCE_DELETE=true`. The job shows up in `GET /api/jobs` with `type: "convert"` and an `outputs` list giving the result for each archive.

`POST /api/convert-7z` still works and converts only `.7z` files.

### `GET /api/settings` / `PUT /api/settings`

Reads or changes the auto-convert settings. `PUT` accepts `{ "autoConvert": true, "autoConvertDeleteSource": true, "autoConvertExclude": ["folder", "downloads/incoming"] }` (any of the fields), saves them to `SETTINGS_PATH`, and returns the current settings plus status (`formats`, `deleteSourceAllowed`, `lastScanAt`, `lastError`).

### `GET /api/download/:file`

Downloads a completed zip file.

## 7z / RAR to zip conversion

Extraction uses the 7-Zip command line tool. The Docker image installs the official static 7-Zip build (`7zz`), which includes RAR support; Alpine's own `7zip` package is built without RAR, so it isn't used. For local development, install 7-Zip yourself (`7zz`, `7z` or `7za` on `PATH`), or point `SEVEN_ZIP_BIN` at the executable. Some distro packages (Alpine, Debian) can't decode RAR. In that case only `.7z` is offered and the UI says so; the official builds from [7-zip.org](https://www.7-zip.org/) handle both.

### From the UI

Select a folder and click **Convert .7z / .rar to .zip**. Every `.7z` and `.rar` in that folder and its subfolders becomes a `.zip` next to it. Tick "Delete source after success" to remove the archives once converted (requires `ALLOW_SOURCE_DELETE=true`).

### Automatically

Tick **Automatically convert .7z / .rar files to .zip** in the Auto-convert card (or set `AUTO_CONVERT=true`). The server then scans `ZIP_ROOT` every `AUTO_CONVERT_SCAN_MS` and converts each archive it finds, one at a time, each as its own job in the jobs list. Numbered `.001`, `.002` volume files are excluded from auto-convert; use the split joiner for those. Auto-convert runs without a password, so password-protected archives need manual conversion from the UI. Tick **Delete the .7z / .rar after it converts** (or set `AUTO_CONVERT_DELETE_SOURCE=true`) to remove the originals, including every volume of a multi-volume set. Deleting also needs `ALLOW_SOURCE_DELETE=true`.

To avoid grabbing files that are still being copied or downloaded, an archive is only converted once its size and modification time haven't changed between two scans and it is at least `AUTO_CONVERT_MIN_AGE_MS` old. Archives that already have a `.zip` beside them are skipped. One that fails (password-protected, damaged, missing volumes) isn't retried until it changes, for example when a missing volume arrives.

To keep auto-convert out of certain folders, list them under **Skip these folders** in the converter card, one per line (for example `/folder`), then click **Save list**. You can also pick a folder in the tree and click **Skip selected folder**. Paths are relative to the data root, and archives anywhere inside a listed folder, including its subfolders, are ignored. Manual conversions with the Convert button aren't affected. The env var `AUTO_CONVERT_EXCLUDE` (comma-separated) sets the starting list.

Settings changed in the UI are saved to `SETTINGS_PATH` and override the env vars on restart.

### From the command line

```bash
npm run convert -- /path/to/folder-or-archive [more paths...]   # .7z and .rar
npm run convert-7z -- /path/...                                 # .7z only
npm run convert-rar -- /path/...                                # .rar only
# or
node scripts/archive-to-zip.js [options] <file-or-folder>...
```

Options:

- `--formats <list>` `7z`, `rar` or `7z,rar` (default: both, if 7-Zip supports RAR)
- `--out-dir <dir>` write zips to one folder instead of next to each archive
- `--delete-source` delete each archive (all volumes) after it converts successfully
- `--overwrite` replace existing `.zip` files (default: skip them)
- `--no-recursive` only scan the top level of folders
- `--level <0-9>` zip compression level (default: `9`)
- `--tmp-dir <dir>` where archives are extracted temporarily (default: system temp)
- `--dry-run` list what would be converted

The script exits with code `1` if any archive fails, so it can be used from cron or other automation. Inside the container:

```bash
docker compose exec zippergui npm run convert -- /data
```

## Configuration

Environment variables:

- `PORT` (default: `3000`)
- `ZIP_ROOT` (default: `/data`)
- `ZIP_OUTPUT_DIR` (default: `/output`)
- `MAX_BROWSE_DEPTH` (default: `5`)
- `JOB_STORE_PATH` (default: `/output/jobs.json`)
- `ZIP_RETENTION_DAYS` (default: `7`)
- `RETENTION_SCAN_MS` (default: `60000`)
- `ALLOW_SOURCE_DELETE` (default: `false`)
- `SEVEN_ZIP_BIN` (default: auto-detect `7zz`, `7z`, then `7za`)
- `CONVERT_TMP_DIR` (default: `<ZIP_OUTPUT_DIR>/.convert-tmp`, where archives are extracted during conversion; cleared on startup)
- `AUTO_CONVERT` (default: `false`) turn auto-convert on at startup
- `AUTO_CONVERT_DELETE_SOURCE` (default: `false`) delete archives after auto-convert (also needs `ALLOW_SOURCE_DELETE=true`)
- `AUTO_CONVERT_SCAN_MS` (default: `60000`) how often auto-convert scans
- `AUTO_CONVERT_MIN_AGE_MS` (default: `120000`) how long an archive must be unchanged before auto-convert touches it
- `AUTO_CONVERT_EXCLUDE` (default: empty) comma-separated folders, relative to `ZIP_ROOT`, that auto-convert skips
- `SETTINGS_PATH` (default: `<ZIP_OUTPUT_DIR>/settings.json`) where UI settings are saved

Compose-oriented variables (`.env`):

- `IMAGE_NAME` (image to deploy, e.g. `ghcr.io/acme/zippergui:latest`)
- `HOST_PORT` (host port mapped to container `3000`)
- `DATA_PATH` (host path mounted to `/data`)
- `OUTPUT_PATH` (host path mounted to `/output`)

### Retention Behavior

- `ZIP_RETENTION_DAYS=0` disables retention cleanup
- `ZIP_RETENTION_DAYS>0` deletes `.zip` files older than N days
- In this repo's `docker-compose.yml`, retention is currently `0` by default (disabled)

## Volumes in Compose

- `./data:/data` -> source folders to zip
- `./output:/output` -> generated zip files + persisted job history
