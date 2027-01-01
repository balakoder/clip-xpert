# 🎬 ClipXpert

A local, browser-based video editor for creators. Upload a movie, then split it,
cut sections, mute audio, overlay your channel name, mix a background video or
narration, add an intro/outro, enhance quality, re-encode, and rewrite metadata —
all powered by **ffmpeg**, running entirely on your own machine.

---

## ✨ Features at a glance

| Feature | What it does |
| --- | --- |
| 🏷️ **Channel name overlay** | Burns your channel name onto the video (position + font size configurable, default top-left, size 11). |
| ✂️ **Split into parts** | Breaks a long movie into equal parts by minutes. |
| 🎯 **Cut out time frames** | Removes one or more ranges and joins the rest into one continuous video. |
| 🔇 **Mute audio sections** | Silences the audio during one or more ranges (video untouched). |
| ✨ **Enhance quality** | Denoise + sharpen + contrast/saturation lift with a higher-quality encode. |
| 🤖 **AI enhance** | Pluggable hook for AI upscaling/restoration of old footage (off by default). |
| 🎞️ **Overlap a second video** | Play a second (slave) clip as picture-in-picture or background audio, mixed under the master. |
| 🔁 **Re-encode** | H.264 transcode with your CRF / preset / fps / width (strips metadata). |
| 🎙️ **Voiceover** | Mix a narration track over the video, prominent over lowered background audio. |
| 🎬 **Intro / outro** | Prepend and/or append branded clips, auto-matched to your video. |
| 🏷️ **Rewrite metadata** | Clears existing tags, then sets title / artist / comment / encoder. |
| 📊 **Live progress** | Separate upload + conversion progress bars (server-streamed). |
| 🗂️ **Converted library** | Lists every output; move to trash (dated folder) or delete permanently. |

> Every feature has its own **enable checkbox** and only runs when ticked, so you
> control exactly which operations apply.

---

## 🚀 Quick start

```bash
cd /home/bala/YouTube/ClipXpert
npm install
npm start
```

Open **http://localhost:3000**

### Requirements

- **Node.js** 18+ (tested on v20)
- **ffmpeg** + **ffprobe** on your `PATH` (tested on ffmpeg 8.0)

---

## 🐳 Run with Docker

The image bundles ffmpeg, so nothing else is needed on the host.

```bash
# Build
docker build -t clipxpert .

# Run (maps port 3000 and persists generated media to the host)
docker run -d --name clipxpert \
  -p 3000:3000 \
  -v "$PWD/output:/app/output" \
  -v "$PWD/trash:/app/trash" \
  clipxpert
```

Then open **http://localhost:3000**

**Notes**
- `output/` and `trash/` are mounted so converted videos survive container restarts.
- Uploads are temporary; mount `/app/uploads` too if you want them persisted.
- Override the port with `-e PORT=8080 -p 8080:8080`.

---

## 📖 Feature details

### 🏷️ Channel name overlay
Burns a text overlay onto every output.
- **Position** — top-left (default), top-right, bottom-left, bottom-right, top,
  bottom, or center.
- **Font size** — default **11**.
- Leave the channel name blank to skip the overlay.

### ✂️ Split into parts
Splits a long movie into equal parts.
- Enter a **part size in minutes**.
- Example: a 120-minute movie with part size `10` → **12 parts**
  (`name_part_001.mp4`, `name_part_002.mp4`, …).
- Leave the feature off to keep one full-length video.

### 🎯 Cut out time frames
Enter one or more start–end ranges to **remove**. Everything outside the ranges is
joined back into **one continuous video**.
- Times accept seconds (`90`) or `HH:MM:SS` / `MM:SS` (`00:01:30`).
- Example: cut `10:00–12:00` from a 60-min video → a ~58-min video with that chunk gone.
- Overlapping ranges are merged automatically.

### 🔇 Mute audio sections
Silences the audio during one or more ranges while keeping the video intact.
- Times are on the original video's timeline.
- Add as many mute ranges as you like.

### ✨ Enhance quality
Light restoration for older/low-quality footage:
- `hqdn3d` denoise, `unsharp` sharpen, `eq` contrast/saturation lift.
- Encoded at higher quality (x264 CRF 18, slow preset).

