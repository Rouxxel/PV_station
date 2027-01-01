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
use super::preview::{Preview, Tick};
use super::{
    probe_selected, run_media, wait_for_helper, Acceleration, Control, Error, Helper, Result,
    Staging, HELPER,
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
    generate_av(path, true, false, FPS, FRAMES, (WIDTH, HEIGHT))
}

fn generate_av(
    path: &Path,
    with_audio: bool,
    variable: bool,
    fps: u32,
    frames: u32,
    (width, height): (u32, u32),
) -> Result<()> {
    let runtime = Runtime::new()?;
    let video = media_type(&runtime, &MFMediaType_Video, &MFVideoFormat_NV12)?;
    let audio = media_type(&runtime, &MFMediaType_Audio, &MFAudioFormat_PCM)?;
    unsafe {
        video.SetUINT64(&MF_MT_FRAME_SIZE, pack(width, height))?;
        video.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1))?;
        video.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1))?;
        video.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        audio.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2)?;
        audio.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, RATE)?;
        audio.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
        audio.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 4)?;
        audio.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, RATE * 4)?;
        let (writer, video_index, audio_index) = writer(
            &runtime,
            path,
            &video,
            with_audio.then_some(&audio),
            BITRATE,
        )?;
        let luma_len = (width * height) as usize;
        let mut nv12 = vec![128; luma_len * 3 / 2];
        let mut pcm = Vec::with_capacity((RATE / fps * 4) as usize);
        let timestamp = |frame| {
            i64::from(frame) * TICKS / i64::from(fps)
                + if variable && frame % 2 == 1 {
                    100_000
                } else {
                    0
                }
        };
        for frame in 0..frames {
            let pts = timestamp(frame);
            let duration = timestamp(frame + 1) - pts;
            for (x, value) in nv12[..luma_len].iter_mut().enumerate() {
                *value = if (x % width as usize + frame as usize * 3) % (width as usize) < 60 {
                    200
                } else {
                    36
                };
            }
            writer.WriteSample(video_index, &sample(&runtime, &nv12, pts, duration)?)?;
            if let Some(audio_index) = audio_index {
                pcm.clear();
                for i in frame * (RATE / fps)..(frame + 1) * (RATE / fps) {
                    let amplitude = ((i as f64 * 440.0 * std::f64::consts::TAU / f64::from(RATE))
                        .sin()
                        * 10_000.0) as i16;
                    pcm.extend_from_slice(&amplitude.to_le_bytes());
                    pcm.extend_from_slice(&amplitude.to_le_bytes());
                }
                writer.WriteSample(audio_index, &sample(&runtime, &pcm, pts, duration)?)?;
            }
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

fn rotate_generated_video(bytes: &mut [u8]) -> Result<()> {
    // This generated file has just one track. Change its tkhd display matrix
    // after encoding, independently of what the Windows writer copies.
    let header = bytes
        .windows(4)
        .rposition(|kind| kind == b"tkhd")
        .ok_or(Error::Corrupt)?
        + 4;
    let offset = match bytes.get(header) {
        Some(0) => header + 40,
        Some(1) => header + 52,
        _ => return Err(Error::Corrupt),
    };
    let matrix = [0i32, 65_536, 0, -65_536, 0, 0, 0, 0, 1 << 30];
    let target = bytes.get_mut(offset..offset + 36).ok_or(Error::Corrupt)?;
    for (field, value) in target.as_chunks_mut::<4>().0.iter_mut().zip(matrix) {
        *field = value.to_be_bytes();
    }
    Ok(())
}

fn write_wav(path: &Path) -> Result<()> {
    const DATA_BYTES: u32 = RATE / 10 * 4;
    let mut file = fs::File::create(path)?;
    file.write_all(b"RIFF")?;
    file.write_all(&(36 + DATA_BYTES).to_le_bytes())?;
    file.write_all(b"WAVEfmt ")?;
    file.write_all(&16u32.to_le_bytes())?;
    file.write_all(&1u16.to_le_bytes())?; // PCM
    file.write_all(&2u16.to_le_bytes())?;
    file.write_all(&RATE.to_le_bytes())?;
    file.write_all(&(RATE * 4).to_le_bytes())?;
    file.write_all(&4u16.to_le_bytes())?;
    file.write_all(&16u16.to_le_bytes())?;
    file.write_all(b"data")?;
    file.write_all(&DATA_BYTES.to_le_bytes())?;
    file.write_all(&[0; DATA_BYTES as usize])?;
    Ok(())
}

fn verify_imports(exe: &Path, root: &Path) -> Result<()> {
    let source = root.join("video-only.mp4");
    generate_av(&source, false, true, FPS, FRAMES, (WIDTH, HEIGHT))?;
    let mut data = fs::read(&source)?;
    rotate_generated_video(&mut data)?;
    let directory = root.join("édition-転送".repeat(10)).join("long".repeat(40));
    fs::create_dir_all(&directory)?;
    let rotated = directory.join("画像.mp4");
    fs::write(&rotated, data)?;
    let picked = probe_selected(exe, &rotated, &Control::new())?;
    let report = picked.report.ok_or(Error::Native)?;
    let video = report.video.ok_or(Error::Native)?;
    if report.audio.is_some()
        || !matches!(video.rotation, 90 | 270)
        || !video.timing.variable_cadence
        || Path::new(&picked.path) != rotated.canonicalize()?
    {
        return Err(Error::Native);
    }

    note(root, "Seeking native rotated VFR and 60 fps source frames")?;
    verify_preview(exe, root, Path::new(&picked.path), &video)?;
    let wav = root.join("sound.wav");
    write_wav(&wav)?;
    let picked = probe_selected(exe, &wav, &Control::new())?;
    let report = picked.report.ok_or(Error::Native)?;
    let audio = report.audio.ok_or(Error::Native)?;
    if report.video.is_some() || audio.channels != 2 || audio.sample_rate != RATE {
        return Err(Error::Native);
    }

    let truncated = root.join("truncated.mp4");
    let mut data = fs::read(&source)?;
    data.truncate(data.len() / 2);
    fs::write(&truncated, data)?;
    if !matches!(
        probe_selected(exe, &truncated, &Control::new()),
        Err(Error::Corrupt)
    ) || !matches!(
        probe_selected(exe, &root.join("missing.mp4"), &Control::new()),
        Err(Error::Missing)
    ) {
        return Err(Error::Native);
    }
    let unsupported = root.join("unsupported.mov");
    fs::copy(&source, &unsupported)?;
    if !matches!(
        probe_selected(exe, &unsupported, &Control::new()),
        Err(Error::Unsupported)
    ) {
        return Err(Error::Native);
    }
    Ok(())
}

fn verify_1080p_preview(exe: &Path, root: &Path) -> Result<()> {
    let source = root.join("1080p-video-only.mp4");
    generate_av(&source, false, false, FPS, 12, (1920, 1080))?;
    let picked = probe_selected(exe, &source, &Control::new())?;
    let report = picked.report.ok_or(Error::Native)?;
    let video = report.video.ok_or(Error::Native)?;
    if report.audio.is_some() || (video.width, video.height) != (1920, 1080) {
        return Err(Error::Native);
    }
    let source = Path::new(&picked.path);
    let preview = Preview::default();
    preview.authorize(source)?;
    for offset in [0, frame_time(8) + frame_time(1) / 2] {
        let target = Tick {
            numerator: video.timing.first_100ns + offset,
            denominator: 1,
        };
        let frame = preview
            .prepare(String::new(), source.to_owned())?
            .run(exe, target)?;
        // 768x432 preview, carrying the original 1920x1080 display dimensions.
        if frame.get(16..24) != Some(&[0, 3, 176, 1, 128, 7, 56, 4]) {
            return Err(Error::Native);
        }
    }
    Ok(())
}

fn verify_preview(
    exe: &Path,
    root: &Path,
    rotated: &Path,
    video: &super::native::Video,
) -> Result<()> {
    let preview = Preview::default();
    let tick = |numerator, denominator| Tick {
        numerator,
        denominator,
    };
    let seek = |path: &Path, target| {
        preview
            .prepare(String::new(), path.to_owned())?
            .run(exe, target)
    };
    let first = tick(video.timing.first_100ns, 1);
    if seek(rotated, first) != Err(Error::Permission) {
        return Err(Error::Native);
    }
    preview.authorize(rotated)?;
    let mut vfr_pts = Vec::new();
    read_media(rotated, None, Decode::Software, |video, timestamp| {
        if video {
            vfr_pts.push(timestamp);
        }
    })?;
    let next = *vfr_pts.get(1).ok_or(Error::Native)?;
    let start = |frame: &[u8]| {
        frame
            .get(..8)
            .and_then(|value| value.try_into().ok())
            .map(i64::from_le_bytes)
    };

    let frame = seek(rotated, first)?;
    // The display matrix moves the left (bright) stripe to the top after a
    // clockwise quarter turn. Native NV12 retains the stored raster and its metadata.
    if start(&frame) != Some(video.timing.first_100ns)
        || frame.get(16..20) != Some(&[160, 0, 96, 0])
        || frame.get(24..26) != Some(&90u16.to_le_bytes())
        || frame.get(32 + 20).is_none_or(|&luma| luma < 160)
        || frame.get(32 + 120).is_none_or(|&luma| luma > 80)
        || start(&seek(rotated, tick(next, 1))?) != Some(next)
        || !seek(rotated, tick(video.timing.end_100ns, 1))?.is_empty()
    {
        return Err(Error::Native);
    }

    let sixty = root.join("60fps.mp4");
    generate_av(&sixty, false, false, 60, 180, (WIDTH, HEIGHT))?;
    let picked = probe_selected(exe, &sixty, &Control::new())?;
    let sixty = Path::new(&picked.path);
    preview.authorize(sixty)?;
    // The 51st step from zero at 30 fps uses source frame 102 at 60 fps.
    // This target also exercises MF seeking with preroll away from the start.
    let target = tick(17_000_000, 1);
    if start(&seek(sixty, target)?) != Some(17_000_000) {
        return Err(Error::Native);
    }
    Ok(())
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
    note(
        &root,
        "Probing generated rotated VFR video-only, PCM WAV and invalid sources",
    )?;
    verify_imports(&exe, &root)?;
    note(&root, "Importing and seeking a 1080p video-only source")?;
    verify_1080p_preview(&exe, &root)?;
    note(
        &root,
        "Exporting a quick cut in both presets and verifying trim, sync and cancellation",
    )?;
    let quick_source = root.join("quick-cut-source.mp4");
    generate_av(&quick_source, true, false, FPS, FRAMES * 3, (WIDTH, HEIGHT))?;
    super::export::smoke(&exe, &quick_source, &root)?;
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
