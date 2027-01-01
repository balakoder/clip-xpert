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

  // Each feature only applies when its checkbox is ticked.
  const wantSplit = document.getElementById("enableSplit").checked;
  const wantCrop = document.getElementById("enableCrop").checked;
  const wantKeep = document.getElementById("enableKeep").checked;
  const wantMute = document.getElementById("enableMute").checked;

  if (wantCrop && wantKeep) {
    submitBtn.disabled = false;
    setStatus("Choose either 'Cut out time frames' or 'Create short video of frames', not both.", true);
    return;
  }

  // Part size: only send when Split is enabled.
  fd.delete("partSizeMinutes");
  if (wantSplit) {
    const mins = document.getElementById("partSizeMinutes").value.trim();
    if (!mins || parseFloat(mins) <= 0) {
      submitBtn.disabled = false;
      setStatus("Split is enabled — enter a part size in minutes.", true);
      return;
    }
    fd.set("partSizeMinutes", mins);
  }

  // Crop time frames: only send when Crop is enabled.
  if (wantCrop) {
    const frames = collectTimeFrames();
    if (frames === null) {
      submitBtn.disabled = false;
      setStatus("Each time frame needs both a start and an end.", true);
      return;
    }
    if (!frames.length) {
      submitBtn.disabled = false;
      setStatus("Crop is enabled — add at least one time frame.", true);
      return;
    }
    fd.set("timeframes", JSON.stringify(frames));
  }

  // Keep frames: only send when 'Create short video of frames' is enabled.
  if (wantKeep) {
    const frames = collectKeepFrames();
    if (frames === null) {
      submitBtn.disabled = false;
      setStatus("Each frame range needs both a start and an end.", true);
      return;
    }
    if (!frames.length) {
      submitBtn.disabled = false;
      setStatus("Create short video of frames is enabled — add at least one range.", true);
      return;
    }
    fd.set("keepFrames", JSON.stringify(frames));
  }

  // Mute sections: only send when Mute is enabled.
  if (wantMute) {
    const mutes = collectMuteRanges();
    if (mutes === null) {
      submitBtn.disabled = false;
      setStatus("Each mute section needs both a start and an end.", true);
      return;
    }
    if (!mutes.length) {
      submitBtn.disabled = false;
      setStatus("Mute is enabled — add at least one mute section.", true);
      return;
    }
    fd.set("muteRanges", JSON.stringify(mutes));
  }

  // Enhance is a plain checkbox (name="enhance"); FormData includes it when checked.

  // Overlap: only send slave + options when enabled and a slave file is chosen.
  const wantOverlap = document.getElementById("enableOverlap").checked;
  if (!wantOverlap) {
    // Ensure a previously-selected slave file isn't sent when disabled.
    fd.delete("slave");
    fd.delete("overlapMode");
    fd.delete("slaveVolume");
    fd.delete("pipPosition");
    fd.delete("pipScale");
  } else {
    const slaveInput = document.getElementById("slave");
    if (!slaveInput.files.length) {
      submitBtn.disabled = false;
      setStatus("Overlap is enabled — choose a second (slave) video.", true);
      return;
    }
  }

  // Mix two videos (split screen): require a second video when enabled.
  const wantSplitMix = document.getElementById("enableSplitMix").checked;
  fd.delete("enableSplitMix");
  if (!wantSplitMix) {
    fd.delete("second");
    fd.delete("mixRatio");
    fd.delete("mixLayout");
    fd.delete("mixKeepSecondAudio");
    fd.delete("mixSecondVolume");
  } else {
    if (!document.getElementById("second").files.length) {
      submitBtn.disabled = false;
      setStatus("Mix two videos is enabled — choose a second video.", true);
      return;
    }
    fd.set("enableSplitMix", "true");
    // Explicitly send whether to keep the second video's audio.
    fd.set("mixKeepSecondAudio", mixKeepAudio.checked ? "true" : "false");
  }

  // Re-encode: send enable flag + settings when on.
  const wantReencode = document.getElementById("enableReencode").checked;
  fd.delete("enableReencode");
  if (wantReencode) fd.set("enableReencode", "true");

  // Voiceover: require a narration file when on.
  const wantVoice = document.getElementById("enableVoiceover").checked;
  fd.delete("enableVoiceover");
  if (!wantVoice) {
    fd.delete("voice");
  } else {
    if (!document.getElementById("voice").files.length) {
      submitBtn.disabled = false;
      setStatus("Voiceover is enabled — choose a narration audio file.", true);
      return;
    }
    fd.set("enableVoiceover", "true");
  }

  // Intro/outro: require at least one clip when on.
  const wantIO = document.getElementById("enableIntroOutro").checked;
  fd.delete("enableIntroOutro");
  if (!wantIO) {
    fd.delete("intro");
    fd.delete("outro");
  } else {
    const hasIntro = document.getElementById("intro").files.length;
    const hasOutro = document.getElementById("outro").files.length;
    if (!hasIntro && !hasOutro) {
      submitBtn.disabled = false;
      setStatus("Intro/outro is enabled — choose an intro and/or outro clip.", true);
      return;
    }
    fd.set("enableIntroOutro", "true");
  }

  // Remove watermark: require at least one valid region when on.
  const wantWatermark = document.getElementById("enableWatermark").checked;
  fd.delete("enableWatermark");
  fd.delete("wmMethod");
  fd.delete("wmRegions");
  fd.delete("wmWholeFrame");
  if (wantWatermark) {
    const wholeFrame = document.getElementById("wmWholeFrame").checked;
    fd.set("enableWatermark", "true");
    fd.set("wmMethod", document.getElementById("wmMethod").value);

    if (wholeFrame) {
      // Whole-frame mode: no coordinates needed; regions are ignored.
      fd.set("wmWholeFrame", "true");
    } else {
      const regions = collectWmRegions();
      if (regions === null) {
        submitBtn.disabled = false;
        setStatus("Each watermark region needs x, y, width and height (positive numbers; w/h > 0).", true);
        return;
      }
      if (!regions.length) {
        submitBtn.disabled = false;
        setStatus("Remove watermark is enabled — add at least one region, or tick 'Cover entire frame'.", true);
        return;
      }
      fd.set("wmRegions", JSON.stringify(regions));
    }
  }

  // Metadata: send enable flag when on (blank fields are fine).
  const wantMeta = document.getElementById("enableMetadata").checked;
  fd.delete("enableMetadata");
  if (wantMeta) fd.set("enableMetadata", "true");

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
      tfList.innerHTML = "";
      muteList.innerHTML = "";
      keepList.innerHTML = "";
      wmList.innerHTML = "";
      syncAllFeatures();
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
        </div>
        <div class="clip-actions">
          <button type="button" class="act-trash" data-job="${item.jobId}" data-name="${item.name}">Move to trash</button>
          <button type="button" class="act-delete" data-job="${item.jobId}" data-name="${item.name}">Delete</button>
        </div>`;
      libList.appendChild(card);
    }
  } catch {
    libEmpty.textContent = "Could not load library.";
    libEmpty.classList.remove("hidden");
  }
}

refreshLib.addEventListener("click", loadLibrary);

// Trash / delete actions (event delegation on the library list).
libList.addEventListener("click", async (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  const jobId = btn.dataset.job;
  const name = btn.dataset.name;
  if (!jobId || !name) return;

  const isDelete = btn.classList.contains("act-delete");
  if (isDelete && !confirm(`Permanently delete "${name}"? This cannot be undone.`)) return;

  const endpoint = isDelete ? "/api/delete" : "/api/trash";
  btn.disabled = true;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobId, name }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Action failed.");
    loadLibrary(); // refresh the list
  } catch (err) {
    alert(err.message || "Action failed.");
    btn.disabled = false;
  }
});

// Load the library on first paint.
loadLibrary();

// ---- Range rows (shared by time frames + mute sections) ---------------------
const tfList = document.getElementById("tfList");
const addTf = document.getElementById("addTf");
const muteList = document.getElementById("muteList");
const addMute = document.getElementById("addMute");
const keepList = document.getElementById("keepList");
const addKeep = document.getElementById("addKeep");

function addRangeRow(listEl, start = "", end = "") {
  const row = document.createElement("div");
  row.className = "tf-row";
  row.innerHTML = `
    <input type="text" class="tf-start" placeholder="start (e.g. 00:00:10)" value="${start}" />
    <span class="tf-arrow">→</span>
    <input type="text" class="tf-end" placeholder="end (e.g. 00:00:40)" value="${end}" />
    <button type="button" class="tf-remove" title="Remove">✕</button>`;
  row.querySelector(".tf-remove").addEventListener("click", () => row.remove());
  listEl.appendChild(row);
}

// Returns an array of {start,end}. Skips fully-empty rows.
// Returns null if a row has only one of the two values filled.
function collectRanges(listEl) {
  const rows = [...listEl.querySelectorAll(".tf-row")];
  const ranges = [];
  for (const row of rows) {
    const start = row.querySelector(".tf-start").value.trim();
    const end = row.querySelector(".tf-end").value.trim();
    if (!start && !end) continue; // ignore empty row
    if (!start || !end) return null; // incomplete row
    ranges.push({ start, end });
  }
  return ranges;
}

const collectTimeFrames = () => collectRanges(tfList);
const collectMuteRanges = () => collectRanges(muteList);
const collectKeepFrames = () => collectRanges(keepList);

addTf.addEventListener("click", () => addRangeRow(tfList));
addMute.addEventListener("click", () => addRangeRow(muteList));
addKeep.addEventListener("click", () => addRangeRow(keepList));

// ---- Watermark region rows (x / y / w / h in pixels) ------------------------
const wmList = document.getElementById("wmList");
const addWm = document.getElementById("addWm");

function addWmRow(x = "", y = "", w = "", h = "") {
  const row = document.createElement("div");
  row.className = "tf-row wm-row";
  row.innerHTML = `
    <input type="number" class="wm-x" placeholder="x" min="0" step="1" value="${x}" />
    <input type="number" class="wm-y" placeholder="y" min="0" step="1" value="${y}" />
    <input type="number" class="wm-w" placeholder="w" min="1" step="1" value="${w}" />
    <input type="number" class="wm-h" placeholder="h" min="1" step="1" value="${h}" />
    <button type="button" class="tf-remove" title="Remove">✕</button>`;
  row.querySelector(".tf-remove").addEventListener("click", () => row.remove());
  wmList.appendChild(row);
  // Respect the current whole-frame / feature state for the new row's inputs.
  if (typeof syncWmRegionControls === "function") syncWmRegionControls();
}

// Returns an array of {x,y,w,h}. Skips fully-empty rows.
// Returns null if a row is partially filled or has invalid values.
function collectWmRegions() {
  const rows = [...wmList.querySelectorAll(".wm-row")];
  const regions = [];
  for (const row of rows) {
    const xs = row.querySelector(".wm-x").value.trim();
    const ys = row.querySelector(".wm-y").value.trim();
    const ws = row.querySelector(".wm-w").value.trim();
    const hs = row.querySelector(".wm-h").value.trim();
    if (!xs && !ys && !ws && !hs) continue; // ignore empty row
    if (!xs || !ys || !ws || !hs) return null; // incomplete row
    const x = Number(xs), y = Number(ys), w = Number(ws), h = Number(hs);
    if (![x, y, w, h].every(Number.isFinite)) return null;
    if (x < 0 || y < 0 || w <= 0 || h <= 0) return null;
    regions.push({ x, y, w, h });
  }
  return regions;
}

addWm.addEventListener("click", () => addWmRow());

// ---- Feature enable toggles --------------------------------------------------
// Each feature's controls are disabled (and greyed) until its checkbox is on.
const featureSyncers = [];
function wireFeature(toggleId, opts = {}) {
  const toggle = document.getElementById(toggleId);
  const feature = toggle.closest(".feature");
  const controls = feature.querySelectorAll(".feature-body input, .feature-body button, .feature-body select");

  function sync() {
    const on = toggle.checked;
    feature.classList.toggle("enabled", on);
    controls.forEach((el) => (el.disabled = !on));
    // Add a first empty row when turning a range-based feature on.
    if (on && opts.list && !opts.list.children.length) addRangeRow(opts.list);
    if (opts.onSync) opts.onSync(on);
  }
  toggle.addEventListener("change", sync);
  featureSyncers.push(sync);
  sync();
}

// Re-apply all feature enable/disable states (used after form.reset()).
function syncAllFeatures() {
  featureSyncers.forEach((fn) => fn());
}

wireFeature("enableSplit");
wireFeature("enableCrop", { list: tfList });
wireFeature("enableKeep", { list: keepList });
wireFeature("enableMute", { list: muteList });

// Overlap feature: show/hide the PiP-only options based on the display mode.
const overlapMode = document.getElementById("overlapMode");
const pipOpts = document.getElementById("pipOpts");
function syncPipVisibility() {
  const isPip = overlapMode.value === "pip";
  pipOpts.style.display = isPip ? "" : "none";
}
overlapMode.addEventListener("change", syncPipVisibility);
wireFeature("enableOverlap", { onSync: syncPipVisibility });

// Split-mix: show the second-video volume only when "keep second audio" is on.
const mixKeepAudio = document.getElementById("mixKeepSecondAudio");
const mixSecondVolRow = document.getElementById("mixSecondVolRow");
function syncMixAudioVisibility() {
  mixSecondVolRow.style.display = mixKeepAudio.checked ? "" : "none";
}
mixKeepAudio.addEventListener("change", syncMixAudioVisibility);
wireFeature("enableSplitMix", { onSync: syncMixAudioVisibility });

// Remove-watermark feature: add a first empty region row when turned on.
// When "Cover entire frame" is ticked, the per-region controls are greyed out
// since coordinates aren't needed.
const wmWholeFrame = document.getElementById("wmWholeFrame");
function syncWmRegionControls() {
  // Only meaningful while the feature itself is enabled.
  const featureOn = document.getElementById("enableWatermark").checked;
  const regionsOff = !featureOn || wmWholeFrame.checked;
  addWm.disabled = regionsOff;
  wmList.querySelectorAll("input, button").forEach((el) => (el.disabled = regionsOff));
}
wmWholeFrame.addEventListener("change", syncWmRegionControls);
wireFeature("enableWatermark", {
  onSync: (on) => {
    if (on && !wmList.children.length) addWmRow();
    syncWmRegionControls();
  },
});

wireFeature("enableReencode");
wireFeature("enableVoiceover");
wireFeature("enableIntroOutro");
wireFeature("enableMetadata");
