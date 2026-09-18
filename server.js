import express from "express";
import multer from "multer";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { enhanceWithAI, isAIEnhancementAvailable } from "./ai-enhance.js";

const execFileP = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const UPLOAD_DIR = path.join(__dirname, "uploads");
const OUTPUT_DIR = path.join(__dirname, "output");
for (const d of [UPLOAD_DIR, OUTPUT_DIR]) fs.mkdirSync(d, { recursive: true });

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, "public")));
app.use("/output", express.static(OUTPUT_DIR));

// ---- In-memory job registry --------------------------------------------------
// jobId -> { status, phase, percent, message, clips, error, listeners:Set<res> }
const jobs = new Map();

function newJob() {
  const jobId = crypto.randomBytes(6).toString("hex");
  jobs.set(jobId, {
    status: "pending", // pending | running | done | error
    phase: "queued",   // queued | probing | enhancing | converting | finalizing
    percent: 0,
    message: "Queued",
    clips: [],
    error: null,
    listeners: new Set(),
  });
  return jobId;
}

function updateJob(jobId, patch) {
  const job = jobs.get(jobId);
  if (!job) return;
  Object.assign(job, patch);
  const payload = JSON.stringify({
    status: job.status,
    phase: job.phase,
    percent: job.percent,
    message: job.message,
    clips: job.clips,
    error: job.error,
  });
  for (const res of job.listeners) {
    res.write(`data: ${payload}\n\n`);
  }
}

// ---- Upload handling ---------------------------------------------------------
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const id = crypto.randomBytes(8).toString("hex");
    const ext = path.extname(file.originalname) || ".mp4";
    cb(null, `${id}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 * 1024 }, // 5 GB
  fileFilter: (_req, file, cb) => {
    const okExt = /\.(mp4|mov|mkv|avi|webm|m4v|flv|wmv|mpg|mpeg|ts)$/i.test(file.originalname);
    const okMime = file.mimetype.startsWith("video/") || file.mimetype === "application/octet-stream";
    if (okExt || okMime) cb(null, true);
    else cb(new Error("Only video files are allowed."));
  },
});

// ---- Helpers -----------------------------------------------------------------
async function getDuration(file) {
  const { stdout } = await execFileP("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    file,
  ]);
  const d = parseFloat(stdout.trim());
  if (!Number.isFinite(d)) throw new Error("Could not read video duration.");
  return d;
}

// Escape text for ffmpeg drawtext filter.
function escapeDrawText(text) {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\u2019")
    .replace(/%/g, "\\%");
}

// Derive a safe output base name (no extension) from the uploaded filename.
function sanitizeBaseName(originalName) {
  const base = path.basename(originalName || "", path.extname(originalName || ""));
  const cleaned = base
    .replace(/[^\w\-. ]+/g, "") // drop path separators and odd chars
    .trim()
    .replace(/\s+/g, "_");
  return cleaned || "output";
}

function positionExpr(position) {
  const pad = 40;
  switch (position) {
    case "top-left": return { x: `${pad}`, y: `${pad}` };
    case "top-right": return { x: `w-tw-${pad}`, y: `${pad}` };
    case "bottom-left": return { x: `${pad}`, y: `h-th-${pad}` };
    case "bottom-right": return { x: `w-tw-${pad}`, y: `h-th-${pad}` };
    case "center": return { x: `(w-tw)/2`, y: `(h-th)/2` };
    case "top": return { x: `(w-tw)/2`, y: `${pad}` };
    case "bottom": return { x: `(w-tw)/2`, y: `h-th-${pad}` };
    default: return { x: `${pad}`, y: `${pad}` }; // default: top-left
  }
}

// Build the video filter chain: optional quality enhancement + optional overlay.
function buildVideoFilter({ channelName, fontSize, position, enhance }) {
  const filters = [];

  if (enhance) {
    // Light restoration for older/low-quality footage:
    // - hqdn3d: temporal+spatial denoise
    // - unsharp: gentle sharpening
    // - eq: slight contrast/saturation lift
    filters.push("hqdn3d=1.5:1.5:6:6");
    filters.push("unsharp=5:5:0.8:5:5:0.0");
    filters.push("eq=contrast=1.05:saturation=1.08");
  }

  if (channelName) {
    const { x, y } = positionExpr(position);
    filters.push(
      `drawtext=text='${escapeDrawText(channelName)}':` +
      `fontcolor=white:fontsize=${fontSize}:` +
      `box=1:boxcolor=black@0.5:boxborderw=12:` +
      `x=${x}:y=${y}`
    );
  }

  return filters.length ? filters.join(",") : null;
}

// Run ffmpeg for one segment, reporting progress (0..1 within this segment)
// against `segmentDuration`, via the onFraction callback.
function runFFmpegWithProgress(args, segmentDuration, onFraction) {
  return new Promise((resolve, reject) => {
    // Emit machine-readable progress to stdout.
    const fullArgs = [...args, "-progress", "pipe:1", "-nostats"];
    const proc = spawn("ffmpeg", fullArgs);
    let stderrTail = "";
    let buf = "";

    proc.stdout.on("data", (d) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        const m = line.match(/^out_time_ms=(\d+)/);
        if (m && segmentDuration > 0) {
          const seconds = parseInt(m[1], 10) / 1_000_000;
          const frac = Math.min(1, seconds / segmentDuration);
          onFraction(frac);
        }
      }
    });
    proc.stderr.on("data", (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000);
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}\n${stderrTail}`));
    });
  });
}

