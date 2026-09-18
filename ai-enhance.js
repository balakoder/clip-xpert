// ai-enhance.js
// -----------------------------------------------------------------------------
// Pluggable AI video-enhancement provision for ClipXpert.
//
// This module is the single extension point for AI-based restoration/upscaling
// of old or low-quality footage (e.g. Real-ESRGAN, GFPGAN, waifu2x, Topaz CLI).
// It is OFF by default and only runs when the user ticks "AI enhance".
//
// The default implementation is a safe no-op stub that fails loudly if invoked
// without a configured backend, so the rest of the app keeps working today and
// you can wire in a real model later without changing server.js.
//
// TO ENABLE A REAL BACKEND:
//   1. Install a CLI upscaler in your WSL Ubuntu, e.g. Real-ESRGAN:
//        pip install realesrgan   (or use realesrgan-ncnn-vulkan binary)
//   2. Set env vars before starting the server:
//        AI_ENHANCE_CMD   full command template, use {in} and {out} placeholders
//        AI_ENHANCE_ENABLED=1
//      Example (frame-by-frame pipelines will differ; see runExternalTool):
//        export AI_ENHANCE_ENABLED=1
//        export AI_ENHANCE_CMD="realesrgan-ncnn-vulkan -i {in} -o {out} -n realesr-animevideov3"
//   3. Restart the server. The "AI enhance" option will now do real work.
// -----------------------------------------------------------------------------

import { spawn } from "node:child_process";

const AI_ENABLED = process.env.AI_ENHANCE_ENABLED === "1";
const AI_CMD = process.env.AI_ENHANCE_CMD || "";

export function isAIEnhancementAvailable() {
  return AI_ENABLED && AI_CMD.trim().length > 0;
}

/**
 * Enhance a video with an external AI tool.
 *
 * @param {string} inputPath   source video
 * @param {string} outputPath  destination for the enhanced video
 * @param {object} [options]
 * @param {(fraction:number)=>void} [options.onProgress]  0..1 progress callback
 * @returns {Promise<string>} resolves to the output path on success
 */
export async function enhanceWithAI(inputPath, outputPath, options = {}) {
  const { onProgress } = options;

  if (!isAIEnhancementAvailable()) {
    throw new Error(
      "AI enhancement is not configured on this server. " +
      "Set AI_ENHANCE_ENABLED=1 and AI_ENHANCE_CMD to a valid upscaler command " +
      "(see ai-enhance.js for setup). Uncheck 'AI enhance' to process without it."
    );
  }

  return runExternalTool(AI_CMD, inputPath, outputPath, onProgress);
}

/**
 * Runs a configured external command, substituting {in} and {out} placeholders.
 * Kept intentionally generic so different AI backends can be swapped via env.
 */
function runExternalTool(template, inputPath, outputPath, onProgress) {
  return new Promise((resolve, reject) => {
    const filled = template
      .replaceAll("{in}", inputPath)
      .replaceAll("{out}", outputPath);

    // Simple whitespace tokenizer. For complex quoting, wrap your tool in a
    // shell script and point AI_ENHANCE_CMD at that script instead.
    const [cmd, ...args] = filled.split(/\s+/).filter(Boolean);

    const proc = spawn(cmd, args);
    let stderrTail = "";

    proc.stderr.on("data", (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000);
      // Best-effort progress: many CLIs print a percentage we can scrape.
      const m = /([0-9]{1,3})(?:\.[0-9]+)?%/.exec(d.toString());
      if (m && onProgress) {
        const pct = Math.min(100, parseInt(m[1], 10)) / 100;
        onProgress(pct);
      }
    });
    proc.on("error", (err) =>
      reject(new Error(`AI enhancer failed to start: ${err.message}`))
    );
    proc.on("close", (code) => {
      if (code === 0) {
        onProgress?.(1);
        resolve(outputPath);
      } else {
        reject(new Error(`AI enhancer exited with code ${code}\n${stderrTail}`));
      }
    });
  });
}
