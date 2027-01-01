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
const TRASH_DIR = path.join(__dirname, "trash");
for (const d of [UPLOAD_DIR, OUTPUT_DIR]) fs.mkdirSync(d, { recursive: true });

const app = express();
const PORT = process.env.PORT || 9000;

app.use(express.json());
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
    const isVoice = file.fieldname === "voice";
    const videoExt = /\.(mp4|mov|mkv|avi|webm|m4v|flv|wmv|mpg|mpeg|ts)$/i;
    const audioExt = /\.(mp3|wav|m4a|aac|ogg|opus|flac|wma)$/i;
    const okExt = isVoice
      ? (audioExt.test(file.originalname) || videoExt.test(file.originalname))
      : videoExt.test(file.originalname);
    const okMime =
      file.mimetype.startsWith("video/") ||
      (isVoice && file.mimetype.startsWith("audio/")) ||
      file.mimetype === "application/octet-stream";
    if (okExt || okMime) cb(null, true);
    else cb(new Error(isVoice ? "Voiceover must be an audio/video file." : "Only video files are allowed."));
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

// Parse a time value into seconds. Accepts:
//   plain seconds ("90", "12.5"), "MM:SS", or "HH:MM:SS" (fractional seconds ok).
// Returns a finite number of seconds, or null if unparseable.
function parseTimecode(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (s === "") return null;

  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);

  const parts = s.split(":");
  if (parts.length < 2 || parts.length > 3) return null;
  if (!parts.every((p) => /^\d+(\.\d+)?$/.test(p))) return null;

  let seconds = 0;
  for (const p of parts) seconds = seconds * 60 + parseFloat(p);
  return Number.isFinite(seconds) ? seconds : null;
}

// Parse a JSON string of [{start,end}, ...] into validated numeric ranges.
// `label` is used in error messages ("Time frame" / "Mute section").
// Returns { ranges } on success or { error } on failure.
function parseRanges(jsonString, label) {
  if (!jsonString) return { ranges: [] };
  let raw;
  try {
    raw = JSON.parse(jsonString);
  } catch {
    return { error: `Invalid ${label.toLowerCase()} format.` };
  }
  if (!Array.isArray(raw)) return { error: `${label}s must be a list.` };

  const ranges = [];
  for (let i = 0; i < raw.length; i++) {
    const start = parseTimecode(raw[i]?.start);
    const end = parseTimecode(raw[i]?.end);
    if (start == null || end == null) {
      return { error: `${label} ${i + 1}: could not parse start/end. Use seconds or HH:MM:SS.` };
    }
    if (end <= start) {
      return { error: `${label} ${i + 1}: end (${raw[i].end}) must be after start (${raw[i].start}).` };
    }
    ranges.push({ start, end });
  }
  return { ranges };
}

// Parse a JSON string of [{x,y,w,h}, ...] into validated numeric regions
// (pixels on the source video). Returns { regions } or { error }.
function parseWatermarkRegions(jsonString) {
  if (!jsonString) return { regions: [] };
  let raw;
  try {
    raw = JSON.parse(jsonString);
  } catch {
    return { error: "Invalid watermark region format." };
  }
  if (!Array.isArray(raw)) return { error: "Watermark regions must be a list." };

  const regions = [];
  for (let i = 0; i < raw.length; i++) {
    const x = Number(raw[i]?.x);
    const y = Number(raw[i]?.y);
    const w = Number(raw[i]?.w);
    const h = Number(raw[i]?.h);
    if (![x, y, w, h].every(Number.isFinite)) {
      return { error: `Watermark region ${i + 1}: x, y, w and h must all be numbers.` };
    }
    if (x < 0 || y < 0 || w <= 0 || h <= 0) {
      return { error: `Watermark region ${i + 1}: x/y must be ≥ 0 and w/h must be > 0.` };
    }
    regions.push({
      x: Math.round(x), y: Math.round(y),
      w: Math.round(w), h: Math.round(h),
    });
  }
  return { regions };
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

// Build an audio filter that silences the given mute ranges within one segment.
// `ranges` are {start,end} in the SOURCE timeline (seconds). `segStart` and
// `segDuration` describe the segment; the output timeline starts at 0, so each
// range is shifted by -segStart and clamped to [0, segDuration]. Ranges that
// don't overlap the segment are dropped. Returns an ffmpeg -af string, or null.
function buildMuteFilter(ranges, segStart, segDuration) {
  if (!ranges || !ranges.length) return null;
  const segEnd = segStart + segDuration;
  const conds = [];
  for (const r of ranges) {
    const s = Math.max(r.start, segStart);
    const e = Math.min(r.end, segEnd);
    if (e <= s) continue; // no overlap with this segment
    const rel0 = (s - segStart).toFixed(3);
    const rel1 = (e - segStart).toFixed(3);
    conds.push(`between(t,${rel0},${rel1})`);
  }
  if (!conds.length) return null;
  // volume=0 whenever t is inside any mute range.
  return `volume=enable='${conds.join("+")}':volume=0`;
}

// Given cut ranges (to REMOVE) and the total duration, return the segments to
// KEEP: the complement of the merged cut ranges over [0, duration].
// Each returned segment is { start, duration } in the source timeline.
function computeKeepSegments(cutRanges, duration) {
  // Merge overlapping/adjacent cut ranges (sorted by start).
  const sorted = [...cutRanges]
    .map((r) => ({ start: Math.max(0, r.start), end: Math.min(duration, r.end) }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start);

  const merged = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
    } else {
      merged.push({ ...r });
    }
  }

  // Walk the timeline, keeping the gaps between cut ranges.
  const keep = [];
  let cursor = 0;
  for (const cut of merged) {
    if (cut.start > cursor) keep.push({ start: cursor, duration: cut.start - cursor });
    cursor = Math.max(cursor, cut.end);
  }
  if (cursor < duration) keep.push({ start: cursor, duration: duration - cursor });

  return keep;
}

