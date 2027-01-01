#!/usr/bin/env python3
"""
dewatermark.py — batch-remove a MOVING watermark from videos using OpenCV inpainting.

Approach (Method 2a): you supply the watermark's starting bounding box and a
motion model. For each frame the tool computes where the box is, builds a mask,
and inpaints that region so the background is reconstructed (not just blurred).
The original audio is re-muxed back with ffmpeg.

This is a *semi-automatic* tool: it does not detect the watermark for you, you
tell it where the box starts and how it moves. That makes it reliable and fast,
with no AI model required.

Examples
--------
Static logo in a fixed box:
    python dewatermark.py in.mp4 --box 40,40,180,60 --motion static

Watermark drifting at constant velocity (pixels/second):
    python dewatermark.py in.mp4 --box 40,40,180,60 --motion linear --velocity 60,35

DVD-logo style bouncing watermark:
    python dewatermark.py in.mp4 --box 40,40,180,60 --motion bounce --velocity 120,90

Batch a whole folder into ./cleaned:
    python dewatermark.py ./clips --out ./cleaned --box 40,40,180,60 --motion bounce --velocity 120,90

Notes
-----
* Coordinates are pixels on the source frame: x,y = top-left corner, w,h = size.
* --velocity is in pixels PER SECOND (converted to per-frame using the video fps).
* cv2.inpaint is best for small/medium regions; very large boxes over detailed
  footage may look soft. Keep the box as tight as possible around the watermark.
"""

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from glob import glob

import cv2
import numpy as np

VIDEO_EXTS = {".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v", ".flv", ".wmv", ".mpg", ".mpeg", ".ts"}


# ---------------------------------------------------------------------------
# Argument parsing helpers
# ---------------------------------------------------------------------------
def parse_box(s):
    """Parse 'x,y,w,h' into a tuple of four ints. Validates w,h > 0."""
    try:
        parts = [int(round(float(p))) for p in s.split(",")]
    except ValueError:
        raise argparse.ArgumentTypeError("--box must be four numbers: x,y,w,h")
    if len(parts) != 4:
        raise argparse.ArgumentTypeError("--box must have exactly 4 values: x,y,w,h")
    x, y, w, h = parts
    if w <= 0 or h <= 0:
        raise argparse.ArgumentTypeError("--box width and height must be > 0")
    if x < 0 or y < 0:
        raise argparse.ArgumentTypeError("--box x and y must be >= 0")
    return (x, y, w, h)


def parse_velocity(s):
    """Parse 'vx,vy' (pixels/second) into a tuple of two floats."""
    try:
        parts = [float(p) for p in s.split(",")]
    except ValueError:
        raise argparse.ArgumentTypeError("--velocity must be two numbers: vx,vy")
    if len(parts) != 2:
        raise argparse.ArgumentTypeError("--velocity must have exactly 2 values: vx,vy")
    return (parts[0], parts[1])


# ---------------------------------------------------------------------------
# Motion model: where is the box on frame N?
# ---------------------------------------------------------------------------
def box_at_frame(n, box0, motion, vel_per_frame, frame_w, frame_h):
    """
    Return (x, y, w, h) of the watermark box at frame index n (0-based).

    * static : box never moves.
    * linear : box0 + velocity * n, clamped to stay inside the frame.
    * bounce : box0 + velocity * n, reflecting off the frame edges (DVD logo).
    """
    x0, y0, w, h = box0
    vx, vy = vel_per_frame

    if motion == "static" or (vx == 0 and vy == 0):
        x, y = x0, y0
    elif motion == "linear":
        x = x0 + vx * n
        y = y0 + vy * n
        # Clamp so the box stays fully on-screen.
        x = max(0, min(x, frame_w - w))
        y = max(0, min(y, frame_h - h))
    elif motion == "bounce":
        # Reflect position within [0, frame-size] using a triangle wave on each axis.
        x = _reflect(x0 + vx * n, 0, max(1, frame_w - w))
        y = _reflect(y0 + vy * n, 0, max(1, frame_h - h))
    else:
        x, y = x0, y0

    return (int(round(x)), int(round(y)), w, h)


def _reflect(value, lo, hi):
    """Fold `value` back into [lo, hi] as if bouncing off both ends."""
    if hi <= lo:
        return lo
    span = hi - lo
    period = 2 * span
    t = (value - lo) % period
    if t < 0:
        t += period
    if t > span:
        t = period - t
    return lo + t


