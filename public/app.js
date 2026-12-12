const folderTree = document.getElementById("folderTree");
const refreshFoldersBtn = document.getElementById("refreshFolders");
const startZipBtn = document.getElementById("startZip");
const flattenFolderBtn = document.getElementById("flattenFolder");
const convert7zBtn = document.getElementById("convert7z");
const statusText = document.getElementById("statusText");
const refreshJobsBtn = document.getElementById("refreshJobs");
const jobsList = document.getElementById("jobsList");
const selectedFolderEl = document.getElementById("selectedFolder");
const deleteSourceAfterZipEl = document.getElementById("deleteSourceAfterZip");

let selectedFolder = "";

function formatStatus(status) {
  const cls = `status-pill status-${status}`;
  return `<span class="${cls}">${status}</span>`;
}

function getProgressPercent(job) {
  if (job.status === "completed") return 100;
  if (job.status === "failed" || job.status === "cancelled") return Math.max(0, job.progressPercent || 0);
  return Math.max(0, Math.min(100, job.progressPercent || 0));
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function renderConvertOutputs(job) {
  if (!Array.isArray(job.outputs) || job.outputs.length === 0) return "-";
  const items = job.outputs
    .map((o) => {
      const detail = o.status === "converted" ? `→ ${escapeHtml(o.output)}` : escapeHtml(o.error || "");
      return `<li><span class="mono">${escapeHtml(o.status)}</span> ${escapeHtml(o.source)} ${detail}</li>`;
    })
    .join("");
  return `<ul class="convert-outputs">${items}</ul>`;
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

  if (Array.isArray(node.children) && node.children.length > 0) {
    const ul = document.createElement("ul");
    ul.className = "tree-children";
    for (const child of node.children) {
      ul.appendChild(createNode(child));
    }
    li.appendChild(ul);
  }
  return li;
}

function renderTree(nodes) {
  folderTree.innerHTML = "";
  if (!nodes.length) {
    folderTree.textContent = "No folders available.";
    selectedFolder = "";
    selectedFolderEl.textContent = "(none)";
    return 0;
  }

  const root = document.createElement("ul");
  root.className = "tree-root";
  for (const node of nodes) {
    root.appendChild(createNode(node));
  }
  folderTree.appendChild(root);
  return nodes.length;
}

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(1)} ${units[i]}`;
}

async function loadFolders() {
  statusText.textContent = "Loading folders...";
  const res = await fetch("/api/folders");
  const data = await res.json();
  if (!res.ok) {
    statusText.textContent = `Failed to load folders: ${data.error || "Unknown error"}`;
    return;
  }

  const count = renderTree(data.tree);
  if (count === 0) {
    statusText.textContent = "No folders found under mounted /data directory.";
  } else {
    statusText.textContent = `Loaded folder tree from ${data.rootDir}`;
  }
}

async function loadJobs() {
  const res = await fetch("/api/jobs");
  const data = await res.json();
  if (!res.ok) {
    statusText.textContent = `Failed to load jobs: ${data.error || "Unknown error"}`;
    return;
  }

  jobsList.innerHTML = "";
  if (!Array.isArray(data.jobs) || data.jobs.length === 0) {
    jobsList.innerHTML = `<p class="status-text">No jobs yet.</p>`;
    return;
  }

  for (const job of data.jobs) {
    const item = document.createElement("details");
    item.className = "job-item";
    const progress = getProgressPercent(job);
    const isConvert = job.type === "convert-7z";
    const unit = isConvert ? "archives" : "entries";
    const progressLabel =
      job.totalEntries > 0 ? `${job.processedEntries}/${job.totalEntries} ${unit}` : "Preparing...";
    const download = isConvert
      ? renderConvertOutputs(job)
      : job.status === "completed" && job.outputFile
        ? `<a href="/api/download/${encodeURIComponent(job.outputFile)}" target="_blank" rel="noreferrer">${job.outputFile}</a>`
        : job.outputFile || "-";
    const action =
      job.status === "running" || job.status === "queued"
        ? `<button data-cancel-id="${job.id}" class="cancel-btn btn-danger">Cancel</button>`
        : "-";
    item.innerHTML = `
      <summary class="job-summary">
        <div class="job-summary-top">
          <span class="mono">${job.id.slice(0, 8)}</span>
          <span>${isConvert ? "[7z→zip] " : ""}${escapeHtml(job.sourceRelativePath)}</span>
          ${formatStatus(job.status)}
          <span class="job-progress-text">${progress}%</span>
        </div>
        <div class="progress-wrap">
          <div class="progress-bar" style="width: ${progress}%"></div>
        </div>
      </summary>
      <div class="job-details">
        <p><strong>${isConvert ? "Archives" : "Entries"}:</strong> ${progressLabel}</p>
        ${job.error && !(isConvert && job.outputs?.length) ? `<p><strong>Error:</strong> ${escapeHtml(job.error)}</p>` : ""}
        <p><strong>Delete Source:</strong> ${job.deleteSourceAfterZip ? "Yes" : "No"}</p>
        <p><strong>Size:</strong> ${formatBytes(job.bytesWritten)}</p>
        <p><strong>Output:</strong> ${download}</p>
        <p><strong>Action:</strong> ${action}</p>
      </div>
    `;
    jobsList.appendChild(item);
  }

  document.querySelectorAll(".cancel-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-cancel-id");
      const confirmed = window.confirm(`Cancel job ${id.slice(0, 8)}?`);
      if (!confirmed) {
        return;
      }
      const res = await fetch(`/api/jobs/${id}`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) {
        statusText.textContent = `Cancel failed: ${data.error || "Unknown error"}`;
      } else {
        statusText.textContent = `Job ${id.slice(0, 8)} cancelled and removed.`;
        await loadJobs();
      }
    });
  });
}

async function startJob() {
  const sourceRelativePath = selectedFolder;
  const deleteSourceAfterZip = deleteSourceAfterZipEl.checked;
  if (!sourceRelativePath) {
    statusText.textContent = "Select a folder first.";
    return;
  }

  statusText.textContent = `Starting zip job for "${sourceRelativePath}"...`;
  const res = await fetch("/api/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceRelativePath, deleteSourceAfterZip })
  });
  const data = await res.json();
  if (!res.ok) {
    statusText.textContent = `Failed to start job: ${data.error || "Unknown error"}`;
    return;
  }
  statusText.textContent = `Job ${data.job.id.slice(0, 8)} started.`;
  await loadJobs();
}

async function convert7z() {
  const sourceRelativePath = selectedFolder;
  const deleteSourceAfterZip = deleteSourceAfterZipEl.checked;
  if (!sourceRelativePath) {
    statusText.textContent = "Select a folder first.";
    return;
  }

  statusText.textContent = `Starting .7z conversion for "${sourceRelativePath}"...`;
  const res = await fetch("/api/convert-7z", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceRelativePath, deleteSourceAfterZip })
  });
  const data = await res.json();
  if (!res.ok) {
    statusText.textContent = `Failed to start conversion: ${data.error || "Unknown error"}`;
    return;
  }
  statusText.textContent = `Conversion job ${data.job.id.slice(0, 8)} started.`;
  await loadJobs();
}

async function flattenFolder() {
  const sourceRelativePath = selectedFolder;
  if (!sourceRelativePath) {
    statusText.textContent = "Select a folder first.";
    return;
  }

  statusText.textContent = `Flattening "${sourceRelativePath}"...`;
  const res = await fetch("/api/flatten", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceRelativePath })
  });
  const data = await res.json();
  if (!res.ok) {
    statusText.textContent = `Flatten failed: ${data.error || "Unknown error"}`;
    return;
  }
  statusText.textContent = `Moved "${data.movedFile}" out of "${data.fromFolder}" and deleted the empty folder.`;
  selectedFolder = "";
  selectedFolderEl.textContent = "(none)";
  document.querySelectorAll(".folder-btn.active").forEach((el) => el.classList.remove("active"));
  await loadFolders();
}

refreshFoldersBtn.addEventListener("click", () => {
  loadFolders().catch((err) => {
    statusText.textContent = `Folder refresh failed: ${err.message}`;
  });
});

startZipBtn.addEventListener("click", () => {
  startJob().catch((err) => {
    statusText.textContent = `Could not start zip: ${err.message}`;
  });
});

convert7zBtn.addEventListener("click", () => {
  convert7z().catch((err) => {
    statusText.textContent = `Could not start conversion: ${err.message}`;
  });
});

fetch("/api/health")
  .then((res) => res.json())
  .then((data) => {
    if (data.sevenZipAvailable === false) {
      convert7zBtn.disabled = true;
      convert7zBtn.title = "7-Zip is not installed on the server";
    }
  })
  .catch(() => {});

flattenFolderBtn.addEventListener("click", () => {
  flattenFolder().catch((err) => {
    statusText.textContent = `Flatten failed: ${err.message}`;
  });
});

refreshJobsBtn.addEventListener("click", () => {
  loadJobs().catch((err) => {
    statusText.textContent = `Job refresh failed: ${err.message}`;
  });
});

setInterval(() => {
  loadJobs().catch(() => {});
}, 3000);

loadFolders().catch((err) => {
  statusText.textContent = `Initial folder load failed: ${err.message}`;
});
loadJobs().catch(() => {});
