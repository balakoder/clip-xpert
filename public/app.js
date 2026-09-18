const form = document.getElementById("form");
const submitBtn = document.getElementById("submitBtn");

const progressPanel = document.getElementById("progressPanel");
const uploadBar = document.getElementById("uploadBar");
const uploadPct = document.getElementById("uploadPct");
const convBar = document.getElementById("convBar");
const convPct = document.getElementById("convPct");
const convLabel = document.getElementById("convLabel");
const statusMsg = document.getElementById("statusMsg");

const results = document.getElementById("results");
const clipList = document.getElementById("clipList");

// Reflect AI availability from the server.
fetch("/api/health")
  .then((r) => r.json())
  .then((h) => {
    const hint = document.getElementById("aiHint");
    if (h.aiEnhancement) hint.textContent = "(AI backend ready)";
    else hint.textContent = "(no AI backend configured — will error if used)";
  })
  .catch(() => {});

function setUpload(pct) {
  uploadBar.style.width = pct + "%";
  uploadPct.textContent = Math.round(pct) + "%";
}
function setConv(pct) {
  convBar.style.width = pct + "%";
  convPct.textContent = Math.round(pct) + "%";
}
function setStatus(text, isError = false) {
  statusMsg.textContent = text;
  statusMsg.classList.toggle("error", isError);
}

form.addEventListener("submit", (e) => {
  e.preventDefault();

  const fileInput = document.getElementById("video");
  if (!fileInput.files.length) {
    progressPanel.classList.remove("hidden");
    setStatus("Please choose a video file.", true);
    return;
  }

  // Reset UI.
  submitBtn.disabled = true;
  progressPanel.classList.remove("hidden");
  results.classList.add("hidden");
  clipList.innerHTML = "";
  setUpload(0);
  setConv(0);
  convLabel.textContent = "Conversion";
  setStatus("Uploading…");

  const fd = new FormData(form);

  // Use XHR so we get real upload progress events.
  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/upload");

  xhr.upload.onprogress = (ev) => {
    if (ev.lengthComputable) setUpload((ev.loaded / ev.total) * 100);
  };
  xhr.upload.onload = () => {
    setUpload(100);
    setStatus("Upload complete. Processing…");
  };

  xhr.onload = () => {
    let data;
    try { data = JSON.parse(xhr.responseText); } catch { data = {}; }
    if (xhr.status >= 200 && xhr.status < 300 && data.jobId) {
      listenForProgress(data.jobId);
    } else {
      setStatus(data.error || "Upload failed.", true);
      submitBtn.disabled = false;
    }
  };
  xhr.onerror = () => {
    setStatus("Network error during upload.", true);
    submitBtn.disabled = false;
  };

  xhr.send(fd);
});

function listenForProgress(jobId) {
  const es = new EventSource(`/api/progress/${jobId}`);

  es.onmessage = (ev) => {
    let d;
    try { d = JSON.parse(ev.data); } catch { return; }

    if (d.percent != null) setConv(d.percent);
    if (d.phase === "enhancing") convLabel.textContent = "AI enhancement";
    else if (d.phase === "converting") convLabel.textContent = "Conversion";
    if (d.message) setStatus(d.message, d.status === "error");

    if (d.status === "done") {
      es.close();
      submitBtn.disabled = false;
      renderClips(d.clips);
      // Reset the form (clears the selected input file) and refresh the library.
      form.reset();
      document.querySelector('#position').value = "top-left";
      loadLibrary();
    } else if (d.status === "error") {
      es.close();
      submitBtn.disabled = false;
      setStatus(d.error || "Processing failed.", true);
    }
  };

  es.onerror = () => {
    // Stream closed (often normal after completion). Only surface if unfinished.
    es.close();
    submitBtn.disabled = false;
  };
}

function renderClips(clips) {
  if (!clips || !clips.length) return;
  clipList.innerHTML = "";
  for (const clip of clips) {
    const card = document.createElement("div");
    card.className = "clip";
    card.innerHTML = `
      <video src="${clip.url}" controls preload="metadata"></video>
      <div class="meta">
        <span>${clip.name}</span>
        <a class="dl" href="${clip.url}" download>Download</a>
      </div>`;
    clipList.appendChild(card);
  }
  results.classList.remove("hidden");
}

// ---- Converted-video library -------------------------------------------------
const libList = document.getElementById("libList");
const libEmpty = document.getElementById("libEmpty");
const refreshLib = document.getElementById("refreshLib");

function formatSize(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return (bytes / 1073741824).toFixed(2) + " GB";
  if (bytes >= 1024 * 1024) return (bytes / 1048576).toFixed(1) + " MB";
  if (bytes >= 1024) return (bytes / 1024).toFixed(0) + " KB";
  return bytes + " B";
}

async function loadLibrary() {
  try {
    const res = await fetch("/api/library");
    const data = await res.json();
    const items = data.items || [];
    libList.innerHTML = "";

    if (!items.length) {
      libEmpty.classList.remove("hidden");
      return;
    }
    libEmpty.classList.add("hidden");

    for (const item of items) {
      const when = new Date(item.createdAt).toLocaleString();
      const card = document.createElement("div");
      card.className = "clip";
      card.innerHTML = `
        <video src="${item.url}" controls preload="metadata"></video>
        <div class="meta">
          <span title="${item.name}">${item.name}</span>
          <a class="dl" href="${item.url}" download>Download</a>
        </div>
        <div class="meta sub">
          <span>${formatSize(item.size)}</span>
          <span>${when}</span>
        </div>`;
      libList.appendChild(card);
    }
  } catch {
    libEmpty.textContent = "Could not load library.";
    libEmpty.classList.remove("hidden");
  }
}

refreshLib.addEventListener("click", loadLibrary);

// Load the library on first paint.
loadLibrary();
