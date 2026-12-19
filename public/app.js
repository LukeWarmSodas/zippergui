const folderTree = document.getElementById("folderTree");
const statusText = document.getElementById("statusText");
const jobsList = document.getElementById("jobsList");
const selectedFolderEl = document.getElementById("selectedFolder");
const joinerDialog = document.getElementById("joinerDialog");
const splitList = document.getElementById("splitList");
const splitCount = document.getElementById("splitCount");
const deleteJoinRow = document.getElementById("deleteJoinRow");
const deleteJoinCheckbox = document.getElementById("deleteSourceAfterJoin");
const deleteJoinText = deleteJoinRow.querySelector("small");
const conversionDialog = document.getElementById("conversionDialog");
let selectedFolder = "";
let splitGroups = [];
let conversionSourceRelativePath = ".";
let conversionScopeLabel = "mounted data root";

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function renderConvertOutputs(job) {
  if (!Array.isArray(job.outputs) || job.outputs.length === 0) return "—";
  const items = job.outputs.map((output) => {
    const detail = output.status === "converted" ? `→ ${escapeHtml(output.output)}` : escapeHtml(output.error || "");
    return `<li><span class="mono">${escapeHtml(output.status)}</span> ${escapeHtml(output.source)} ${detail}</li>`;
  }).join("");
  return `<ul class="convert-outputs">${items}</ul>`;
}

function formatStatus(status) {
  return `<span class="status-pill status-${escapeHtml(status)}">${escapeHtml(status)}</span>`;
}

function getProgressPercent(job) {
  if (job.status === "completed") return 100;
  return Math.max(0, Math.min(100, job.progressPercent || 0));
}

function createNode(node) {
  const li = document.createElement("li");
  li.className = "tree-node";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "folder-btn";
  button.textContent = node.name;
  button.title = node.relativePath;
  button.addEventListener("click", () => {
    selectedFolder = node.relativePath;
    selectedFolderEl.textContent = selectedFolder;
    document.querySelectorAll(".folder-btn.active").forEach((el) => el.classList.remove("active"));
    button.classList.add("active");
  });
  li.appendChild(button);
  if (Array.isArray(node.children) && node.children.length) {
    const ul = document.createElement("ul");
    ul.className = "tree-children";
    node.children.forEach((child) => ul.appendChild(createNode(child)));
    li.appendChild(ul);
  }
  return li;
}

function renderTree(nodes) {
  folderTree.replaceChildren();
  if (!nodes.length) {
    folderTree.textContent = "No folders found under the mounted data root.";
    selectedFolder = "";
    selectedFolderEl.textContent = "None yet";
    return 0;
  }
  const root = document.createElement("ul");
  root.className = "tree-root";
  nodes.forEach((node) => root.appendChild(createNode(node)));
  folderTree.appendChild(root);
  return nodes.length;
}

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
  return `${value.toFixed(1)} ${units[index]}`;
}

async function loadFolders() {
  statusText.textContent = "Scanning your folders…";
  const res = await fetch("/api/folders");
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not load folders.");
  const count = renderTree(data.tree || []);
  statusText.textContent = count ? `Ready · ${count} top-level ${count === 1 ? "folder" : "folders"} found` : "Ready · add folders to your mounted data directory";
}

async function loadJobs() {
  const res = await fetch("/api/jobs");
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not load jobs.");
  jobsList.replaceChildren();
  if (!Array.isArray(data.jobs) || !data.jobs.length) {
    jobsList.innerHTML = '<div class="jobs-empty">Nothing in the queue yet. Your next archive starts here.</div>';
    return;
  }
  for (const job of data.jobs) {
    const item = document.createElement("details");
    item.className = "job-item";
    const progress = getProgressPercent(job);
    const isConvert = job.type === "convert" || job.type === "convert-7z";
    const progressLabel = job.totalEntries > 0 ? `${job.processedEntries}/${job.totalEntries} ${isConvert ? "archives" : "entries"}` : "Preparing…";
    const output = isConvert ? renderConvertOutputs(job) : job.status === "completed" && job.outputFile
      ? `<a href="/api/download/${encodeURIComponent(job.outputFile)}" target="_blank" rel="noreferrer">${escapeHtml(job.outputFile)}</a>`
      : escapeHtml(job.outputFile || "—");
    const action = job.status === "running" || job.status === "queued"
      ? `<button data-cancel-id="${escapeHtml(job.id)}" class="cancel-btn">Cancel job</button>` : "—";
    const tag = isConvert ? `[${job.auto ? "auto " : ""}${(job.formats || ["7z"]).join("/")}→zip] ` : "";
    item.innerHTML = `<summary class="job-summary"><div class="job-summary-top"><span class="mono">${escapeHtml(job.id.slice(0, 8))}</span><span class="job-name">${tag}${escapeHtml(job.sourceRelativePath)}</span>${formatStatus(job.status)}<span class="job-progress-text">${progress}%</span></div><div class="progress-wrap"><div class="progress-bar" style="width:${progress}%"></div></div></summary><div class="job-details"><p><strong>${isConvert ? "Archives" : "Entries"}:</strong> ${escapeHtml(progressLabel)}</p>${job.error && !(isConvert && job.outputs?.length) ? `<p><strong>Error:</strong> ${escapeHtml(job.error)}</p>` : ""}<p><strong>Delete source:</strong> ${job.deleteSourceAfterZip ? "Yes" : "No"}</p><p><strong>Size:</strong> ${formatBytes(job.bytesWritten)}</p><p><strong>Output:</strong> ${output}</p><p><strong>Action:</strong> ${action}</p></div>`;
    jobsList.appendChild(item);
  }
}

