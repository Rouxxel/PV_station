# Windows video media backend spike

PV Station uses Windows Media Foundation for local decode and H.264/AAC MP4 encoding. The implementation uses D3D11 for accelerated video decode when the source reader returns a DXGI surface. It retries the original source from the start with software decode after an accelerated failure. The H.264 and AAC encoders use the operating system's software transforms in both cases.

## Backend integration

M10-03 retested finalization on the same reference machine with synthesized three-second H.264/AAC inputs. With a new URL-only output file and no explicit `NotifyEndOfSegment`, the native sink finalized 1080p and 4K exports in 0.81 s and 2.12 s. Two additional 1080p runs varied those changes separately. Both the URL-only output with notification and the explicit byte stream without notification finalized successfully, so the original stall's cause is still undetermined.

Independent FFmpeg/FFprobe readback decoded all 90 frames from both software outputs. Both were 30 fps H.264 Constrained Baseline with 3.000 s of video and 3.029 s of stereo AAC-LC at 48 kHz. A D3D11 device manager produced an NV12 DXGI surface through the native source reader. That accelerated 1080p decode fed the same software writer, finalized in 0.88 s, and produced the same stream formats, counts and durations. FFmpeg/FFprobe were local oracles for these probes. The application and CI fixture use Windows components.

The native commands open the operating system file pickers. Media processing uses local file-backed byte streams and stages export beside the selected destination. The app publishes the new file after the helper exits successfully. Cancellation terminates and reaps the helper before removing staging, including if an OS codec is stuck. Missing Media Foundation components return an error from the helper because the app resolves those optional DLLs at task startup.

Windows pull request CI builds the NSIS installer and invokes its extracted app executable with outbound traffic blocked for the executable. The app generates its own H.264/AAC fixture, runs a software export, forces the hardware path to fail, and checks the retried software output against the software reference. It compares decoded video timestamps and dimensions and audio timing and format, then cancels a held native writer and checks that staging is removable and the prior destination remains intact.

Decode accepts H.264 MP4 and PCM16 WAV. The transcode entry point preserves supported source dimensions and timing and targets a caller-specified H.264 bitrate and 192 kb/s AAC. Hardware encoding, editing and frame composition, rotation on export, color conformance, and full Windows N installation testing remain outside this validation.

## Original spike

## Reproduce the local comparison

Use Windows x64, Python 3.12+, a Windows C++ toolchain with Media Foundation headers/import libraries, and the two exact FFmpeg binaries below on PATH. Run these commands from the repository root in PowerShell. The output directory must be new for each run. Probe outputs and generated media are local scratch files.

```powershell
$videoSpike = Join-Path (Get-Location).Path 'node_modules/.video-spike'
New-Item -ItemType Directory $videoSpike -Force | Out-Null
g++ -std=c++17 -O2 -Wall -Wextra -municode -static scripts/video-spike/media_foundation.cpp -o "$videoSpike/media-foundation.exe" -lmfplat -lmfreadwrite -lmfuuid -lole32
python scripts/video-spike/probe.py "$videoSpike/results" --native "$videoSpike/media-foundation.exe"
```

The script saves versions, full build configurations, SHA-256 hashes and labeled pass/fail results in the new directory's `results.json`. Separate rows identify forced hardware and software paths. A failed candidate row stays in the report while the remaining probes run. Setup and fixture-generation failures stop the run. The native probe can also run independently against the generated sources. For transcode use a new, empty staging file. The Python runner bounds the native writer at 30 seconds and deletes failed staging output. Use the runner for unattended runs.

```powershell
& "$videoSpike/media-foundation.exe" av "$videoSpike/results/1080p30.mp4"
& "$videoSpike/media-foundation.exe" wav "$videoSpike/results/pcm.wav"
New-Item -ItemType File "$videoSpike/results/wmf-manual.mp4" | Out-Null
& "$videoSpike/media-foundation.exe" av "$videoSpike/results/1080p30.mp4" "$videoSpike/results/wmf-manual.mp4" 8000000
```

The fixtures are three seconds of FFmpeg `testsrc2`, tagged BT.709, with a synthesized 997 Hz sine. Both progressive H.264/AAC-LC MP4s have 90 video frames, 30 fps, a 30-frame GOP, 8-bit 4:2:0 video and stereo 48 kHz audio. The WAV uses stereo 48 kHz little-endian PCM16. The VFR MP4 keeps frames 0 and 1 out of every 5, producing 36 frames with alternating 33.33 ms and 133.33 ms spacing. The rotation fixture remuxes the landscape MP4 with a +90° display matrix. Commands and asserted outputs are in [probe.py](../../scripts/video-spike/probe.py).

