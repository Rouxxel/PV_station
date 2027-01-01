
"""Time packaged Media Foundation source requests without starting the GUI or installer."""

import argparse
import json
import math
import os
import struct
import subprocess
import tempfile
import time
from pathlib import Path

from fixtures import CASES, sha256


def probe(exe, source, frame, width, height):
    with tempfile.TemporaryDirectory(prefix="preview-", dir=source.parent) as directory:
        # The packaged helper checks the path against Windows' canonical extended path.
        canonical_source = "\\\\?\\" + str(source.resolve(strict=True))
        start = time.perf_counter_ns()
        subprocess.run([
            str(exe), "--video-preview-task", canonical_source, directory,
            str(frame * 10_000_000), "30",
        ], check=True, timeout=30, creationflags=subprocess.CREATE_NO_WINDOW)
        elapsed_ms = (time.perf_counter_ns() - start) / 1_000_000
        payload = (Path(directory) / "frame.nv12").read_bytes()
        if len(payload) < 32:
            raise ValueError(f"Frame {frame} returned an empty or incomplete payload")
        pts, end, raster_w, raster_h, source_w, source_h, rotation = struct.unpack_from("<qqHHHHH", payload)
        if (source_w, source_h, rotation) != (width, height, 0) or \
                abs(pts * 30 - frame * 10_000_000) > 30 or \
                not pts * 30 <= frame * 10_000_000 < end * 30 or \
                len(payload) != 32 + raster_w * raster_h * 3 // 2:
            raise ValueError(f"Frame {frame} does not match the requested CFR interval or raster")
        return {"frame": frame, "tick100ns": pts, "helperWallMs": elapsed_ms,
                "raster": [raster_w, raster_h]}


def checked_probe(exe, source, frame, width, height):
    try:
        return probe(exe, source, frame, width, height)
    except subprocess.CalledProcessError as error:
        return {"frame": frame, "error": f"Native helper exit {error.returncode}"}
    except subprocess.TimeoutExpired:
        return {"frame": frame, "error": "Native helper timed out"}
    except ValueError as error:
        return {"frame": frame, "error": str(error)}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("fixtures", type=Path)
    parser.add_argument("--samples", type=int, default=30, choices=range(1, 31), metavar="1..30")
    args = parser.parse_args()
    if os.name != "nt":
        parser.error("Windows Media Foundation requires Windows")
    exe = args.exe.resolve(strict=True)
    root = args.fixtures.resolve(strict=True)
    manifest = json.loads((root / "fixtures.json").read_text(encoding="utf-8"))
    rows = []
    for (name, width, height, gop), fixture in zip(CASES, manifest["fixtures"], strict=True):
        source = root / (name + ".mp4")
        if fixture["name"] != name or sha256(source) != fixture["sha256"]:
            raise ValueError(f"{name}: fixture hash differs from manifest")
        cold = checked_probe(exe, source, 0, width, height)
        seed = 198
        seen = set()
        samples = []
        while len(samples) < args.samples:
            seed = (1664525 * seed + 1013904223) & 0xFFFFFFFF
            frame = (240 * (seed % 7) + 180 + ((seed >> 8) % 59)
                     if gop == 240 else 1 + seed % 1798)
            if frame not in seen:
                samples.append(checked_probe(exe, source, frame, width, height))
                seen.add(frame)
        wall = sorted(row["helperWallMs"] for row in samples if "helperWallMs" in row)
        rows.append({"fixture": fixture, "firstHelperRequest": cold, "samples": samples,
                     "p95HelperWallMs": wall[math.ceil(len(wall) * 0.95) - 1] if len(wall) == len(samples) else None})
    print(json.dumps({"exeSha256": sha256(exe), "mode": "packaged software source helper",
                      "acceptance": "UNVERIFIED", "rows": rows}, indent=2))


if __name__ == "__main__":
    main()