async function startJob() {
  if (!selectedFolder) { statusText.textContent = "Pick a folder first to start packing."; return; }
  statusText.textContent = `Packing “${selectedFolder}”…`;
  const res = await fetch("/api/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRelativePath: selectedFolder, deleteSourceAfterZip: document.getElementById("deleteSourceAfterZip").checked }) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not start ZIP job.");
  statusText.textContent = `Packing started · job ${data.job.id.slice(0, 8)}`;
  await loadJobs();
}

async function convertArchives() {
  const sourceRelativePath = conversionSourceRelativePath;
  const password = document.getElementById("conversionPassword").value;
  statusText.textContent = `Converting archives in ${conversionScopeLabel}…`;
  const res = await fetch("/api/convert", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRelativePath, deleteSourceAfterZip: document.getElementById("deleteSourceAfterZip").checked, password }) });
  const data = await res.json();
  if (!res.ok) { document.getElementById("conversionError").textContent = data.error || "Could not start archive conversion."; return; }
  document.getElementById("conversionPassword").value = "";
  closeConversion();
  statusText.textContent = `Conversion started · job ${data.job.id.slice(0, 8)}`;
  await loadJobs();
}

function openConversion() {
  conversionSourceRelativePath = selectedFolder || ".";
  conversionScopeLabel = selectedFolder ? `“${selectedFolder}”` : "the mounted data root";
  document.getElementById("conversionFolder").textContent = selectedFolder || "mounted data root";
  document.getElementById("conversionError").textContent = "";
  document.getElementById("conversionPassword").value = "";
  if (typeof conversionDialog.showModal === "function") conversionDialog.showModal();
  else conversionDialog.setAttribute("open", "");
  document.getElementById("conversionPassword").focus();
}

function closeConversion() {
  if (typeof conversionDialog.close === "function" && conversionDialog.open) conversionDialog.close();
  else conversionDialog.removeAttribute("open");
  document.getElementById("conversionPassword").value = "";
}

function renderAutoConvert(settings) {
  const autoConvert = document.getElementById("autoConvert");
  const deleteSource = document.getElementById("autoConvertDeleteSource");
  autoConvert.checked = settings.autoConvert;
  deleteSource.checked = settings.autoConvertDeleteSource;
  autoConvert.disabled = settings.formats.length === 0;
  deleteSource.disabled = !settings.deleteSourceAllowed;
  const excludeEl = document.getElementById("autoConvertExclude");
  // Don't overwrite the list while someone is editing it.
  if (document.activeElement !== excludeEl && !excludeEl.dataset.dirty) {
    excludeEl.value = (settings.autoConvertExclude || []).map((f) => `/${f}`).join("\n");
  }
  const notes = [];
  if (!settings.formats.length) notes.push("7-Zip is not installed, so conversion is unavailable.");
  else if (!settings.formats.includes("rar")) notes.push("This server can convert .7z files, but not .rar files.");
  if (!settings.deleteSourceAllowed) notes.push("Source deletion is disabled by server settings.");
  if (settings.autoConvertExclude?.length) notes.push(`Skipping ${settings.autoConvertExclude.length} folder${settings.autoConvertExclude.length === 1 ? "" : "s"}.`);
  if (settings.autoConvert) notes.push(`Watching · scans every ${Math.round(settings.scanIntervalMs / 1000)}s after files are unchanged for ${Math.round(settings.minAgeMs / 1000)}s.`);
  if (settings.lastError) notes.push(`Last error: ${settings.lastError}`);
  document.getElementById("autoConvertStatus").textContent = notes.join(" ");
}