## Measured Windows results

Reference machine on 2026-12-30: Windows x64 Home (Core), OS build 26300.10253, Intel Core i7-1255U (12 logical processors), Python 3.12.5 and x64 MinGW GCC 16.2.0. The forced D3D11VA command completed at both sizes. A verbose 1080p run reported `pix_fmt: d3d11`. The adapter model, driver and hardware utilization were unavailable to the probe, so the result applies to the observed API path on this host. Times are single process-wall runs of three-second local fixtures, rounded below.

| Path | 1080p30 | 4K30 |
| --- | --- | --- |
| FFmpeg forced D3D11VA full decode | Pass, 1.05 s | Pass, 1.97 s |
| FFmpeg software full decode | Pass, 0.18 s | Pass, 0.57 s |
| Native WMF software full decode | Pass, 0.48 s | Pass, 0.97 s |
| FFmpeg software seek plus process startup and one frame hash, p50 / p95 | 200 / 217 ms | 415 / 460 ms |
| FFmpeg software `libx264` + AAC export | Pass, 0.89 s | Pass, 3.15 s |
| FFmpeg software `h264_mf` + AAC export | Pass, 0.82 s | Pass, 2.03 s |
| FFmpeg forced hardware `h264_mf` + AAC export | Fail, format negotiation (1/0) | Fail, format negotiation (1/0) |
| Native WMF software MP4 export | Fail, 30 s timeout during finalization | Fail, 30 s timeout during finalization |

All four successful FFmpeg exports produced 90 decoded frames, 3.000 s of video and 3.008 s of AAC-LC audio at stereo 48 kHz. Both native CFR reads matched the 90 source video PTS values within 1 ms and returned PCM samples. The native writer opened an empty staging file, accepted H.264 and AAC configuration and consumed samples. No usable MP4 was finalized within the timeout. The runner terminates and reaps a timed-out process and removes its staging file. The reason the OS writer stalls remains unresolved. The passes for FFmpeg software MFT export establish that the OS H.264 software encoder can produce output when FFmpeg handles the container and audio.

