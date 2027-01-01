
"""Generate and attest local CFR inputs for the Windows source preview benchmark."""

import argparse
import hashlib
import json
import subprocess
from fractions import Fraction
from pathlib import Path

FRAMES = 1800
CASES = (("1080p30", 1920, 1080, 30), ("4k30", 3840, 2160, 30),
         ("4k30-long-gop", 3840, 2160, 240))


def sha256(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def run(*args):
    return subprocess.check_output(args, text=True)


def generate(root, name, width, height, gop):
    file = root / (name + ".mp4")
    subprocess.run([
        "ffmpeg", "-nostdin", "-loglevel", "error", "-n", "-f", "lavfi",
        "-i", f"testsrc2=size={width}x{height}:rate=30",
        "-frames:v", str(FRAMES), "-an", "-c:v", "libx264", "-preset", "ultrafast",
        "-crf", "24", "-pix_fmt", "yuv420p", "-color_range", "tv",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
        "-x264-params", f"keyint={gop}:min-keyint={gop}:scenecut=0:open-gop=0",
        "-video_track_timescale", "30000", str(file),
    ], check=True)
    data = json.loads(run(
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_streams", "-show_packets",
        "-show_entries",
        "stream=codec_name,width,height,pix_fmt,time_base,r_frame_rate,color_space:"
        "packet=pts,flags", "-of", "json", str(file),
    ))
    stream, = data["streams"]
    packets = data["packets"]
    time_base = Fraction(stream["time_base"])
    keyframes = [i for i, packet in enumerate(packets) if "K" in packet["flags"]]
    if (stream["codec_name"], stream["width"], stream["height"], stream["pix_fmt"],
        stream["r_frame_rate"], stream["color_space"]) != ("h264", width, height, "yuv420p", "30/1", "bt709"):
        raise ValueError(f"{name}: unexpected video stream: {stream}")
    if len(packets) != FRAMES or any(
        packet["pts"] * time_base != Fraction(i, 30) for i, packet in enumerate(packets)
    ) or keyframes != list(range(0, FRAMES, gop)):
        raise ValueError(f"{name}: CFR timing or GOP differs from recipe")
    return {"name": name, "file": file.name, "sha256": sha256(file), "stream": stream,
            "frames": FRAMES, "keyframes": keyframes}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new directory for generated media")
    args = parser.parse_args()
    args.output.mkdir(parents=True)
    fixtures = [generate(args.output, *case) for case in CASES]
    manifest = {
        "ffmpeg": run("ffmpeg", "-version").splitlines()[0],
        "ffprobe": run("ffprobe", "-version").splitlines()[0],
        "fixtures": fixtures,
    }
    (args.output / "fixtures.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