async function loadSettings() {
  const res = await fetch("/api/settings");
  const data = await res.json();
  if (res.ok) renderAutoConvert(data.settings);
}

async function saveSettings(patch) {
  const res = await fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not save settings.");
  renderAutoConvert(data.settings);
}

async function flattenFolder() {
  if (!selectedFolder) { statusText.textContent = "Pick a folder first."; return; }
  statusText.textContent = `Moving the archive from “${selectedFolder}”…`;
  const res = await fetch("/api/flatten", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRelativePath: selectedFolder }) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not flatten folder.");
  statusText.textContent = `Moved ${data.movedFile} out of ${data.fromFolder}.`;
  selectedFolder = "";
  selectedFolderEl.textContent = "None yet";
  await loadFolders();
}

function renderSplitGroups() {
  splitList.replaceChildren();
  if (!splitGroups.length) {
    splitList.innerHTML = '<div class="split-empty">No complete split archives found. Add numbered parts like <span class="mono">backup.7z.001</span> and <span class="mono">backup.7z.002</span> under your data folder.</div>';
    splitCount.textContent = "0 complete archives";
    return;
  }
  splitCount.textContent = `${splitGroups.length} ${splitGroups.length === 1 ? "archive" : "archives"} found`;
  for (const [index, group] of splitGroups.entries()) {
    const label = document.createElement("label");
    label.className = "split-option";
    const fullName = `${group.directory === "." ? "" : `${group.directory}/`}${group.outputName}`;
    const totalSize = group.parts.reduce((sum, part) => sum + part.bytes, 0);
    label.innerHTML = `<input type="radio" name="splitArchive" value="${index}" ${index === 0 ? "checked" : ""}/><span class="split-option-content"><span class="split-title">${escapeHtml(fullName)}</span><span class="split-meta">${group.parts.length} parts · ${formatBytes(totalSize)} total</span><span class="split-parts">${group.parts.map((part) => escapeHtml(part.name)).join(" · ")}</span></span>`;
    splitList.appendChild(label);
  }
}

async function loadSplitArchives() {
  splitCount.textContent = "Scanning mounted files…";
  const res = await fetch("/api/split-archives");
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not scan split archives.");
  splitGroups = data.groups || [];
  deleteJoinCheckbox.disabled = !data.allowSourceDelete;
  deleteJoinRow.classList.toggle("disabled-option", !data.allowSourceDelete);
  deleteJoinText.textContent = data.allowSourceDelete
    ? "Only removes parts after the joined file is saved."
    : "Disabled by server settings · set ALLOW_SOURCE_DELETE=true to enable.";
  if (!data.allowSourceDelete) deleteJoinCheckbox.checked = false;
  renderSplitGroups();
}

async function joinSelected() {
  const selected = document.querySelector('input[name="splitArchive"]:checked');
  if (!selected) { splitCount.textContent = "Choose an archive to join first."; return; }
  const group = splitGroups[Number(selected.value)];
  const button = document.getElementById("joinSelected");
  button.disabled = true;
  button.textContent = "Joining parts…";
  try {
    const res = await fetch("/api/split-archives/join", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ relativePaths: group.parts.map((part) => part.relativePath), deleteSourceAfterJoin: deleteJoinCheckbox.checked, password: document.getElementById("joinPassword").value }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Could not join archive.");
    statusText.textContent = data.deletionWarning || `Joined ${data.outputRelativePath} from ${data.joinedParts} parts${data.deletedSources ? " · source parts deleted" : ""}.`;
    closeJoiner();
    document.getElementById("joinPassword").value = "";
    await loadSplitArchives();
  } catch (err) {
    splitCount.textContent = err.message;
  } finally {
    button.disabled = false;
    button.innerHTML = 'Join selected parts <span>↗</span>';
  }
}

