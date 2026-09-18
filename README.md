# ClipXpert

Split long movies into parts, burn your channel name onto every part, enhance
video quality, and (optionally) run AI restoration on old footage. Runs locally,
powered by ffmpeg.

## Requirements

- Node.js 18+ (tested on v20)
- ffmpeg + ffprobe on `PATH` (tested on ffmpeg 8.0)

## Setup & run

```bash
cd /home/bala/YouTube/ClipXpert
npm install
npm start
```

Open http://localhost:3000

## Features

- **Channel name overlay** — burned onto every output. Default position is
  top-left; other positions available in the dropdown.
- **Part size (minutes)** — split a long movie into equal parts.
  - Leave it **blank** to produce a single full-length output (just adds the
    channel name and re-encodes).
  - Example: a 120-minute movie with part size `10` → 12 parts.
- **Enhance quality** — denoise (`hqdn3d`), gentle sharpen (`unsharp`), slight
  contrast/saturation lift (`eq`), plus a higher-quality x264 encode (crf 18, slow).
- **AI enhance old footage** — optional restoration/upscaling hook (off by default).
  See "AI enhancement" below.
- **Live progress** — separate progress bars for upload and for conversion.
  Conversion progress is streamed from the server over Server-Sent Events and is
  parsed from ffmpeg's real-time output.

## How it works

1. `POST /api/upload` stores the video, creates a job, and starts processing in
   the background, returning a `jobId`.
2. The browser opens `GET /api/progress/:jobId` (SSE) and updates the bars as the
   job moves through phases: probing → (enhancing) → converting → done.
3. `ffprobe` reads the duration; `ffmpeg` cuts each part and, when a channel name
   or enhancement is requested, re-encodes with the filter chain. With no name and
   no enhancement, parts are cut with fast stream copy.
4. Outputs are written to `output/<jobId>/` (`output.mp4` for a single video, or
   `part_001.mp4`, `part_002.mp4`, … when split) and served under `/output`.

## AI enhancement (provision for old videos)

AI enhancement is a pluggable extension point in `ai-enhance.js`. It is disabled
by default; if requested without a backend configured, the job fails with a clear
message.

To wire in a real upscaler (e.g. Real-ESRGAN, waifu2x, GFPGAN, Topaz CLI):

1. Install a CLI upscaler inside WSL Ubuntu.
2. Set environment variables before starting the server:
   ```bash
   export AI_ENHANCE_ENABLED=1
   export AI_ENHANCE_CMD="your-tool -i {in} -o {out} [options]"
   npm start
   ```
   `{in}` and `{out}` are replaced with the input/output paths. For anything with
   complex quoting, wrap your tool in a shell script and point `AI_ENHANCE_CMD` at
   the script.
3. The health endpoint (`GET /api/health`) reports `aiEnhancement: true` once
   configured, and the UI hint updates accordingly.

## Notes

- Uploads are stored in `uploads/` and deleted after processing.
- Generated files live in `output/<jobId>/`.
- Max upload size is 5 GB (configurable in `server.js`).
- Job state is in-memory; restarting the server clears progress tracking (the
  produced files remain on disk).
- For production you'd add auth, disk cleanup of old jobs, and a real queue for
  long videos.
