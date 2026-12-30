//! Generated NV12 and stereo PCM exercise the actual Windows codecs without a
//! downloaded tool or fixture. The packaged smoke also exercises process exit.

use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use windows::Win32::Media::MediaFoundation::*;

use super::mf::Runtime;
use super::native::{media_type, pack, read_media, writer, Decode, Report};
use super::{
    run_media, wait_for_helper, Acceleration, Control, Error, Helper, Result, Staging, HELPER,
};

const WIDTH: u32 = 160;
const HEIGHT: u32 = 96;
const FPS: u32 = 30;
const RATE: u32 = 48_000;
const FRAMES: u32 = FPS;
const BITRATE: u32 = 1_000_000;
const TICKS: i64 = 10_000_000;

fn sample(runtime: &Runtime, data: &[u8], pts: i64, duration: i64) -> Result<IMFSample> {
    // The allocated buffer can hold the entire fixture frame. Unlock before
    // handing it to the native writer, which may retain a reference.
    unsafe {
        let buffer = runtime.memory_buffer(data.len() as u32)?;
        let mut bytes = std::ptr::null_mut();
        buffer.Lock(&mut bytes, None, None)?;
        std::ptr::copy_nonoverlapping(data.as_ptr(), bytes, data.len());
        buffer.Unlock()?;
        buffer.SetCurrentLength(data.len() as u32)?;
        let sample = runtime.empty_sample()?;
        sample.AddBuffer(&buffer)?;
        sample.SetSampleTime(pts)?;
        sample.SetSampleDuration(duration)?;
        Ok(sample)
    }
}

fn frame_time(frame: u32) -> i64 {
    i64::from(frame) * TICKS / i64::from(FPS)
}

fn generate(path: &Path) -> Result<()> {
    let runtime = Runtime::new()?;
    let video = media_type(&runtime, &MFMediaType_Video, &MFVideoFormat_NV12)?;
    let audio = media_type(&runtime, &MFMediaType_Audio, &MFAudioFormat_PCM)?;
    unsafe {
        video.SetUINT64(&MF_MT_FRAME_SIZE, pack(WIDTH, HEIGHT))?;
        video.SetUINT64(&MF_MT_FRAME_RATE, pack(FPS, 1))?;
        video.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1))?;
        video.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        audio.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2)?;
        audio.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, RATE)?;
        audio.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
        audio.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 4)?;
        audio.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, RATE * 4)?;
        let (writer, video_index, audio_index) =
            writer(&runtime, path, &video, Some(&audio), BITRATE)?;
        let audio_index = audio_index.ok_or(Error::Native)?;
        let luma_len = (WIDTH * HEIGHT) as usize;
        let mut nv12 = vec![128; luma_len * 3 / 2];
        let mut pcm = Vec::with_capacity((RATE / FPS * 4) as usize);
        for frame in 0..FRAMES {
            let pts = frame_time(frame);
            let duration = frame_time(frame + 1) - pts;
            for (x, value) in nv12[..luma_len].iter_mut().enumerate() {
                *value = if (x % WIDTH as usize + frame as usize * 3) % (WIDTH as usize) < 60 {
                    200
                } else {
                    36
                };
            }
            pcm.clear();
            for i in frame * (RATE / FPS)..(frame + 1) * (RATE / FPS) {
                let amplitude = ((i as f64 * 440.0 * std::f64::consts::TAU / f64::from(RATE)).sin()
                    * 10_000.0) as i16;
                pcm.extend_from_slice(&amplitude.to_le_bytes());
                pcm.extend_from_slice(&amplitude.to_le_bytes());
            }
            writer.WriteSample(video_index, &sample(&runtime, &nv12, pts, duration)?)?;
            writer.WriteSample(audio_index, &sample(&runtime, &pcm, pts, duration)?)?;
        }
        writer.Finalize()?;
    }
    Ok(())
}

fn verify(path: &Path) -> Result<(Report, Vec<i64>)> {
    let mut pts = Vec::new();
    let report = read_media(path, None, Decode::Software, |video, timestamp| {
        if video {
            pts.push(timestamp);
        }
    })?;
    let video = report.video.as_ref().ok_or(Error::Unsupported)?;
    let audio = report.audio.as_ref().ok_or(Error::Unsupported)?;
    let first = *pts.first().ok_or(Error::Unsupported)?;
    if video.width != WIDTH
        || video.height != HEIGHT
        || video.frame_rate_numerator != FPS
        || video.frame_rate_denominator != 1
        || audio.channels != 2
        || audio.sample_rate != RATE
        || pts.len() != FRAMES as usize
        || pts
            .iter()
            .enumerate()
            .any(|(i, &timestamp)| (timestamp - first - frame_time(i as u32)).abs() > 10_000)
        || (audio.timing.end_100ns - audio.timing.first_100ns - TICKS).abs() > 500_000
    {
        return Err(Error::Native);
    }
    Ok((report, pts))
}