# ---------------------------------------------------------------------------
# Core per-video processing
# ---------------------------------------------------------------------------
def has_audio_stream(path):
    """True if the file has at least one audio stream (via ffprobe)."""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "a",
             "-show_entries", "stream=index", "-of", "csv=p=0", path],
            capture_output=True, text=True, check=True,
        )
        return bool(out.stdout.strip())
    except Exception:
        return False


def process_video(in_path, out_path, box0, motion, velocity, method, pad, feather, quiet):
    """Inpaint the moving watermark out of one video, then re-mux the audio."""
    cap = cv2.VideoCapture(in_path)
    if not cap.isOpened():
        raise RuntimeError(f"Could not open video: {in_path}")

    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    if fps <= 0:
        fps = 30.0
    frame_w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    frame_h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 0

    # Validate the box fits the frame.
    bx, by, bw, bh = box0
    if bx + bw > frame_w or by + bh > frame_h:
        cap.release()
        raise RuntimeError(
            f"Box {box0} does not fit inside {frame_w}x{frame_h} for {os.path.basename(in_path)}"
        )

    # Velocity: pixels/second -> pixels/frame.
    vel_per_frame = (velocity[0] / fps, velocity[1] / fps)

    inpaint_flag = cv2.INPAINT_NS if method == "ns" else cv2.INPAINT_TELEA

    # Write the processed video (no audio yet) to a temp file next to the output.
    tmp_dir = tempfile.mkdtemp(prefix="dewm_")
    tmp_video = os.path.join(tmp_dir, "video.mp4")
    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(tmp_video, fourcc, fps, (frame_w, frame_h))
    if not writer.isOpened():
        cap.release()
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise RuntimeError("Could not open VideoWriter (codec unavailable).")

    name = os.path.basename(in_path)
    n = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break

            x, y, w, h = box_at_frame(n, box0, motion, vel_per_frame, frame_w, frame_h)
            # Pad the box outward a little so we also cover soft edges / shadows.
            x0 = max(0, x - pad)
            y0 = max(0, y - pad)
            x1 = min(frame_w, x + w + pad)
            y1 = min(frame_h, y + h + pad)

            mask = np.zeros((frame_h, frame_w), dtype=np.uint8)
            mask[y0:y1, x0:x1] = 255
            if feather > 0:
                # Grow the mask a touch so inpainting blends past the exact edge.
                k = 2 * feather + 1
                mask = cv2.dilate(mask, np.ones((k, k), np.uint8), iterations=1)

            # Inpaint radius scales mildly with box size for better fill.
            radius = max(3, min(15, (w + h) // 40))
            cleaned = cv2.inpaint(frame, mask, radius, inpaint_flag)
            writer.write(cleaned)

            n += 1
            if not quiet and (n % 30 == 0 or n == total):
                if total > 0:
                    pct = n * 100 // total
                    print(f"\r  {name}: {n}/{total} frames ({pct}%)", end="", flush=True)
                else:
                    print(f"\r  {name}: {n} frames", end="", flush=True)
    finally:
        cap.release()
        writer.release()

    if not quiet:
        print(f"\r  {name}: {n} frames done.                      ")

    # Re-mux: take processed video + original audio into the final output.
    _mux_audio(in_path, tmp_video, out_path, fps, quiet)
    shutil.rmtree(tmp_dir, ignore_errors=True)
    return n


def _mux_audio(original_path, processed_video, out_path, fps, quiet):
    """Combine the processed (video-only) file with the original audio via ffmpeg."""
    audio = has_audio_stream(original_path)
    args = ["ffmpeg", "-y", "-i", processed_video]
    if audio:
        args += ["-i", original_path,
                 "-map", "0:v:0", "-map", "1:a:0",
                 "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
                 "-c:a", "aac", "-b:a", "192k"]
    else:
        args += ["-map", "0:v:0",
                 "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p"]
    args += ["-movflags", "+faststart", out_path]

    res = subprocess.run(args, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"ffmpeg mux failed:\n{res.stderr[-1500:]}")


# ---------------------------------------------------------------------------
# Input discovery (file, glob, or directory) + batch driver
# ---------------------------------------------------------------------------
def collect_inputs(inputs):
    """Expand files, globs and directories into a flat list of video paths."""
    found = []
    for item in inputs:
        if os.path.isdir(item):
            for entry in sorted(os.listdir(item)):
                p = os.path.join(item, entry)
                if os.path.isfile(p) and os.path.splitext(p)[1].lower() in VIDEO_EXTS:
                    found.append(p)
        else:
            matches = glob(item)
            if matches:
                for m in matches:
                    if os.path.isfile(m) and os.path.splitext(m)[1].lower() in VIDEO_EXTS:
                        found.append(m)
            elif os.path.isfile(item):
                found.append(item)
    # De-dup while preserving order.
    seen = set()
    unique = []
    for p in found:
        rp = os.path.abspath(p)
        if rp not in seen:
            seen.add(rp)
            unique.append(p)
    return unique


def is_dir_like(out_opt):
    """
    Decide whether --out should be treated as a directory.

    True when it already exists as a dir, ends with a path separator, or has no
    file extension (so 'cleaned' or './out' => directory, 'clip.mp4' => file).
    """
    if os.path.isdir(out_opt):
        return True
    if out_opt.endswith(("/", "\\")):
        return True
    return os.path.splitext(out_opt)[1] == ""


def output_path_for(in_path, out_opt):
    """Decide the output path for a given input, given --out (dir, file, or None)."""
    base = os.path.splitext(os.path.basename(in_path))[0]
    if out_opt is None:
        d = os.path.dirname(os.path.abspath(in_path))
        return os.path.join(d, f"{base}_nowm.mp4")
    if is_dir_like(out_opt):
        os.makedirs(out_opt, exist_ok=True)
        return os.path.join(out_opt, f"{base}_nowm.mp4")
    # Treat as a single-file output path (only sensible for a single input).
    parent = os.path.dirname(os.path.abspath(out_opt))
    os.makedirs(parent, exist_ok=True)
    return out_opt


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Batch-remove a moving watermark using a bounding box + motion model (OpenCV inpainting).",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    ap.add_argument("inputs", nargs="+", help="Video file(s), glob(s), or a directory.")
    ap.add_argument("--box", required=True, type=parse_box,
                    help="Starting watermark box as x,y,w,h in pixels (top-left origin).")
    ap.add_argument("--motion", choices=["static", "linear", "bounce"], default="static",
                    help="How the box moves over time (default: static).")
    ap.add_argument("--velocity", type=parse_velocity, default=(0.0, 0.0),
                    help="Box speed vx,vy in pixels/second (for linear/bounce). Default 0,0.")
    ap.add_argument("--method", choices=["telea", "ns"], default="telea",
                    help="Inpainting algorithm: telea (fast) or ns (Navier-Stokes). Default telea.")
    ap.add_argument("--pad", type=int, default=4,
                    help="Expand the box by this many pixels on each side (default 4).")
    ap.add_argument("--feather", type=int, default=2,
                    help="Dilate the mask by this radius to blend edges (default 2).")
    ap.add_argument("--out", default=None,
                    help="Output directory or file. Default: '<name>_nowm.mp4' beside each input.")
    ap.add_argument("--quiet", action="store_true", help="Suppress per-frame progress.")
    args = ap.parse_args(argv)

    videos = collect_inputs(args.inputs)
    if not videos:
        print("No video files found for the given inputs.", file=sys.stderr)
        return 2

    # If --out is a single file path but there are multiple inputs, that's ambiguous.
    out_is_filelike = args.out is not None and not is_dir_like(args.out)
    if out_is_filelike and len(videos) > 1:
        print("--out is a single file but multiple inputs were given; pass a directory instead.",
              file=sys.stderr)
        return 2

    print(f"Found {len(videos)} video(s). motion={args.motion} "
          f"box={args.box} velocity={args.velocity} method={args.method}")

    failures = 0
    for i, in_path in enumerate(videos, 1):
        out_path = output_path_for(in_path, args.out)
        print(f"[{i}/{len(videos)}] {os.path.basename(in_path)} -> {out_path}")
        try:
            process_video(
                in_path, out_path, args.box, args.motion, args.velocity,
                args.method, args.pad, args.feather, args.quiet,
            )
        except Exception as e:  # noqa: BLE001 - report and continue the batch
            failures += 1
            print(f"  ERROR: {e}", file=sys.stderr)

    done = len(videos) - failures
    print(f"\nFinished: {done} succeeded, {failures} failed.")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