Both readers decoded PCM16 WAV. FFmpeg verified all 36 VFR timestamps within 1 ms of their generated schedule. Native WMF matched all 36 FFmpeg source timestamps within 1 ms. FFmpeg applied the +90° matrix to produce a 1080×1920 frame. On that same source WMF exposed `MF_MT_VIDEO_ROTATION=270` and retained all 90 timestamps. The native rotation transform still needs a pixel-level direction and fit test. [Microsoft rotation attribute](https://learn.microsoft.com/en-us/windows/win32/medfound/mf-mt-video-rotation).

The FFmpeg cancellation case terminated an in-flight real-time encode, reaped it and removed its staging output in 17 ms. The run separately requested hardware-only and software modes. No automatic application fallback, UI cancellation, or in-app memory/playback benchmark was exercised.

## Backend paths and redistribution

- **Windows Media Foundation.** The native probe uses the Windows MP4/WAV source, Source Reader with NV12 and PCM output, and Sink Writer with H.264/AAC MP4. Hardware MFTs and DXVA are disabled and there is no D3D device manager in this probe. A native hardware candidate would supply a D3D11 device manager, select and log the concrete MFT/device, and prove the forced software path still works in the app. Microsoft supports H.264 Baseline, Main and High encoding with NV12 input among the accepted formats. Capabilities still depend on the Windows edition, OS codec and driver. Check Windows N with and without Media Feature Pack as distinct acceptance cases. [Source Reader](https://learn.microsoft.com/en-us/windows/win32/medfound/processing-media-data-with-the-source-reader), [hardware MFT opt-in](https://learn.microsoft.com/en-us/windows/win32/medfound/mf-readwrite-enable-hardware-transforms), [hardware-only transform selection](https://learn.microsoft.com/en-us/windows/win32/medfound/mf-readwrite-use-only-hardware-transforms), [H.264 encoder](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-encoder), [MPEG-4 file source](https://learn.microsoft.com/en-us/windows/win32/medfound/mpeg-4-file-source), [Windows N Media Feature Pack](https://support.microsoft.com/en-us/windows/media-feature-pack-for-windows-n-8622b390-4ce6-43c9-9b42-549e5328e407).
- **FFmpeg.** The measured exact build is Gyan `8.1.1-full_build-www.gyan.dev`, GCC 15.2.0 (MSYS2 Rev13). FFmpeg SHA-256 `09948d4cdd0650da6ff5a87577469f2a218dc2615ae379f8f734d24c49de0f73`. FFprobe SHA-256 `a6618e99bb58869ded3c6f37b53aa1a8d701c3591dbb7b5b317d47369c112be2`. Relevant enabled flags are `--enable-gpl`, `--enable-version3`, `--enable-static`, `--enable-libx264`, `--enable-mediafoundation`, `--enable-d3d11va`, `--enable-nvenc`, `--enable-amf` and `--enable-libvpl`. Neither executable reported `--enable-nonfree`. Upstream's build rules place this GPL-enabled version-3 build under GPLv3 terms. Treat these binaries as lab tools pending exact-build review. FFmpeg's `h264_mf` reaches a Windows video MFT, while FFmpeg still demuxes, decodes, encodes AAC and muxes for those rows. D3D11VA is a decode route. Intel QSV, NVIDIA NVENC/NVDEC, AMD AMF and DXVA2 were considered from build capabilities. They were not exercised. [FFmpeg 8.1 license rules](https://ffmpeg.org/doxygen/8.1/md_LICENSE.html), [FFmpeg legal and compliance guidance](https://ffmpeg.org/legal.html), [FFmpeg CLI and codecs](https://ffmpeg.org/ffmpeg-all.html), [FFmpeg 8.1.1 Media Foundation encoder](https://github.com/FFmpeg/FFmpeg/blob/n8.1.1/libavcodec/mfenc.c).
- **Release eligibility is unresolved.** Before packaging any FFmpeg candidate, record the exact source revision, configuration, linked libraries, architecture, binary hash, notices, corresponding source and build scripts. Review how the integration and distribution meet those terms. An LGPL build candidate would exclude GPL and nonfree components, including GPL `libx264`, so it needs a separately verified H.264 encoder such as an available OS transform. No such FFmpeg build was measured. For either backend, review relevant territories, distributions and H.264/AAC encoder and decoder usage with qualified counsel. Verify which rights are covered by invoking Windows codecs and which apply to distributing an executable with codec functionality. Source-code licensing and patent licensing require separate decisions. [Via LA AVC/H.264 program](https://www.via-la.com/licensing-programs/avc-h-264/), [Via LA AAC program](https://www.via-la.com/licensing-programs/aac/).

## Proposed codec tolerances and export presets

| Area | Proposed first release boundary |
| --- | --- |
| Video | Local MP4 with a single progressive 8-bit 4:2:0 SDR H.264 Baseline, Main, or High video stream, up to 3840×2160 or equivalent portrait/square sizes. V1 conforms CFR and VFR input, including 60 fps, to the 30 fps timeline without an import transcode. The spike measured 30 fps and one VFR fixture. Test 24, 25 and 60 fps sources during integration. Reject unsupported interlaced, 10-bit, HDR, encrypted, and out-of-cap inputs with a clear error. |
| Audio | Accept AAC-LC audio in MP4 and PCM16 WAV as separate local audio. Use a 48 kHz stereo mix, resample 44.1 kHz, spread mono equally to both channels and downmix 5.1 with the product channel map and headroom. Stereo 48 kHz was tested. Mono, 5.1, 44.1 kHz, video-only sources and native export A/V sync require additional fixtures. |
| Timing | Preserve source PTS and ordering for VFR and use timestamps for seek and frame step. Normalize time bases exactly before calculating timeline positions. Require fixture frame PTS within 1 ms, CFR export duration within one frame, and audio duration within 50 ms after accounting for AAC priming/padding. Check A/V sync independently with simultaneous flashes and clicks at start, middle and end, with an absolute error ≤ one output frame. |
| Orientation and color | Interpret supported quarter-turn display transforms and apply once. Assert pixels with an asymmetric fixture across preview and export. Convert to SDR BT.709 for deliverables. Add limited/full-range ramps and color patches before claiming color correctness. |

| Canvas at 30 fps | Standard video | High video | Standard / High audio |
| --- | ---: | ---: | ---: |
| 1920×1080 (16:9) | 8 Mb/s | 12 Mb/s | 192 / 256 kb/s |
| 1080×1920 (9:16) | 8 Mb/s | 12 Mb/s | 192 / 256 kb/s |
| 1080×1080 (1:1) | 4.5 Mb/s | 7 Mb/s | 192 / 256 kb/s |
| 3840×2160 (16:9) | 32 Mb/s | 48 Mb/s | 192 / 256 kb/s |
| 2160×3840 (9:16) | 32 Mb/s | 48 Mb/s | 192 / 256 kb/s |
| 2160×2160 (1:1) | 18 Mb/s | 27 Mb/s | 192 / 256 kb/s |

These are encoder targets for H.264 MP4, scaled by pixel count and rounded to practical values, with a proposed keyframe interval of one second. Only the landscape Standard targets were exercised. Confirm the OS AAC encoder accepts the proposed 256 kb/s High target before using it. Measure average and peak bitrate on long clips of varied motion before tuning. A three-second clip establishes stream interoperability and timing only. The WMF probe uses the operating system AAC encoder with a requested 24,000 bytes/s. FFmpeg uses its native AAC encoder at 192 kb/s.

## Proposed app performance budgets

Use the reference machine above or record equivalent CPU, GPU and driver. Test the five-minute editing fixtures, 60-second CFR clips and 60-second VFR phone material on a clean app session at each resolution. Run each test twice for a warm decoder and separately record cold open. Count visible frames via the presentation clock and measure UI input during playback, scrubbing and export. Enable and disable acceleration separately. Command-line wall times from the command-line probe include process startup and cannot establish these app budgets.

| Measurement | 1080p30 target | 4K30 target | Method |
| --- | ---: | ---: | --- |
| Warm random seek p95 | ≤ 150 ms | ≤ 250 ms | 30 randomized seeks, input to first correct displayed frame including GPU upload. |
| Preview drops | ≤ 1% | ≤ 2% | Missed presentation deadlines over 60 seconds after warmup. Include a continuous playback case and a separate scrub stress case. |
| Peak memory above idle | ≤ 256 MiB | ≤ 512 MiB | Peak app + WebView2 + backend private working set. Record GPU allocation separately. |
| UI responsiveness | p95 ≤ 33 ms | p95 ≤ 50 ms | Input to next relevant paint during play and seek. Zero media-induced main-thread tasks over 50 ms. |
| Cancel acknowledgement | ≤ 100 ms | ≤ 100 ms | First visible UI acknowledgement. Reap job and clean staging within 1 s and preserve existing destinations. |

## Packaged app evidence

The exact baseline commit was `a5004fbe4eb8a68c40f6b206c9f983397b418c48`. The public CI job produced an x64 NSIS artifact. Its archived payload was listed and `pv-station.exe` extracted and launched without running the installer. The extracted process remained alive for eight seconds with the 'PV Station' window title. NSIS SHA-256 `3de56da6249429afead527a8fba9b2466559f3e03fb1ae1fa110c0259cc6d3b6`. Extracted executable SHA-256 `76f9589633fb55dc70f50e1db694854ed65d8ae1a54e31e669127f03f9f6950b`. This demonstrates a baseline executable starts on this machine. It exposes no media commands, so the media comparison runs as separate local processes. The smoke test did not enforce network disconnection or exercise installer setup. [Exact Windows CI run](https://github.com/Rouxxel/PV_station/actions/runs/52728358525).

```powershell
$baseline = Join-Path (Get-Location).Path 'node_modules/.video-spike-baseline'
gh run download 52728358525 --repo Rouxxel/PV_station --name pv-station-0.1.0-windows-x64-nsis --dir $baseline
$installer = Get-ChildItem -LiteralPath $baseline -Filter '*.exe' | Select-Object -First 1
Get-FileHash -LiteralPath $installer.FullName
7z l $installer.FullName
7z e $installer.FullName "-o$baseline\extracted" 'pv-station.exe'
Get-FileHash -LiteralPath "$baseline/extracted/pv-station.exe"
npm.cmd run tauri build
```

The local Tauri build completed the frontend build and failed in native Rust build scripts with Windows `os error 2` creating or opening generated files in Cargo output directories (`serde_core`, `serde` and `proc-macro2`). The local MSVC build-tools prerequisite is also missing. CI on the exact baseline completed the installer. The pull request workflow covers Windows frontend and Rust checks. The installer workflow runs on main.

## Follow-up verification

- **M10-02** defines exact timestamp conversion, tolerance, and frame selection for VFR.
- **M10-03** verifies the selected backend from the packaged app, including capability reporting, forced software and the failure path when Windows media components are absent. Resolve release eligibility before including a third-party binary.
- **M10-06 and M10-07** verify real import/relink, audio-only and video-only sources, orientation, and SDR color and range using independent fixture oracles.
- **M10-08** measures the app seek, frame-drop, memory and UI targets on the reference device. Record acceleration, graphics driver and hot/cold results.
- **M10-10 and M14-01** verify cooperative cancellation and failure-safe writes, preservation of existing destinations and cleanup across export error and retry, including corrupt and truncated inputs.
- **M14-02** verifies a clean Windows installation and launches the packaged app with the network disabled, the candidate bundled or operating-system prerequisites logged, and the 1080p and 4K workflows checked through the actual UI.
