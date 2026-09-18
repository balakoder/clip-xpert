# ClipXpert — Roadmap / TODO

Work starts tomorrow. The current video conversion is still running, so nothing
here has been started yet. This file is the durable plan.

## Build tasks

- [ ] **Parallel processing with 5 Docker containers.** On default site launch,
  spin up 5 worker containers so up to 5 videos can be processed simultaneously.
  - docker-compose with 5 ffmpeg worker containers + a job queue
  - Dispatch uploaded jobs across the 5 workers; cap concurrency at 5
  - Wire the existing job/progress (SSE) flow to the queue

- [ ] **Thumbnail from a good scene.** Auto-generate a thumbnail by grabbing a
  representative frame from the source (e.g. scene-change detection or ffmpeg
  `thumbnail` filter).
  - Output size: **1280 × 720 px, 16:9**

- [ ] **Output standards.**
  - Resolution: **1080p minimum; 4K when appropriate** (don't upscale beyond source needlessly)
  - Container/format: **MP4**
  - Video codec: **H.264**
  - Audio: **AAC, clear voice**

- [ ] **Filename from main topic keyword.** Name outputs using the primary topic
  keyword rather than generic `output.mp4` / `part_NNN.mp4`.

- [ ] **Chapters for long videos.** Add chapter markers/metadata when the video is
  long enough. ⏱️

## AI TODO (blocked — no AI model integrated yet)

These require an AI model/backend that is not wired up yet. Do these after the
AI backend is integrated (see `ai-enhance.js` extension point).

- [ ] **Generate subtitles while processing** (speech-to-text → SRT/VTT track).
- [ ] **Translate subtitles Hindi ↔ English** (AI translation, both directions).
- [ ] **Translate voice/audio Hindi ↔ English** (AI voice translation / dubbing,
  both directions, clear voice output).

## Notes / decisions to confirm tomorrow

- Where the job queue lives (in-container vs a small broker like Redis/BullMQ).
- Whether the 5 containers share the `uploads/` and `output/` volumes.
- 4K "when appropriate" rule: only when the source is >= 4K, or also allow AI upscale?
- Which AI stack for subtitles/translation/voice (e.g. Whisper for STT,
  a translation model, and a TTS for dubbing).