// ---- Core processing ---------------------------------------------------------
async function processJob(jobId, inputPath, opts) {
  try {
    updateJob(jobId, { status: "running", phase: "probing", percent: 0, message: "Reading video…" });
    let duration = await getDuration(inputPath);

    const jobDir = path.join(OUTPUT_DIR, jobId);
    await fsp.mkdir(jobDir, { recursive: true });

    // Optional AI enhancement pass (pluggable; off by default).
    let sourcePath = inputPath;
    if (opts.aiEnhance) {
      updateJob(jobId, { phase: "enhancing", percent: 0, message: "AI enhancement…" });
      const aiOut = path.join(jobDir, "_ai_source.mp4");
      sourcePath = await enhanceWithAI(inputPath, aiOut, {
        onProgress: (frac) =>
          updateJob(jobId, { percent: Math.round(frac * 100), message: `AI enhancing… ${Math.round(frac * 100)}%` }),
      });
      duration = await getDuration(sourcePath);
    }

    const vf = buildVideoFilter(opts);

    // Decide segmentation. partSizeSec <= 0 (or blank) means "no split": one full part.
    const partSizeSec = opts.partSizeSec > 0 ? opts.partSizeSec : duration;
    const numParts = Math.max(1, Math.ceil(duration / partSizeSec));

    updateJob(jobId, {
      phase: "converting",
      percent: 0,
      message: numParts === 1 ? "Processing full video…" : `Creating ${numParts} parts…`,
    });

    const clips = [];
    for (let i = 0; i < numParts; i++) {
      const start = i * partSizeSec;
      const segDuration = Math.min(partSizeSec, duration - start);
      const base = opts.baseName || "output";
      const outName =
        numParts === 1 ? `${base}.mp4` : `${base}_part_${String(i + 1).padStart(3, "0")}.mp4`;
      const outPath = path.join(jobDir, outName);

      const args = ["-y", "-ss", String(start), "-t", String(segDuration), "-i", sourcePath];

      if (vf) {
        // Re-encode with filters. Quality-tuned x264 settings.
        args.push(
          "-vf", vf,
          "-c:v", "libx264",
          "-preset", opts.enhance ? "slow" : "medium",
          "-crf", opts.enhance ? "18" : "20",
          "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-b:a", "192k"
        );
      } else {
        // No overlay, no enhancement: fast stream copy.
        args.push("-c", "copy");
      }
      args.push("-movflags", "+faststart", outPath);

      const partBase = i / numParts;
      await runFFmpegWithProgress(args, segDuration, (frac) => {
        const overall = Math.round((partBase + frac / numParts) * 100);
        updateJob(jobId, {
          percent: overall,
          message: numParts === 1 ? `Processing… ${overall}%` : `Part ${i + 1}/${numParts}… ${overall}%`,
        });
      });

      clips.push({ name: outName, url: `/output/${jobId}/${outName}` });
    }

    // Clean up the temporary AI source if created.
    if (opts.aiEnhance && sourcePath !== inputPath) {
      fsp.unlink(sourcePath).catch(() => {});
    }

    updateJob(jobId, {
      status: "done",
      phase: "finalizing",
      percent: 100,
      message: "Done",
      clips,
    });
  } catch (err) {
    console.error(err);
    updateJob(jobId, { status: "error", error: err.message || "Processing failed." });
  } finally {
    fsp.unlink(inputPath).catch(() => {});
    // Auto-close SSE listeners shortly after completion.
    const job = jobs.get(jobId);
    if (job) {
      setTimeout(() => {
        for (const res of job.listeners) res.end();
        job.listeners.clear();
      }, 1000);
    }
  }
}