// Concatenate MP4 part files into one output using ffmpeg's concat demuxer.
// Parts must share codecs/params (they do — we re-encode them identically).
async function concatSegments(partPaths, outPath) {
  const listPath = outPath + ".concat.txt";
  const listBody = partPaths
    .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
    .join("\n");
  await fsp.writeFile(listPath, listBody, "utf8");
  try {
    await runFFmpeg([
      "-y", "-f", "concat", "-safe", "0", "-i", listPath,
      "-c", "copy", "-movflags", "+faststart", outPath,
    ]);
  } finally {
    fsp.unlink(listPath).catch(() => {});
  }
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

// Run ffmpeg without progress parsing (for quick steps like concat).
function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args);
    let stderrTail = "";
    proc.stderr.on("data", (d) => (stderrTail = (stderrTail + d.toString()).slice(-2000)));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}\n${stderrTail}`));
    });
  });
}

// Check whether a media file has an audio stream.
async function hasAudioStream(file) {
  try {
    const { stdout } = await execFileP("ffprobe", [
      "-v", "error",
      "-select_streams", "a",
      "-show_entries", "stream=index",
      "-of", "csv=p=0",
      file,
    ]);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

// PiP overlay x/y expressions for a scaled slave over the master.
function pipOverlayExpr(position) {
  const m = 20; // margin
  switch (position) {
    case "top-left": return `${m}:${m}`;
    case "top-right": return `W-w-${m}:${m}`;
    case "bottom-left": return `${m}:H-h-${m}`;
    case "center": return `(W-w)/2:(H-h)/2`;
    case "bottom-right":
    default: return `W-w-${m}:H-h-${m}`;
  }
}

// Combine a master video with a slave video into one file.
// - Master audio stays at full volume (clear); slave audio is mixed in quietly.
// - mode "pip": slave shown picture-in-picture; mode "audio": slave audio only.
// - Slave is looped if shorter and trimmed to the master's duration.
async function overlapVideos(masterPath, overlap, masterDuration, outPath, onFraction) {
  const { mode, slaveVolume, pipPosition, pipScale } = overlap;
  const masterHasAudio = await hasAudioStream(masterPath);
  const slaveHasAudio = await hasAudioStream(overlap.slavePath);

  const args = [
    "-y",
    "-i", masterPath,
    // Loop the slave so it covers the whole master; trim happens via -t on output.
    "-stream_loop", "-1", "-i", overlap.slavePath,
  ];

  const filters = [];

  // ---- Video ----
  let videoMap;
  if (mode === "pip") {
    // Scale slave to a fraction of master width (height auto, keep aspect).
    filters.push(`[1:v]scale=iw*${pipScale}:-2[pip]`);
    filters.push(`[0:v][pip]overlay=${pipOverlayExpr(pipPosition)}:shortest=0[vout]`);
    videoMap = "[vout]";
  } else {
    // Audio-only mode: keep the master video untouched.
    videoMap = "0:v";
  }

  // ---- Audio ----
  let audioMap = null;
  if (masterHasAudio && slaveHasAudio) {
    filters.push(`[0:a]volume=1.0[a0]`);
    filters.push(`[1:a]volume=${slaveVolume}[a1]`);
    // duration=first keeps output length tied to the master audio.
    filters.push(`[a0][a1]amix=inputs=2:duration=first:dropout_transition=0[aout]`);
    audioMap = "[aout]";
  } else if (masterHasAudio) {
    audioMap = "0:a";
  } else if (slaveHasAudio) {
    filters.push(`[1:a]volume=${slaveVolume}[aout]`);
    audioMap = "[aout]";
  }

  args.push("-filter_complex", filters.join(";"));
  args.push("-map", videoMap);
  if (audioMap) args.push("-map", audioMap);

  args.push(
    "-t", String(masterDuration),
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p"
  );
  if (audioMap) args.push("-c:a", "aac", "-b:a", "192k");
  args.push("-movflags", "+faststart", outPath);

  await runFFmpegWithProgress(args, masterDuration, onFraction);
  return outPath;
}

// Split-screen mix of two videos.
// - Video 1 fills `ratio` of the screen (default 0.75), video 2 the rest (0.25).
// - Audio: first video always; second video muted unless mix.muteSecond is false
//   (then the second is mixed in at mix.secondVolume).
// - The second video loops if shorter, and both are trimmed to video 1's length.
// - layout: "horizontal" (v1 left, v2 right) or "vertical" (v1 top, v2 bottom).
async function splitScreenMix(firstPath, mix, firstDuration, outPath, onFraction) {
  const ratio = mix.ratio;            // fraction for the first video (e.g. 0.75)
  const layout = mix.layout;          // "horizontal" | "vertical"
  const profile = await getVideoProfile(firstPath);
  const W = profile.width, H = profile.height;
  const firstHasAudio = await hasAudioStream(firstPath);

  // Compute the two panes on a canvas the size of the first video.
  let w1, h1, w2, h2, x1, y1, x2, y2;
  if (layout === "vertical") {
    w1 = W; h1 = Math.round(H * ratio / 2) * 2;
    w2 = W; h2 = H - h1;
    x1 = 0; y1 = 0; x2 = 0; y2 = h1;
  } else {
    w1 = Math.round(W * ratio / 2) * 2; h1 = H;
    w2 = W - w1; h2 = H;
    x1 = 0; y1 = 0; x2 = w1; y2 = 0;
  }

  const args = [
    "-y",
    "-i", firstPath,
    // Loop the second video so it covers the whole first; trimmed via -t.
    "-stream_loop", "-1", "-i", mix.secondPath,
  ];

  // Scale each source to fill its pane (crop to cover, keeping aspect), then
  // overlay both onto a black background canvas of the first video's size.
  const filters = [
    `color=c=black:s=${W}x${H}:d=${firstDuration}[bg]`,
    `[0:v]scale=${w1}:${h1}:force_original_aspect_ratio=increase,crop=${w1}:${h1},setsar=1[v1]`,
    `[1:v]scale=${w2}:${h2}:force_original_aspect_ratio=increase,crop=${w2}:${h2},setsar=1[v2]`,
    `[bg][v1]overlay=${x1}:${y1}[t1]`,
    `[t1][v2]overlay=${x2}:${y2}:shortest=0[vout]`,
  ];

  // ---- Audio ----
  // Default: only the first video's audio (second muted). If muteSecond is false,
  // mix both (second at `secondVolume`). Second audio loops with the video.
  const secondHasAudio = !mix.muteSecond && (await hasAudioStream(mix.secondPath));
  let audioMap = null;
  if (firstHasAudio && secondHasAudio) {
    filters.push(`[0:a]volume=1.0[a0]`);
    filters.push(`[1:a]volume=${mix.secondVolume}[a1]`);
    filters.push(`[a0][a1]amix=inputs=2:duration=first:dropout_transition=0[aout]`);
    audioMap = "[aout]";
  } else if (firstHasAudio) {
    audioMap = "0:a";
  } else if (secondHasAudio) {
    filters.push(`[1:a]volume=${mix.secondVolume}[aout]`);
    audioMap = "[aout]";
  }

  args.push("-filter_complex", filters.join(";"));
  args.push("-map", "[vout]");
  if (audioMap) args.push("-map", audioMap);

  args.push(
    "-t", String(firstDuration),
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p"
  );
  if (audioMap) args.push("-c:a", "aac", "-b:a", "192k");
  args.push("-movflags", "+faststart", outPath);

  await runFFmpegWithProgress(args, firstDuration, onFraction);
  return outPath;
}

// Mix a voiceover/narration track over the video. The narration is prominent
// (full volume) and the original audio is lowered to `bgVolume` (default 0.3),
// or dropped entirely if `replace` is true. Narration loops off; video length wins.
async function addVoiceover(videoPath, voice, duration, outPath, onFraction) {
  const videoHasAudio = await hasAudioStream(videoPath);
  const bgVolume = voice.bgVolume;

  const args = ["-y", "-i", videoPath, "-i", voice.voicePath];
  const filters = [];
  let audioMap;

  if (videoHasAudio && !voice.replace) {
    filters.push(`[0:a]volume=${bgVolume}[bg]`);
    filters.push(`[1:a]volume=1.0[vo]`);
    filters.push(`[bg][vo]amix=inputs=2:duration=first:dropout_transition=0[aout]`);
    audioMap = "[aout]";
  } else {
    // No original audio, or replace mode: use the narration only.
    filters.push(`[1:a]volume=1.0[aout]`);
    audioMap = "[aout]";
  }

  args.push("-filter_complex", filters.join(";"));
  args.push("-map", "0:v", "-map", audioMap);
  args.push("-t", String(duration), "-c:v", "copy", "-c:a", "aac", "-b:a", "192k");
  args.push("-movflags", "+faststart", outPath);

  await runFFmpegWithProgress(args, duration, onFraction);
  return outPath;
}

// Normalize a clip to a fixed profile so pieces concatenate cleanly.
async function normalizeClip(inPath, profile, outPath) {
  const { width, height, fps, sampleRate } = profile;
  const hasAudio = await hasAudioStream(inPath);
  const args = [
    "-y", "-i", inPath,
    "-vf", `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${fps},setsar=1`,
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
  ];
  if (hasAudio) {
    args.push("-c:a", "aac", "-b:a", "192k", "-ar", String(sampleRate), "-ac", "2");
  } else {
    // Generate silent audio so every concat part has a matching audio stream.
    args.push("-f", "lavfi", "-i", `anullsrc=r=${sampleRate}:cl=stereo`, "-shortest",
      "-c:a", "aac", "-b:a", "192k", "-map", "0:v", "-map", "1:a");
  }
  args.push("-movflags", "+faststart", outPath);
  await runFFmpeg(args);
  return outPath;
}

// Probe a video's resolution and fps to build a normalization profile.
async function getVideoProfile(file) {
  const { stdout } = await execFileP("ffprobe", [
    "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=width,height,r_frame_rate",
    "-of", "csv=p=0", file,
  ]);
  const [w, h, rate] = stdout.trim().split(",");
  const [num, den] = (rate || "30/1").split("/").map(Number);
  const fps = den ? Math.round(num / den) : 30;
  return {
    width: parseInt(w, 10) || 1920,
    height: parseInt(h, 10) || 1080,
    fps: fps > 0 ? fps : 30,
    sampleRate: 48000,
  };
}

// Prepend an intro and/or append an outro to the main video. Every piece is
// normalized to the main video's profile first, then concatenated.
async function addIntroOutro(mainPath, io, outPath, jobDir, onFraction) {
  const profile = await getVideoProfile(mainPath);
  const pieces = [];
  let idx = 0;

  if (io.introPath) {
    const p = path.join(jobDir, `_io_intro_${idx++}.mp4`);
    await normalizeClip(io.introPath, profile, p);
    pieces.push(p);
  }
  // Normalize the main video too, so all parts share identical params.
  const mainNorm = path.join(jobDir, `_io_main_${idx++}.mp4`);
  await normalizeClip(mainPath, profile, mainNorm);
  pieces.push(mainNorm);

  if (io.outroPath) {
    const p = path.join(jobDir, `_io_outro_${idx++}.mp4`);
    await normalizeClip(io.outroPath, profile, p);
    pieces.push(p);
  }

  onFraction?.(0.8);
  await concatSegments(pieces, outPath);
  for (const p of pieces) fsp.unlink(p).catch(() => {});
  onFraction?.(1);
  return outPath;
}

// Rewrite metadata on a file in place: strip all, then optionally set tags.
// Uses stream copy so it's fast and lossless.
async function rewriteMetadata(filePath, meta) {
  const tmp = filePath + ".meta.mp4";
  const args = ["-y", "-i", filePath, "-map_metadata", "-1", "-c", "copy"];
  const tag = (k, v) => { if (v) { args.push("-metadata", `${k}=${v}`); } };
  tag("title", meta.title);
  tag("artist", meta.artist);
  tag("comment", meta.comment);
  if (meta.encoder) args.push("-metadata", `encoder=${meta.encoder}`);
  args.push("-movflags", "+faststart", tmp);
  await runFFmpeg(args);
  await fsp.rename(tmp, filePath);
}

// Re-encode a video with explicit settings (mirrors the reference ffmpeg command:
// map_metadata -1, libx264 crf/preset, fps + scale, aac 192k).
async function reencodeVideo(inPath, re, duration, outPath, onFraction) {
  const scale = re.width ? `scale=${re.width}:-2` : null;
  const vfParts = [];
  if (re.fps) vfParts.push(`fps=${re.fps}`);
  if (scale) vfParts.push(scale);

  const args = ["-y", "-i", inPath, "-map_metadata", "-1"];
  if (vfParts.length) args.push("-vf", vfParts.join(","));
  args.push(
    "-c:v", "libx264", "-crf", String(re.crf), "-preset", re.preset, "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "192k",
    "-movflags", "+faststart", outPath
  );
  await runFFmpegWithProgress(args, duration, onFraction);
  return outPath;
}

// Clamp a region so it stays fully inside a WxH frame. delogo additionally
// needs a 1px interpolation border, so inset it by 1px on every side.
function clampRegion({ x, y, w, h }, W, H, inset = 0) {
  let rx = Math.min(Math.max(0, x), Math.max(0, W - 1));
  let ry = Math.min(Math.max(0, y), Math.max(0, H - 1));
  let rw = Math.min(w, W - rx);
  let rh = Math.min(h, H - ry);
  if (inset > 0) {
    // Keep at least a 1px border from each edge (delogo requirement).
    rx = Math.max(inset, rx);
    ry = Math.max(inset, ry);
    rw = Math.min(rw, W - inset - rx);
    rh = Math.min(rh, H - inset - ry);
  }
  return { x: rx, y: ry, w: Math.max(1, Math.floor(rw)), h: Math.max(1, Math.floor(rh)) };
}

// Build a safe boxblur parameter string for a WxH area. ffmpeg rejects a
// radius larger than half of a plane's smaller dimension. For yuv420p the
// chroma planes are half-size, so chroma needs a smaller cap than luma.
// `divisor` controls blur strength (smaller = stronger): radius ≈ min(W,H)/divisor.
function boxblurParams(W, H, divisor) {
  const lumaCap = Math.max(1, Math.floor(Math.min(W, H) / 2) - 1);
  const chromaCap = Math.max(1, Math.floor(Math.min(W, H) / 2 / 2) - 1); // half-res plane
  const want = Math.max(2, Math.floor(Math.min(W, H) / divisor));
  const luma = Math.min(want, lumaCap);
  const chroma = Math.min(want, chromaCap);
  return `luma_radius=${luma}:luma_power=2:chroma_radius=${chroma}:chroma_power=1`;
}

// Remove/obscure one or more rectangular regions across the whole video.
// - "delogo": ffmpeg delogo filter interpolates each region from its edges.
// - "blur": heavy box blur confined to each region (crop → boxblur → overlay).
// - "pixelate": downscale-then-upscale each region to a coarse mosaic.
// Regions are clamped to the frame so off-canvas values don't crash ffmpeg.
async function removeWatermark(inPath, watermark, duration, outPath, onFraction) {
  const profile = await getVideoProfile(inPath);
  const W = profile.width, H = profile.height;
  const method = watermark.method;

  let filterArg;
  if (watermark.wholeFrame) {
    // Apply the obscuring effect to the whole frame (no crop/overlay needed).
    // delogo is coerced to blur upstream since it can't fill a full frame.
    let vf;
    if (method === "pixelate") {
      const bw = Math.max(1, Math.round(W / 24));
      const bh = Math.max(1, Math.round(H / 24));
      vf = `scale=${bw}:${bh}:flags=neighbor,scale=${W}:${H}:flags=neighbor,setsar=1`;
    } else {
      // Strong full-frame box blur. boxblur needs plain numeric radii (no
      // expressions). Each plane's radius must be <= half that plane's smaller
      // dimension; the chroma plane is subsampled (yuv420p = half size), so its
      // radius bound is smaller than luma's. Compute and clamp each separately.
      vf = `boxblur=${boxblurParams(W, H, 12)}`;
    }
    filterArg = ["-vf", vf];
  } else if (method === "delogo") {
    // delogo needs a 1px border inside the frame on every side.
    const chain = watermark.regions
      .map((r) => clampRegion(r, W, H, 1))
      .map((r) => `delogo=x=${r.x}:y=${r.y}:w=${r.w}:h=${r.h}`)
      .join(",");
    filterArg = ["-vf", chain];
  } else {
    // blur / pixelate: process each region independently and overlay it back.
    const regions = watermark.regions.map((r) => clampRegion(r, W, H, 0));
    const parts = [`[0:v]split=${regions.length + 1}${regions.map((_, i) => `[base${i}]`).join("")}[last]`];
    // Build a chain of overlays, each covering one region.
    let prev = "last";
    regions.forEach((r, i) => {
      const cropped = `[base${i}]crop=${r.w}:${r.h}:${r.x}:${r.y}`;
      let processed;
      if (method === "pixelate") {
        // Shrink to ~1/12 then scale back up with nearest-neighbour for blocks.
        const bw = Math.max(1, Math.round(r.w / 12));
        const bh = Math.max(1, Math.round(r.h / 12));
        processed = `${cropped},scale=${bw}:${bh}:flags=neighbor,scale=${r.w}:${r.h}:flags=neighbor[reg${i}]`;
      } else {
        // Strong box blur confined to the region. Luma and chroma radii are
        // bounded separately (chroma plane is subsampled, so its cap is lower).
        processed = `${cropped},boxblur=${boxblurParams(r.w, r.h, 3)}[reg${i}]`;
      }
      parts.push(processed);
      const out = i === regions.length - 1 ? "[vout]" : `[tmp${i}]`;
      parts.push(`[${prev}][reg${i}]overlay=${r.x}:${r.y}${out}`);
      prev = out.replace(/[[\]]/g, "");
    });
    filterArg = ["-filter_complex", parts.join(";"), "-map", "[vout]", "-map", "0:a?"];
  }

  const args = ["-y", "-i", inPath, ...filterArg,
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
    "-c:a", "copy", "-movflags", "+faststart", outPath,
  ];
  await runFFmpegWithProgress(args, duration, onFraction);
  return outPath;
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

    // Optional watermark-removal pre-pass: cover/blur regions across the whole
    // video. Runs first so later effects operate on the cleaned footage.
    if (opts.watermark) {
      updateJob(jobId, { phase: "converting", percent: 0, message: "Removing watermark…" });
      const wmOut = path.join(jobDir, "_watermark.mp4");
      await removeWatermark(sourcePath, opts.watermark, duration, wmOut, (frac) =>
        updateJob(jobId, {
          percent: Math.round(frac * 100),
          message: `Removing watermark… ${Math.round(frac * 100)}%`,
        })
      );
      if (sourcePath !== inputPath) fsp.unlink(sourcePath).catch(() => {});
      sourcePath = wmOut;
      duration = await getDuration(sourcePath);
    }

    // Optional overlap pre-pass: combine a second (slave) video with the master.
    // Produces a single combined file (master picture [+ slave PiP] + mixed audio),
    // which then flows through the normal pipeline below.
    if (opts.overlap) {
      updateJob(jobId, { phase: "converting", percent: 0, message: "Overlapping videos…" });
      const combinedOut = path.join(jobDir, "_combined.mp4");
      await overlapVideos(sourcePath, opts.overlap, duration, combinedOut, (frac) =>
        updateJob(jobId, {
          percent: Math.round(frac * 100),
          message: `Overlapping videos… ${Math.round(frac * 100)}%`,
        })
      );
      // Remove an AI temp source if it was the input to this step.
      if (sourcePath !== inputPath) fsp.unlink(sourcePath).catch(() => {});
      sourcePath = combinedOut;
      duration = await getDuration(sourcePath);
    }

    // Optional split-screen mix pre-pass: first video fills `ratio` of the
    // screen, the second (muted, looped) fills the rest.
    if (opts.splitMix) {
      updateJob(jobId, { phase: "converting", percent: 0, message: "Mixing split-screen…" });
      const mixOut = path.join(jobDir, "_splitmix.mp4");
      await splitScreenMix(sourcePath, opts.splitMix, duration, mixOut, (frac) =>
        updateJob(jobId, {
          percent: Math.round(frac * 100),
          message: `Mixing split-screen… ${Math.round(frac * 100)}%`,
        })
      );
      if (sourcePath !== inputPath) fsp.unlink(sourcePath).catch(() => {});
      sourcePath = mixOut;
      duration = await getDuration(sourcePath);
    }

    // Optional re-encode pre-pass (fps/scale/codec, strips metadata).
    if (opts.reencode) {
      updateJob(jobId, { phase: "converting", percent: 0, message: "Re-encoding…" });
      const reOut = path.join(jobDir, "_reencoded.mp4");
      await reencodeVideo(sourcePath, opts.reencode, duration, reOut, (frac) =>
        updateJob(jobId, { percent: Math.round(frac * 100), message: `Re-encoding… ${Math.round(frac * 100)}%` })
      );
      if (sourcePath !== inputPath) fsp.unlink(sourcePath).catch(() => {});
      sourcePath = reOut;
      duration = await getDuration(sourcePath);
    }

    // Optional voiceover pre-pass (narration mixed prominent over the audio).
    if (opts.voiceover) {
      updateJob(jobId, { phase: "converting", percent: 0, message: "Adding voiceover…" });
      const voOut = path.join(jobDir, "_voiceover.mp4");
      await addVoiceover(sourcePath, opts.voiceover, duration, voOut, (frac) =>
        updateJob(jobId, { percent: Math.round(frac * 100), message: `Adding voiceover… ${Math.round(frac * 100)}%` })
      );
      if (sourcePath !== inputPath) fsp.unlink(sourcePath).catch(() => {});
      sourcePath = voOut;
      duration = await getDuration(sourcePath);
    }

    // Optional intro/outro pre-pass (prepend/append branded clips).
    if (opts.introOutro) {
      updateJob(jobId, { phase: "converting", percent: 0, message: "Adding intro/outro…" });
      const ioOut = path.join(jobDir, "_introoutro.mp4");
      await addIntroOutro(sourcePath, opts.introOutro, ioOut, jobDir, (frac) =>
        updateJob(jobId, { percent: Math.round(frac * 100), message: `Adding intro/outro… ${Math.round(frac * 100)}%` })
      );
      if (sourcePath !== inputPath) fsp.unlink(sourcePath).catch(() => {});
      sourcePath = ioOut;
      duration = await getDuration(sourcePath);
    }

    const vf = buildVideoFilter(opts);
    const base = opts.baseName || "output";

    // Time frames are CUTS: the given ranges are removed and everything else is
    // joined into one continuous video (concat at the end).
    const cutMode = opts.timeframes && opts.timeframes.length > 0;
    // Keep frames: extract each given range as its OWN separate output file.
    // The rest of the video is discarded; each range becomes one clip.
    const keepMode = opts.keepFrames && opts.keepFrames.length > 0;

    // Build the list of segments to render: { start, duration, name, label }.
    let segments;
    let concatOutName = null;
    if (cutMode) {
      const keep = computeKeepSegments(opts.timeframes, duration);
      if (!keep.length) {
        throw new Error("The time frames cover the entire video — nothing left to keep.");
      }
      concatOutName = `${base}.mp4`;
      segments = keep.map((k, i) => ({
        start: k.start,
        duration: k.duration,
        name: `_keep_${String(i + 1).padStart(3, "0")}.mp4`, // temp part (joined later)
        label: `Segment ${i + 1}/${keep.length}`,
      }));
    } else if (keepMode) {
      // Each selected range becomes its own final output file.
      const ranges = opts.keepFrames
        .map((r) => ({ start: r.start, duration: Math.min(r.end, duration) - r.start }))
        .filter((s) => s.duration > 0);
      if (!ranges.length) {
        throw new Error("The selected frame ranges are outside the video length.");
      }
      segments = ranges.map((k, i) => ({
        start: k.start,
        duration: k.duration,
        name: `${base}_frame_${String(i + 1).padStart(3, "0")}.mp4`,
        label: `Frame clip ${i + 1}/${ranges.length}`,
      }));
    } else {
      const partSizeSec = opts.partSizeSec > 0 ? opts.partSizeSec : duration;
      const numParts = Math.max(1, Math.ceil(duration / partSizeSec));
      segments = [];
      for (let i = 0; i < numParts; i++) {
        const start = i * partSizeSec;
        segments.push({
          start,
          duration: Math.min(partSizeSec, duration - start),
          name: numParts === 1 ? `${base}.mp4` : `${base}_part_${String(i + 1).padStart(3, "0")}.mp4`,
          label: numParts === 1 ? "video" : `Part ${i + 1}/${numParts}`,
        });
      }
    }

    const total = segments.length;
    updateJob(jobId, {
      phase: "converting",
      percent: 0,
      message: cutMode
        ? `Removing ${opts.timeframes.length} section(s), rebuilding video…`
        : keepMode
          ? `Extracting ${total} frame clip(s)…`
          : total === 1 ? "Processing…" : `Creating ${total} clips…`,
    });

    // In cut mode we must re-encode every kept piece so they concat cleanly,
    // even when there's no overlay/enhancement.
    const forceReencode = cutMode;

    const clips = [];
    const partPaths = [];
    for (let i = 0; i < total; i++) {
      const seg = segments[i];
      const outPath = path.join(jobDir, seg.name);

      const args = ["-y", "-ss", String(seg.start), "-t", String(seg.duration), "-i", sourcePath];

      // Build an audio filter for any mute ranges that fall within this segment.
      // Mute ranges are given in the SOURCE timeline; shift them to be relative
      // to this segment (which starts at t=0 after the -ss seek).
      const af = buildMuteFilter(opts.muteRanges, seg.start, seg.duration);

      // Video codec choice.
      if (vf) {
        args.push(
          "-vf", vf,
          "-c:v", "libx264",
          "-preset", opts.enhance ? "slow" : "medium",
          "-crf", opts.enhance ? "18" : "20",
          "-pix_fmt", "yuv420p"
        );
      } else if (forceReencode) {
        // Re-encode so kept pieces share identical params for concat.
        args.push("-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p");
      } else {
        // No video filter needed: copy the video stream (fast, lossless).
        args.push("-c:v", "copy");
      }

      // Audio codec choice.
      if (af) {
        args.push("-af", af, "-c:a", "aac", "-b:a", "192k");
      } else if (vf || forceReencode) {
        args.push("-c:a", "aac", "-b:a", "192k");
      } else {
        // Nothing touches audio: copy it.
        args.push("-c:a", "copy");
      }

      args.push("-movflags", "+faststart", outPath);

      const segBase = i / total;
      await runFFmpegWithProgress(args, seg.duration, (frac) => {
        const overall = Math.round((segBase + frac / total) * 100);
        updateJob(jobId, {
          percent: overall,
          message: `${seg.label}… ${overall}%`,
        });
      });

      partPaths.push(outPath);
      if (!cutMode) clips.push({ name: seg.name, url: `/output/${jobId}/${seg.name}` });
    }

    // In cut mode, join the kept pieces into one continuous video and remove temps.
    if (cutMode) {
      updateJob(jobId, { percent: 100, message: "Joining segments…" });
      const finalPath = path.join(jobDir, concatOutName);
      if (partPaths.length === 1) {
        await fsp.rename(partPaths[0], finalPath);
      } else {
        await concatSegments(partPaths, finalPath);
        for (const p of partPaths) fsp.unlink(p).catch(() => {});
      }
      clips.push({ name: concatOutName, url: `/output/${jobId}/${concatOutName}` });
    }

    // Clean up the temporary AI source if created.
    // Remove any intermediate source (AI temp, combined overlap) that isn't the input.
    if (sourcePath !== inputPath) {
      fsp.unlink(sourcePath).catch(() => {});
    }

    // Optional metadata rewrite on every final clip (strip + set chosen tags).
    if (opts.metadata) {
      updateJob(jobId, { phase: "finalizing", message: "Writing metadata…" });
      for (const clip of clips) {
        await rewriteMetadata(path.join(jobDir, clip.name), opts.metadata);
      }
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
    if (opts.overlap?.slavePath) fsp.unlink(opts.overlap.slavePath).catch(() => {});
    if (opts.splitMix?.secondPath) fsp.unlink(opts.splitMix.secondPath).catch(() => {});
    if (opts.voiceover?.voicePath) fsp.unlink(opts.voiceover.voicePath).catch(() => {});
    if (opts.introOutro?.introPath) fsp.unlink(opts.introOutro.introPath).catch(() => {});
    if (opts.introOutro?.outroPath) fsp.unlink(opts.introOutro.outroPath).catch(() => {});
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
const uploadFields = upload.fields([
  { name: "video", maxCount: 1 },
  { name: "slave", maxCount: 1 },
  { name: "second", maxCount: 1 },
  { name: "voice", maxCount: 1 },
  { name: "intro", maxCount: 1 },
  { name: "outro", maxCount: 1 },
]);

app.post("/api/upload", uploadFields, async (req, res) => {
  const master = req.files?.video?.[0];
  const slave = req.files?.slave?.[0];
  const second = req.files?.second?.[0];
  const voice = req.files?.voice?.[0];
  const intro = req.files?.intro?.[0];
  const outro = req.files?.outro?.[0];
  if (!master?.path) return res.status(400).json({ error: "No video uploaded." });

  const opts = {
    channelName: (req.body.channelName || "").trim(),
    fontSize: Math.max(8, parseInt(req.body.fontSize, 10) || 11),
    position: req.body.position || "top-left",
    // part size in minutes from the UI; blank/0 => single full video
    partSizeSec: (() => {
      const mins = parseFloat(req.body.partSizeMinutes);
      return Number.isFinite(mins) && mins > 0 ? Math.round(mins * 60) : 0;
    })(),
    enhance: req.body.enhance === "true" || req.body.enhance === "on",
    aiEnhance: req.body.aiEnhance === "true" || req.body.aiEnhance === "on",
    // Base name derived from the uploaded file, used for output filenames.
    baseName: sanitizeBaseName(master.originalname),
  };

  // Optional time frames: extract these specific ranges instead of splitting.
  // Optional mute ranges: silence audio during these ranges (source timeline).
  // Both are JSON arrays of { start, end } strings (seconds or HH:MM:SS).
  const tf = parseRanges(req.body.timeframes, "Time frame");
  if (tf.error) return res.status(400).json({ error: tf.error });
  opts.timeframes = tf.ranges;

  const mr = parseRanges(req.body.muteRanges, "Mute section");
  if (mr.error) return res.status(400).json({ error: mr.error });
  opts.muteRanges = mr.ranges;

  // Optional keep frames: extract each of these ranges as its own separate clip.
  const kf = parseRanges(req.body.keepFrames, "Frame clip");
  if (kf.error) return res.status(400).json({ error: kf.error });
  opts.keepFrames = kf.ranges;

  if (opts.timeframes.length && opts.keepFrames.length) {
    return res.status(400).json({
      error: "Use either 'Cut out time frames' or 'Create short video of frames', not both.",
    });
  }

  // Optional overlap: a second (slave) video mixed under the master.
  // Master keeps clear audio; slave plays quietly as background (e.g. nature sound).
  if (slave?.path) {
    opts.overlap = {
      slavePath: slave.path,
      mode: req.body.overlapMode === "audio" ? "audio" : "pip", // pip | audio
      slaveVolume: (() => {
        const v = parseFloat(req.body.slaveVolume);
        return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.2; // default 20%
      })(),
      pipPosition: req.body.pipPosition || "bottom-right",
      pipScale: (() => {
        const s = parseFloat(req.body.pipScale);
        return Number.isFinite(s) && s > 0 && s <= 1 ? s : 0.3; // default 30% width
      })(),
    };
  }

  const on = (v) => v === "true" || v === "on";

  // Optional split-screen mix: first video fills `ratio`, second (muted, looped) the rest.
  if (on(req.body.enableSplitMix)) {
    if (!second?.path) {
      return res.status(400).json({ error: "Mix two videos is enabled — upload a second video." });
    }
    opts.splitMix = {
      secondPath: second.path,
      ratio: (() => {
        const r = parseFloat(req.body.mixRatio);
        return Number.isFinite(r) && r > 0.05 && r < 0.95 ? r : 0.75; // default 75%
      })(),
      layout: req.body.mixLayout === "vertical" ? "vertical" : "horizontal",
      // Second video is muted by default; keep its audio only if explicitly asked.
      muteSecond: !(req.body.mixKeepSecondAudio === "true" || req.body.mixKeepSecondAudio === "on"),
      secondVolume: (() => {
        const v = parseFloat(req.body.mixSecondVolume);
        return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 1.0;
      })(),
    };
  }

  // Optional re-encode (mirrors: -map_metadata -1 -c:v libx264 -crf -preset -vf fps,scale -c:a aac).
  if (on(req.body.enableReencode)) {
    const presets = ["ultrafast","superfast","veryfast","faster","fast","medium","slow","slower","veryslow"];
    opts.reencode = {
      crf: (() => { const c = parseInt(req.body.reCrf, 10); return Number.isFinite(c) && c >= 0 && c <= 51 ? c : 20; })(),
      preset: presets.includes(req.body.rePreset) ? req.body.rePreset : "medium",
      fps: (() => { const f = parseInt(req.body.reFps, 10); return Number.isFinite(f) && f > 0 ? f : 30; })(),
      width: (() => { const w = parseInt(req.body.reWidth, 10); return Number.isFinite(w) && w > 0 ? w : 1920; })(),
    };
  }

  // Optional voiceover (narration prominent over the video).
  if (on(req.body.enableVoiceover) && voice?.path) {
    opts.voiceover = {
      voicePath: voice.path,
      bgVolume: (() => { const v = parseFloat(req.body.voiceBgVolume); return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.3; })(),
      replace: on(req.body.voiceReplace),
    };
  } else if (on(req.body.enableVoiceover) && !voice?.path) {
    return res.status(400).json({ error: "Voiceover is enabled — upload a narration audio file." });
  }

  // Optional intro/outro (prepend/append branded clips).
  if (on(req.body.enableIntroOutro)) {
    if (!intro?.path && !outro?.path) {
      return res.status(400).json({ error: "Intro/outro is enabled — upload an intro and/or outro clip." });
    }
    opts.introOutro = { introPath: intro?.path || null, outroPath: outro?.path || null };
  }

  // Optional watermark removal: cover/blur one or more rectangular regions
  // across the entire video (handles floating/moving watermarks by covering
  // each spot they roam to, or one region spanning their whole area).
  if (on(req.body.enableWatermark)) {
    const methods = ["delogo", "blur", "pixelate"];
    const method = methods.includes(req.body.wmMethod) ? req.body.wmMethod : "delogo";
    const wholeFrame = on(req.body.wmWholeFrame);

    if (wholeFrame) {
      // Whole-frame mode: apply the method to the entire video. delogo can't
      // interpolate a full frame (no clean edges), so fall back to blur there.
      opts.watermark = {
        method: method === "delogo" ? "blur" : method,
        wholeFrame: true,
        regions: [],
      };
    } else {
      const wm = parseWatermarkRegions(req.body.wmRegions);
      if (wm.error) return res.status(400).json({ error: wm.error });
      if (!wm.regions.length) {
        return res.status(400).json({ error: "Remove watermark is enabled — add at least one region, or enable 'Cover entire frame'." });
      }
      opts.watermark = { method, wholeFrame: false, regions: wm.regions };
    }
  }

  // Optional metadata rewrite (strip all, then set chosen tags).
  if (on(req.body.enableMetadata)) {
    opts.metadata = {
      title: (req.body.metaTitle || "").trim(),
      artist: (req.body.metaArtist || "").trim(),
      comment: (req.body.metaComment || "").trim(),
      encoder: (req.body.metaEncoder || "").trim(),
    };
  }

  const jobId = newJob();
  // Kick off processing without blocking the response.
  processJob(jobId, master.path, opts);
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
          jobId: dir.name,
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

// Resolve and validate a converted-video file path from jobId + name.
// Guards against path traversal by ensuring the result stays inside OUTPUT_DIR.
function resolveOutputFile(jobId, name) {
  if (!jobId || !name) return null;
  const target = path.resolve(OUTPUT_DIR, jobId, name);
  const jobRoot = path.resolve(OUTPUT_DIR) + path.sep;
  if (!target.startsWith(jobRoot)) return null; // outside output dir
  if (!target.toLowerCase().endsWith(".mp4")) return null;
  return target;
}

// Local date stamp like 2026-09-18 for trash sub-folders.
function todayStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Move a converted video to trash/<date>/ (folder auto-created on first use).
app.post("/api/trash", async (req, res) => {
  try {
    const src = resolveOutputFile(req.body.jobId, req.body.name);
    if (!src) return res.status(400).json({ error: "Invalid file reference." });

    const dateDir = path.join(TRASH_DIR, todayStamp());
    await fsp.mkdir(dateDir, { recursive: true }); // auto-create trash + date folder

    // Avoid overwriting an existing trashed file of the same name.
    let dest = path.join(dateDir, req.body.name);
    if (fs.existsSync(dest)) {
      const ext = path.extname(req.body.name);
      const stem = path.basename(req.body.name, ext);
      dest = path.join(dateDir, `${stem}_${Date.now()}${ext}`);
    }

    await fsp.rename(src, dest).catch(async (err) => {
      // rename fails across devices; fall back to copy+unlink.
      if (err.code === "EXDEV") {
        await fsp.copyFile(src, dest);
        await fsp.unlink(src);
      } else {
        throw err;
      }
    });

    // Remove the now-empty job directory if nothing else remains.
    const jobDir = path.join(OUTPUT_DIR, req.body.jobId);
    const remaining = await fsp.readdir(jobDir).catch(() => []);
    if (!remaining.length) await fsp.rmdir(jobDir).catch(() => {});

    res.json({ ok: true, trashedTo: path.relative(__dirname, dest) });
  } catch (err) {
    res.status(500).json({ error: err.message || "Could not move to trash." });
  }
});

// Permanently delete a converted video.
app.post("/api/delete", async (req, res) => {
  try {
    const target = resolveOutputFile(req.body.jobId, req.body.name);
    if (!target) return res.status(400).json({ error: "Invalid file reference." });

    await fsp.unlink(target);

    const jobDir = path.join(OUTPUT_DIR, req.body.jobId);
    const remaining = await fsp.readdir(jobDir).catch(() => []);
    if (!remaining.length) await fsp.rmdir(jobDir).catch(() => {});

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message || "Could not delete file." });
  }
});

app.get("/api/health", (_req, res) =>
  res.json({ ok: true, aiEnhancement: isAIEnhancementAvailable() })
);

app.listen(PORT, () => {
  console.log(`ClipXpert running at http://localhost:${PORT}`);
});