### 🤖 AI enhance (old footage)
A **pluggable** extension point for AI upscaling/restoration. Off by default; see
[AI enhancement setup](#-ai-enhancement-setup).

### 🎞️ Overlap a second video
Play two videos at once. The **master** keeps clear audio; the **slave**
(e.g. nature/water footage) is mixed in quietly as background.
- **Display mode**
  - *Picture-in-picture* — slave shown small in a corner (position + size configurable).
  - *Audio only* — master video full-screen, slave used only as background sound.
- **Slave volume** — default `0.2` (20%).
- The slave **loops** if shorter than the master, and is **trimmed** if longer.

### 🔁 Re-encode
Transcode with explicit settings. Mirrors:

```bash
ffmpeg -i input.mp4 \
  -map_metadata -1 \
  -c:v libx264 -crf 20 -preset medium \
  -vf "fps=30,scale=1920:-2" \
  -c:a aac -b:a 192k \
  output_reencoded.mp4
```

- **CRF** (0–51, lower = better), **preset**, **fps**, and **width** (height auto).
- Strips existing metadata (`-map_metadata -1`).

### 🎙️ Voiceover
Mix a narration track over the video.
- Upload an **audio** (or video) file as the narration — it plays at full volume.
- **Original audio volume** — lowered under the narration (default `0.3`).
- **Replace original audio** — optionally drop the original and keep only the narration.

### 🎬 Intro / outro
Add branded bumpers.
- Upload an **intro** and/or **outro** clip.
- Clips are scaled/padded to match your main video, then joined:
  **intro → video → outro**.

### 🏷️ Rewrite metadata
Clears all existing tags, then sets the ones you provide:
- **Title**, **Artist / author**, **Comment**, **Encoder tag**.
- Blank fields are left unset. Fast, lossless (stream copy).

### 📊 Live progress
Two progress bars — **upload** (real byte progress) and **conversion** (streamed
from the server over Server-Sent Events, parsed from ffmpeg's real-time output).

### 🗂️ Converted-video library
Every output is listed with a preview, size, and date (survives page refresh).
- **Move to trash** — moves the file into `trash/<YYYY-MM-DD>/` (folder auto-created).
- **Delete** — permanently removes the file (with confirmation).

---

## ⚙️ Processing pipeline

Features are applied in this order, so they compose cleanly:

```
upload → AI enhance → overlap → re-encode → voiceover → intro/outro
       → crop / mute / overlay / split → (join) → metadata → output
```

Only the enabled steps run; everything else is skipped.

---

## 🔌 AI enhancement setup

AI enhancement lives in `ai-enhance.js` and is disabled by default. If requested
without a backend configured, the job fails with a clear message.

To wire in a real upscaler (e.g. Real-ESRGAN, waifu2x, GFPGAN, Topaz CLI):

1. Install a CLI upscaler inside WSL Ubuntu.
2. Set environment variables before starting the server:
   ```bash
   export AI_ENHANCE_ENABLED=1
   export AI_ENHANCE_CMD="your-tool -i {in} -o {out} [options]"
   npm start
   ```
   `{in}` and `{out}` are replaced with the input/output paths. For complex
   quoting, wrap your tool in a shell script and point `AI_ENHANCE_CMD` at it.
3. `GET /api/health` then reports `aiEnhancement: true`, and the UI hint updates.

---

## 🌐 API reference

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `POST` | `/api/upload` | Upload video(s) + options; starts a job, returns `{ jobId }`. |
| `GET` | `/api/progress/:jobId` | Server-Sent Events stream of job progress. |
| `GET` | `/api/library` | List all converted videos. |
| `POST` | `/api/trash` | Move a converted video to `trash/<date>/`. |
| `POST` | `/api/delete` | Permanently delete a converted video. |
| `GET` | `/api/health` | Health check + AI availability flag. |

Upload accepts these file fields: `video` (master, required), `slave`, `voice`,
`intro`, `outro`.

---

## 📁 Project layout

```
ClipXpert/
├── server.js         Express API + ffmpeg pipeline
├── ai-enhance.js     Pluggable AI-enhancement hook
├── package.json
├── Dockerfile
├── public/
│   ├── index.html    UI
│   ├── app.js        upload, progress, library, feature toggles
│   └── style.css     light theme
├── uploads/          temporary uploads (auto-cleaned)
├── output/<jobId>/   generated videos
└── trash/<date>/     trashed videos
```

---

## 📝 Notes & limits

- Uploads are stored in `uploads/` and deleted after processing.
- Generated files live in `output/<jobId>/` and are served under `/output`.
- Max upload size is **5 GB** (configurable in `server.js`).
- Job/progress state is in-memory — restarting the server clears progress
  tracking, but produced files remain on disk.
- Cut, overlap, voiceover, intro/outro, and re-encode re-encode the video, so
  they take longer than a plain copy on long movies.
- For production you'd add auth, automatic cleanup of old jobs, and a real queue
  (see `TODO.md` for the roadmap, including parallel Docker workers).