// ---- Routes ------------------------------------------------------------------
app.post("/api/upload", upload.single("video"), async (req, res) => {
  if (!req.file?.path) return res.status(400).json({ error: "No video uploaded." });

  const opts = {
    channelName: (req.body.channelName || "").trim(),
    fontSize: Math.max(8, parseInt(req.body.fontSize, 10) || 48),
    position: req.body.position || "top-left",
    // part size in minutes from the UI; blank/0 => single full video
    partSizeSec: (() => {
      const mins = parseFloat(req.body.partSizeMinutes);
      return Number.isFinite(mins) && mins > 0 ? Math.round(mins * 60) : 0;
    })(),
    enhance: req.body.enhance === "true" || req.body.enhance === "on",
    aiEnhance: req.body.aiEnhance === "true" || req.body.aiEnhance === "on",
    // Base name derived from the uploaded file, used for output filenames.
    baseName: sanitizeBaseName(req.file.originalname),
  };

  const jobId = newJob();
  // Kick off processing without blocking the response.
  processJob(jobId, req.file.path, opts);
  res.json({ jobId });
});

// SSE progress stream.
app.get("/api/progress/:jobId", (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: "Unknown job." });

  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.flushHeaders?.();

  // Send current state immediately.
  res.write(`data: ${JSON.stringify({
    status: job.status, phase: job.phase, percent: job.percent,
    message: job.message, clips: job.clips, error: job.error,
  })}\n\n`);

  job.listeners.add(res);
  req.on("close", () => job.listeners.delete(res));
});

// List every converted video on disk (survives page refresh / restarts).
app.get("/api/library", async (_req, res) => {
  try {
    const entries = await fsp.readdir(OUTPUT_DIR, { withFileTypes: true });
    const items = [];
    for (const dir of entries) {
      if (!dir.isDirectory()) continue;
      const jobDir = path.join(OUTPUT_DIR, dir.name);
      const files = await fsp.readdir(jobDir);
      for (const file of files) {
        if (!file.toLowerCase().endsWith(".mp4")) continue;
        if (file.startsWith("_ai_source")) continue; // skip temp AI source
        const stat = await fsp.stat(path.join(jobDir, file));
        items.push({
          name: file,
          url: `/output/${dir.name}/${file}`,
          size: stat.size,
          createdAt: stat.mtimeMs,
        });
      }
    }
    items.sort((a, b) => b.createdAt - a.createdAt); // newest first
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: err.message || "Could not read library." });
  }
});

app.get("/api/health", (_req, res) =>
  res.json({ ok: true, aiEnhancement: isAIEnhancementAvailable() })
);

app.listen(PORT, () => {
  console.log(`ClipXpert running at http://localhost:${PORT}`);
});
