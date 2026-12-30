"""Exercise local Windows codecs using generated fixtures and report each result."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import time


def run(*command, timeout=180):
    start = time.perf_counter()
    result = subprocess.run(command, capture_output=True, text=True, errors="replace", timeout=timeout)
    elapsed = time.perf_counter() - start
    if result.returncode:
        detail = (result.stderr or result.stdout).strip()
        raise RuntimeError(f"{command[0]} exit {result.returncode}: {detail[-2200:]}")
    return result.stdout, result.stderr, elapsed


def ffmpeg(*args):
    return run("ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error", "-xerror", *args)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def frame_times(path):
    output, _, _ = run(
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_frames",
        "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", path,
    )
    return [float(frame["best_effort_timestamp_time"]) for frame in json.loads(output)["frames"]]


def inspect(path):
    output, _, _ = run("ffprobe", "-v", "error", "-show_streams", "-of", "json", path)
    return json.loads(output)["streams"]


def fixture(path, size, bitrate):
    ffmpeg(
        "-f", "lavfi", "-i", f"testsrc2=size={size}:rate=30:duration=3",
        "-f", "lavfi", "-i", "sine=frequency=997:sample_rate=48000:duration=3",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
        "-b:v", str(bitrate), "-color_primaries", "bt709", "-color_trc", "bt709",
        "-colorspace", "bt709", "-c:a", "aac", "-b:a", "192k", "-ac", "2", path,
    )


def check_mp4(path, resolution, frames):
    video, audio = inspect(path)
    require(video["codec_name"] == "h264", "Expected H.264")
    require((video["width"], video["height"]) == resolution, "Incorrect coded dimensions")
    require(video["pix_fmt"] == "yuv420p", "Expected 8-bit 4:2:0")
    require(audio["codec_name"] == "aac" and audio["profile"] == "LC", "Expected AAC-LC")
    require(audio["sample_rate"] == "48000" and audio["channels"] == 2, "Incorrect audio layout")
    require(len(frame_times(path)) == frames, f"Expected {frames} decoded video frames")
    require(abs(float(video["duration"]) - 3) <= 0.034, "Video duration is outside one frame")
    require(abs(float(audio["duration"]) - 3) <= 0.050, "Audio duration is outside 50 ms")
    return f"{frames} frames, video/audio {video['duration']}/{audio['duration']} s"


def encode(source, target, encoder, bitrate, *options):
    _, _, elapsed = ffmpeg(
        "-hwaccel", "none", "-i", source, "-c:v", encoder, *options,
        "-b:v", str(bitrate), "-g", "30", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", target,
    )
    return elapsed


def check_ffmpeg_timing(vfr, rotated):
    timestamps = frame_times(vfr)
    expected = [(base + delta) / 30 for base in range(0, 90, 5) for delta in (0, 1)]
    require(len(timestamps) == len(expected), "Unexpected VFR frame count")
    require(all(abs(actual - wanted) <= 0.001 for actual, wanted in zip(timestamps, expected)),
            "VFR timestamps differ from the source schedule by more than 1 ms")
    video = inspect(rotated)[0]
    rotation = next((entry["rotation"] for entry in video.get("side_data_list", []) if "rotation" in entry), None)
    require(rotation == 90, "Expected +90-degree display matrix")
    _, output, _ = run(
        "ffmpeg", "-hide_banner", "-nostdin", "-i", rotated,
        "-vf", "showinfo", "-frames:v", "1", "-an", "-f", "null", "-",
    )
    require("s:1080x1920" in output, "Expected a portrait frame after applying the rotation")
    return f"{len(timestamps)} VFR timestamps within 1 ms, matrix +{rotation} degrees, output 1080x1920"


def native_decode(executable, source, kind, expected_pts=None):
    output, _, elapsed = run(executable, kind, source)
    if expected_pts is not None:
        actual = [int(timestamp) / 10_000_000 for timestamp in re.findall(r"^video_pts_100ns=(\d+)$", output, re.M)]
        require(len(actual) == len(expected_pts), f"Native Source Reader returned {len(actual)} video timestamps")
        require(all(abs(a - b) <= 0.001 for a, b in zip(actual, expected_pts)), "WMF video PTS differs by >1 ms")
    summary = " ".join(line for line in output.splitlines() if not line.startswith("video_pts_100ns="))
    return f"{elapsed:.3f}s process wall, {summary}"


def seek(source):
    elapsed_ms = []
    for timestamp in (2.77, 0.12, 1.63, 0.82, 2.14, 0.53, 1.12, 2.51, 1.92, 0.25):
        output, _, elapsed = ffmpeg(
            "-hwaccel", "none", "-ss", str(timestamp), "-i", source,
            "-frames:v", "1", "-an", "-f", "framemd5", "-",
        )
        require(sum(not line.startswith("#") for line in output.splitlines()) == 1, "Seek produced no frame")
        elapsed_ms.append(elapsed * 1000)
    return f"process wall p50 {statistics.median(elapsed_ms):.0f}ms, p95 {max(elapsed_ms):.0f}ms (n=10)"


def cancel(source, output_dir):
    staging = output_dir / "cancel.partial.mp4"
    destination = output_dir / "cancel.mp4"
    require(not destination.exists(), "Cancellation destination already exists")
    with subprocess.Popen(
        [
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-re",
            "-stream_loop", "-1", "-hwaccel", "none", "-i", str(source),
            "-c:v", "libx264", "-preset", "ultrafast", "-an", str(staging),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as process:
        try:
            deadline = time.monotonic() + 15
            while not staging.exists() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
            require(staging.exists() and process.poll() is None, "Encode failed to start before cancellation")
            start = time.perf_counter()
            process.terminate()
            code = process.wait(timeout=5)
            require(code != 0, "Cancellation unexpectedly reported success")
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            staging.unlink(missing_ok=True)
    require(not staging.exists() and not destination.exists(), "Canceled export left an output")
    return f"terminate, reap and delete staging file in {(time.perf_counter() - start) * 1000:.0f}ms"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="New directory for generated media and results.json")
    parser.add_argument("--native", type=Path, help="Standalone media-foundation.exe from media_foundation.cpp")
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    native = args.native.resolve(strict=True) if args.native else None

    report = {"tools": {}, "cases": {}}
    for tool in ("ffmpeg", "ffprobe"):
        path = Path(shutil.which(tool))
        with path.open("rb") as binary:
            digest = hashlib.file_digest(binary, "sha256").hexdigest()
        version, _, _ = run(tool, "-version")
        report["tools"][tool] = {"sha256": digest, "version": version.strip()}

    def case(label, probe):
        try:
            detail = probe()
            status = "PASS"
        except (RuntimeError, ValueError, OSError, subprocess.TimeoutExpired) as error:
            status, detail = "FAIL", str(error)
        report["cases"][label] = {"status": status, "detail": detail}
        print(f"{status} {label}: {detail}", flush=True)

    wav = output / "pcm.wav"
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=997:sample_rate=48000:duration=3",
           "-ac", "2", "-c:a", "pcm_s16le", wav)

    def check_wav():
        pcm, = inspect(wav)
        require(pcm["codec_name"] == "pcm_s16le" and pcm["sample_rate"] == "48000" and pcm["channels"] == 2,
                "Expected stereo 48 kHz PCM16")
        _, _, elapsed = ffmpeg("-i", wav, "-vn", "-f", "null", "-")
        return f"{pcm['duration']}s decoded, {elapsed:.3f}s process wall"

    case("FFmpeg PCM WAV", check_wav)
    if native:
        case("WMF PCM WAV", lambda: native_decode(native, wav, "wav"))

    for label, width, height, bitrate in (
        ("1080p30", 1920, 1080, 8_000_000), ("4K30", 3840, 2160, 32_000_000),
    ):
        source = output / f"{label}.mp4"
        fixture(source, f"{width}x{height}", bitrate)
        case(f"{label} fixture H.264/AAC MP4", lambda: check_mp4(source, (width, height), 90))

        def decode(acceleration):
            _, _, elapsed = ffmpeg("-hwaccel", acceleration, "-i", source, "-f", "null", "-")
            return f"{elapsed:.3f}s process wall"

        case(f"{label} FFmpeg forced D3D11VA decode", lambda: decode("d3d11va"))
        case(f"{label} FFmpeg software decode", lambda: decode("none"))
        case(f"{label} FFmpeg software seek", lambda: seek(source))

        def ffmpeg_transcode(encoder, suffix, *options):
            target = output / f"{label}-{suffix}.mp4"
            elapsed = encode(source, target, encoder, bitrate, *options)
            return f"{elapsed:.3f}s encode process wall, {check_mp4(target, (width, height), 90)}"

        case(f"{label} FFmpeg forced hardware MFT encode",
             lambda: ffmpeg_transcode("h264_mf", "mf-hardware", "-hw_encoding", "1"))
        case(f"{label} FFmpeg software MFT encode",
             lambda: ffmpeg_transcode("h264_mf", "mf-software", "-hw_encoding", "0"))
        case(f"{label} FFmpeg libx264 software encode",
             lambda: ffmpeg_transcode("libx264", "x264", "-preset", "veryfast"))
        if native:
            case(f"{label} WMF software decode", lambda: native_decode(native, source, "av", frame_times(source)))

            def native_transcode():
                target = output / f"{label}-native.mp4"
                target.touch(exist_ok=False)
                try:
                    _, _, elapsed = run(native, "av", source, target, str(bitrate), timeout=30)
                    return f"{elapsed:.3f}s transcode process wall, {check_mp4(target, (width, height), 90)}"
                except subprocess.TimeoutExpired as error:
                    stage_log = error.stdout or ""
                    if isinstance(stage_log, bytes):
                        stage_log = stage_log.decode("utf-8", errors="replace")
                    stages = ", ".join(line for line in stage_log.splitlines() if line.startswith("sink_"))
                    target.unlink()
                    raise RuntimeError(f"Native export timed out at 30s; killed process and removed staging file ({stages})") from error
                except (RuntimeError, ValueError, OSError):
                    target.unlink(missing_ok=True)
                    raise

            case(f"{label} WMF software transcode", native_transcode)

        if width == 1920:
            vfr = output / "vfr.mp4"
            rotated = output / "rotated.mp4"
            ffmpeg(
                "-i", source, "-vf", r"select=lt(mod(n\,5)\,2)", "-fps_mode", "vfr",
                "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "copy", vfr,
            )
            ffmpeg("-display_rotation:v:0", "90", "-i", source, "-map", "0", "-c", "copy", rotated)
            case("FFmpeg VFR PTS and rotation", lambda: check_ffmpeg_timing(vfr, rotated))
            if native:
                case("WMF VFR PTS", lambda: native_decode(native, vfr, "av", frame_times(vfr)))
                case("WMF rotated decode, inspect reported attribute",
                     lambda: native_decode(native, rotated, "av", frame_times(rotated)))
            case("FFmpeg process cancellation", lambda: cancel(source, output))

    with (output / "results.json").open("w", encoding="utf-8") as log:
        json.dump(report, log, indent=2, ensure_ascii=False)
        log.write("\n")
    print(f"Detailed results: {output / 'results.json'}")
    # The spike records unsupported paths as FAIL and still completes the matrix.
    # Missing prerequisites and fixture failures stop the run.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