document.getElementById("refreshFolders").addEventListener("click", () => loadFolders().catch((err) => { statusText.textContent = `Folder scan failed · ${err.message}`; }));
document.getElementById("startZip").addEventListener("click", () => startJob().catch((err) => { statusText.textContent = `Could not pack folder · ${err.message}`; }));
document.getElementById("flattenFolder").addEventListener("click", () => flattenFolder().catch((err) => { statusText.textContent = `Could not move archive · ${err.message}`; }));
document.getElementById("refreshJobs").addEventListener("click", () => loadJobs().catch((err) => { statusText.textContent = `Could not refresh jobs · ${err.message}`; }));
document.getElementById("convertArchives").addEventListener("click", openConversion);
document.getElementById("closeConversion").addEventListener("click", closeConversion);
document.getElementById("cancelConversion").addEventListener("click", closeConversion);
document.getElementById("startConversion").addEventListener("click", () => convertArchives().catch((err) => { document.getElementById("conversionError").textContent = err.message; }));
document.getElementById("autoConvert").addEventListener("change", (event) => saveSettings({ autoConvert: event.target.checked }).catch((err) => { document.getElementById("autoConvertStatus").textContent = err.message; }));
async function saveExcludeList() {
  const excludeEl = document.getElementById("autoConvertExclude");
  const autoConvertExclude = excludeEl.value.split("\n").map((line) => line.trim()).filter(Boolean);
  try {
    delete excludeEl.dataset.dirty;
    await saveSettings({ autoConvertExclude });
  } catch (err) {
    excludeEl.dataset.dirty = "1";
    document.getElementById("autoConvertStatus").textContent = err.message;
  }
}

document.getElementById("autoConvertExclude").addEventListener("input", (event) => { event.target.dataset.dirty = "1"; });
document.getElementById("saveExclude").addEventListener("click", () => saveExcludeList());
document.getElementById("excludeSelected").addEventListener("click", () => {
  const excludeEl = document.getElementById("autoConvertExclude");
  if (!selectedFolder) { document.getElementById("autoConvertStatus").textContent = "Pick a folder in the tree first."; return; }
  const lines = excludeEl.value.split("\n").map((line) => line.trim()).filter(Boolean);
  const entry = `/${selectedFolder}`;
  if (!lines.includes(entry)) lines.push(entry);
  excludeEl.value = lines.join("\n");
  saveExcludeList();
});
document.getElementById("autoConvertDeleteSource").addEventListener("change", (event) => saveSettings({ autoConvertDeleteSource: event.target.checked }).catch((err) => { document.getElementById("autoConvertStatus").textContent = err.message; }));
function openJoiner() {
  try {
    if (typeof joinerDialog.showModal === "function") joinerDialog.showModal();
    else joinerDialog.setAttribute("open", "");
  } catch (_err) {
    joinerDialog.setAttribute("open", "");
  }
  loadSplitArchives().catch((err) => { splitList.textContent = err.message; splitCount.textContent = "Scan failed"; });
}
function closeJoiner() {
  if (typeof joinerDialog.close === "function" && joinerDialog.open) joinerDialog.close();
  else joinerDialog.removeAttribute("open");
  document.getElementById("joinPassword").value = "";
}
document.getElementById("openJoiner").addEventListener("click", openJoiner);
document.getElementById("closeJoiner").addEventListener("click", closeJoiner);
document.getElementById("cancelJoiner").addEventListener("click", closeJoiner);
document.getElementById("refreshSplits").addEventListener("click", () => loadSplitArchives().catch((err) => { splitList.textContent = err.message; splitCount.textContent = "Scan failed"; }));
document.getElementById("joinSelected").addEventListener("click", joinSelected);
jobsList.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-cancel-id]");
  if (!button || !window.confirm(`Cancel job ${button.dataset.cancelId.slice(0, 8)}?`)) return;
  try {
    const res = await fetch(`/api/jobs/${encodeURIComponent(button.dataset.cancelId)}`, { method: "DELETE" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Cancel failed.");
    statusText.textContent = "Job cancelled and removed.";
    await loadJobs();
  } catch (err) { statusText.textContent = `Cancel failed · ${err.message}`; }
});

fetch("/api/health").then((res) => res.json()).then((data) => {
  const button = document.getElementById("convertArchives");
  if (!data.convertFormats?.length) { button.disabled = true; button.title = "7-Zip is not installed on the server"; }
  else if (!data.convertFormats.includes("rar")) button.title = "The server can convert .7z archives; RAR support is unavailable.";
}).catch(() => {});

setInterval(() => loadJobs().catch(() => {}), 3000);
setInterval(() => loadSettings().catch(() => {}), 10000);
loadFolders().catch((err) => { statusText.textContent = `Initial folder scan failed · ${err.message}`; });
loadJobs().catch(() => {});
loadSettings().catch(() => {});