fn note(directory: &Path, step: &str) -> Result<()> {
    let mut log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(directory.join("smoke-progress.txt"))?;
    writeln!(log, "{step}")?;
    Ok(())
}

pub(super) fn smoke(root: &Path) -> Result<()> {
    // CI supplies an existing empty local directory. Refuse to reuse it.
    let root = root.canonicalize()?;
    super::local_volume(&root)?;
    if fs::read_dir(&root)?.next().is_some() {
        return Err(Error::Io);
    }
    let source = root.join("generated.mp4");
    let software = root.join("software.mp4");
    let fallback = root.join("fallback.mp4");
    let exe = std::env::current_exe()?;

    note(&root, "Generating H.264/AAC source")?;
    generate(&source)?;
    let (_, source_pts) = verify(&source)?;

    note(&root, "Running software export")?;
    let software_report = run_media(
        &exe,
        &source,
        Some((&software, BITRATE)),
        Acceleration::Software,
        &Control::new(),
    )?;
    let (software_output, software_pts) = verify(&software)?;

    note(
        &root,
        "Exercising automatic fallback after forced hardware failure",
    )?;
    let fallback_report = run_media(
        &exe,
        &source,
        Some((&fallback, BITRATE)),
        Acceleration::FixtureHardwareFailure,
        &Control::new(),
    )?;
    let (fallback_output, fallback_pts) = verify(&fallback)?;
    if software_report != fallback_report
        || software_output != fallback_output
        || software_pts != fallback_pts
        || software_pts
            .iter()
            .zip(&source_pts)
            .any(|(actual, expected)| {
                (actual - software_pts[0] - (expected - source_pts[0])).abs() > 10_000
            })
        || fs::read_dir(&root)?.count() != 4
    {
        return Err(Error::Native);
    }

    note(
        &root,
        "Cancelling active subprocess and checking that its file can be removed",
    )?;
    cancel_worker(&exe, &source, &software, &root)?;
    note(&root, "Passed packaged media smoke")?;
    Ok(())
}

fn cancel_worker(exe: &Path, source: &Path, destination: &Path, root: &Path) -> Result<()> {
    let original = fs::read(destination)?;
    {
        let staging = Staging::new(root)?;
        let heartbeat = staging.heartbeat();
        let mut worker = Helper::start(
            Command::new(exe)
                .args([HELPER, "hold-for-cancellation"])
                .arg(source)
                .arg(&staging.0)
                .arg(BITRATE.to_string()),
        )?;
        let control = Control::new();
        let stop = AtomicBool::new(false);
        let result = thread::scope(|scope| {
            scope.spawn(|| {
                let start = Instant::now();
                while !stop.load(Ordering::Acquire) && start.elapsed() < Duration::from_secs(10) {
                    if fs::read(&heartbeat).is_ok_and(|bytes| bytes == b"running") {
                        control.cancel();
                        return;
                    }
                    thread::sleep(super::CHECK_INTERVAL);
                }
            });
            let result = wait_for_helper(&mut worker, &heartbeat, &control);
            stop.store(true, Ordering::Release);
            result
        });
        let cancelled = Instant::now();
        if result != Err(Error::Cancelled) {
            return Err(Error::Native);
        }
        drop(worker);
        if cancelled.elapsed() >= Duration::from_secs(1) {
            return Err(Error::Native);
        }
        // Cleanup needs to succeed after the helper is reaped, before retry.
        fs::remove_file(staging.output())?;
    }
    if fs::read(destination)? != original || fs::read_dir(root)?.count() != 4 {
        return Err(Error::Native);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_media_round_trips_through_software_codecs() {
        let temp = Staging::new(&std::env::temp_dir()).unwrap();
        generate(&temp.output()).unwrap();
        verify(&temp.output()).unwrap();
    }

    #[test]
    fn cancelled_job_never_publishes_output() {
        let control = Control::new();
        assert!(control.cancel());
        assert_eq!(
            control.finish(|| panic!("published after cancellation")),
            Err(Error::Cancelled)
        );
        assert!(!control.cancel());
    }

    #[test]
    fn completed_output_cannot_be_cancelled() {
        let control = Control::new();
        assert!(control.finish(|| Ok(())).is_ok());
        assert!(!control.cancel());
    }
}
