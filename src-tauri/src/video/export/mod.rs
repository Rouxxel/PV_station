//! The staged quick-cut task writes only inside its job directory. The parent
//! process publishes the closed MP4 after the codec helper succeeds.

mod audio;
mod picture;
mod render;

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use super::preview::Preview;
use super::{
    destination_path, extension_is, local_volume, source_path, wait_for_helper_observing, Control,
    Error, Helper, Result, Staging,
};

pub(super) const TASK: &str = "--video-quick-export-task";
const TICKS: i64 = 10_000_000;
const FPS: u32 = 30;
const AUDIO_RATE: u32 = 48_000;
const AUDIO_SAMPLES: usize = (AUDIO_RATE / FPS) as usize;

fn frame_time(frame: u32) -> i64 {
    i64::from(frame) * TICKS / i64::from(FPS)
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Quality {
    Standard,
    High,
}

impl Quality {
    fn video_rate(self, width: u32, height: u32) -> u32 {
        let square = width == height;
        let (base, reference_area) = match (square, self) {
            (true, Self::Standard) => (18, 1080 * 1080),
            (true, Self::High) => (27, 1080 * 1080),
            (false, Self::Standard) => (32, 1920 * 1080),
            (false, Self::High) => (48, 1920 * 1080),
        };
        let half_megabits =
            (u64::from(width) * u64::from(height) * base + reference_area) / (reference_area * 2);
        (half_megabits.max(2) * 500_000) as u32
    }

    fn audio_rate(self) -> u32 {
        match self {
            Self::Standard => 24_000,
            Self::High => 32_000,
        }
    }
}

#[derive(Clone, Copy)]
struct SourceTime {
    numerator: i128,
    denominator: i128,
}

impl SourceTime {
    fn seek_position(self, previous: Option<Self>) -> Option<i64> {
        let whole_ticks = |time: Self| time.numerator.div_euclid(time.denominator) as i64;
        let target = whole_ticks(self);
        let preroll = target.saturating_sub(TICKS).max(0);
        let discontinuity = previous.map_or(preroll > 0, |last| {
            self.precedes(last) || target.saturating_sub(whole_ticks(last)) > 2 * TICKS
        });
        discontinuity.then_some(preroll)
    }

    fn before(self, pts: i64) -> bool {
        self.numerator < i128::from(pts) * self.denominator
    }

    fn before_picture(self, pts: i64) -> bool {
        // The source decoder timestamps are quantized to 100 ns. A frame
        // boundary can round up by one tick relative to the rational timeline.
        self.numerator + self.denominator < i128::from(pts) * self.denominator
    }

    fn precedes(self, other: Self) -> bool {
        let whole = self.numerator.div_euclid(self.denominator);
        let other_whole = other.numerator.div_euclid(other.denominator);
        match whole.cmp(&other_whole) {
            std::cmp::Ordering::Equal => {
                self.numerator.rem_euclid(self.denominator) * other.denominator
                    < other.numerator.rem_euclid(other.denominator) * self.denominator
            }
            std::cmp::Ordering::Less => true,
            std::cmp::Ordering::Greater => false,
        }
    }
}

#[derive(Deserialize, Serialize)]
struct Rational {
    numerator: i64,
    denominator: i64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Span {
    start_frame: u32,
    end_frame: u32,
    source_tick: Rational,
}

impl Span {
    fn at(&self, frame: u32) -> SourceTime {
        let denominator = i128::from(self.source_tick.denominator);
        SourceTime {
            numerator: i128::from(self.source_tick.numerator) * i128::from(FPS)
                + i128::from(frame - self.start_frame) * i128::from(TICKS) * denominator,
            denominator: denominator * i128::from(FPS),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Plan {
    source_path: PathBuf,
    width: u32,
    height: u32,
    frame_count: u32,
    spans: Vec<Span>,
}

impl Plan {
    fn validate(&self) -> Result<()> {
        const SAFE_INTEGER: u64 = (1 << 53) - 1;
        if self.width < 2
            || self.height < 2
            || !self.width.is_multiple_of(2)
            || !self.height.is_multiple_of(2)
            || self.width.max(self.height) > 3840
            || self.width.min(self.height) > 2160
            || self.spans.last().map(|span| span.end_frame) != Some(self.frame_count)
            || !extension_is(&self.source_path, "mp4")
        {
            return Err(Error::Unsupported);
        }
        let mut previous = 0;
        for span in &self.spans {
            if span.start_frame < previous
                || span.end_frame <= span.start_frame
                || span.source_tick.denominator <= 0
                || span.source_tick.denominator as u64 > SAFE_INTEGER
                || span.source_tick.numerator.unsigned_abs() > SAFE_INTEGER
            {
                return Err(Error::Unsupported);
            }
            previous = span.end_frame;
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
struct Task {
    plan: Plan,
    quality: Quality,
}

pub(super) fn task(arguments: &[OsString]) -> Result<()> {
    let [directory] = arguments else {
        return Err(Error::Unsupported);
    };
    let directory = Path::new(directory).canonicalize()?;
    local_volume(&directory)?;
    if !directory
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with(".pv-media-"))
    {
        return Err(Error::Permission);
    }
    let output = directory.join("export.mp4");
    if output.exists() {
        return Err(Error::Permission);
    }
    let mut requested: Task = serde_json::from_slice(&fs::read(directory.join("report.json"))?)
        .map_err(|_| Error::Unsupported)?;
    requested.plan.validate()?;
    requested.plan.source_path = source_path(&requested.plan.source_path)?;
    let heartbeat = directory.join("activity");
    let mut last_update = Instant::now();
    render::encode(&requested.plan, requested.quality, &output, |completed| {
        if completed == 0
            || completed == requested.plan.frame_count
            || last_update.elapsed() >= Duration::from_millis(200)
        {
            fs::write(&heartbeat, completed.to_string())?;
            last_update = Instant::now();
        }
        Ok(())
    })
}

fn export(
    exe: &Path,
    task: Task,
    destination: &Path,
    control: &Control,
    mut progress: impl FnMut(u32),
) -> Result<()> {
    control.check()?;
    task.plan.validate()?;
    let destination = destination_path(destination)?;
    if destination == task.plan.source_path
        || destination
            .canonicalize()
            .is_ok_and(|path| path == task.plan.source_path)
    {
        return Err(Error::Permission);
    }
    let parent = destination.parent().ok_or(Error::Unsupported)?;
    let staging = Staging::new(parent)?;
    let json = serde_json::to_vec(&task).map_err(|_| Error::Native)?;
    fs::write(staging.report(), json)?;
    fs::write(staging.heartbeat(), "0")?;
    let mut helper = Helper::start(Command::new(exe).arg(TASK).arg(&staging.0))?;
    progress(0);
    let mut previous = 0;
    let status =
        wait_for_helper_observing(&mut helper, &staging.heartbeat(), control, |heartbeat| {
            let current = fs::read_to_string(heartbeat)
                .ok()
                .and_then(|text| text.parse::<u32>().ok())
                .unwrap_or(previous);
            if current > previous && current <= task.plan.frame_count {
                previous = current;
                progress(current);
            }
        })?;
    match status {
        Some(0) => {}
        Some(64) => return Err(Error::Unsupported),
        Some(65) => return Err(Error::Io),
        Some(67) => return Err(Error::Corrupt),
        _ => return Err(Error::Native),
    }
    control.finish(|| fs::rename(staging.output(), destination).map_err(Into::into))?;
    progress(task.plan.frame_count);
    Ok(())
}

#[derive(Default)]
struct Queue {
    active: Option<(String, Arc<Control>)>,
    cancelled_before_start: Option<String>,
}

#[derive(Clone, Default)]
pub(crate) struct ExportJobs(Arc<Mutex<Queue>>);

struct ActiveExport {
    jobs: ExportJobs,
    control: Arc<Control>,
}

impl ExportJobs {
    fn start(&self, request_id: String) -> Result<ActiveExport> {
        if request_id.is_empty() || request_id.len() > 64 {
            return Err(Error::Unsupported);
        }
        let mut queue = self.0.lock().map_err(|_| Error::Native)?;
        if queue.cancelled_before_start.take().as_ref() == Some(&request_id) {
            return Err(Error::Cancelled);
        }
        if queue.active.is_some() {
            return Err(Error::Busy);
        }
        let control = Arc::new(Control::new());
        queue.active = Some((request_id, Arc::clone(&control)));
        Ok(ActiveExport {
            jobs: self.clone(),
            control,
        })
    }
}

impl Drop for ActiveExport {
    fn drop(&mut self) {
        if let Ok(mut queue) = self.jobs.0.lock() {
            queue.active = None;
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Progress {
    completed_frames: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    plan: Plan,
    quality: Quality,
    file_name: String,
    request_id: String,
}

#[tauri::command]
pub(crate) async fn quick_export(
    app: AppHandle,
    jobs: State<'_, ExportJobs>,
    preview: State<'_, Preview>,
    request: Request,
    progress: Channel<Progress>,
) -> std::result::Result<(), &'static str> {
    let Request {
        plan,
        quality,
        file_name,
        request_id,
    } = request;
    let job = jobs.start(request_id).map_err(Error::label)?;
    let preview = preview.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        plan.validate()?;
        // Only media already picked and probed in this app session may be read.
        let _input = preview.open_authorized_source(&plan.source_path)?;
        let suggestion = file_name.replace(
            |c: char| {
                c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            },
            "_",
        );
        let destination = app
            .dialog()
            .file()
            .set_file_name(suggestion)
            .add_filter("MP4 video", &["mp4"])
            .blocking_save_file()
            .ok_or(Error::Cancelled)?
            .into_path()
            .map_err(|_| Error::Unsupported)?;
        export(
            &std::env::current_exe()?,
            Task { plan, quality },
            &destination,
            &job.control,
            |completed_frames| {
                let _ = progress.send(Progress { completed_frames });
            },
        )
    })
    .await
    .map_err(|_| Error::Native.label())?
    .map_err(Error::label)
}

#[tauri::command]
pub(crate) fn quick_export_cancel(jobs: State<'_, ExportJobs>, request_id: String) {
    if request_id.is_empty() || request_id.len() > 64 {
        return;
    }
    if let Ok(mut queue) = jobs.0.lock() {
        match &queue.active {
            Some((id, control)) if *id == request_id => {
                control.cancel();
            }
            Some(_) => {}
            None => queue.cancelled_before_start = Some(request_id),
        }
    }
}

pub(super) fn smoke(exe: &Path, source: &Path, root: &Path) -> Result<()> {
    use super::native::{read_media, Decode};

    let destination = root.join("quick-cut.mp4");
    let source = source.canonicalize()?;
    let plan = |source_path: PathBuf| Plan {
        source_path,
        width: 192,
        height: 108,
        frame_count: 24,
        spans: vec![
            Span {
                start_frame: 3,
                end_frame: 12,
                source_tick: Rational {
                    numerator: frame_time(40),
                    denominator: 1,
                },
            },
            Span {
                start_frame: 15,
                end_frame: 24,
                source_tick: Rational {
                    numerator: frame_time(74),
                    denominator: 1,
                },
            },
        ],
    };

    for quality in [Quality::Standard, Quality::High] {
        let mut completed = 0;
        export(
            exe,
            Task {
                plan: plan(source.clone()),
                quality,
            },
            &destination,
            &Control::new(),
            |progress| {
                completed = progress;
            },
        )?;
        let mut frames = Vec::new();
        let report = read_media(&destination, None, Decode::Software, |video, pts| {
            if video {
                frames.push(pts);
            }
        })?;
        let video = report.video.ok_or(Error::Native)?;
        let audio = report.audio.ok_or(Error::Native)?;
        render::verify_smoke_signal(&destination)?;
        if completed != 24
            || (video.width, video.height) != (192, 108)
            || (video.frame_rate_numerator, video.frame_rate_denominator) != (30, 1)
            || (audio.channels, audio.sample_rate) != (2, 48_000)
            || frames.len() != 24
            || frames
                .iter()
                .enumerate()
                .any(|(frame, pts)| (pts - frame_time(frame as u32)).abs() > 10_000)
            || (video.timing.end_100ns - frame_time(24)).abs() > frame_time(1)
            || (audio.timing.first_100ns - video.timing.first_100ns).abs() > frame_time(1)
            || (audio.timing.end_100ns - frame_time(24)).abs() > 500_000
        {
            return Err(Error::Native);
        }
    }

    let original = fs::read(&destination)?;
    let control = Control::new();
    let cancelled = export(
        exe,
        Task {
            plan: plan(source),
            quality: Quality::Standard,
        },
        &destination,
        &control,
        |_| {
            control.cancel();
        },
    );
    let invalid = root.join("broken-quick-cut-input.mp4");
    fs::write(&invalid, b"broken")?;
    let corrupt = export(
        exe,
        Task {
            plan: plan(invalid),
            quality: Quality::Standard,
        },
        &destination,
        &Control::new(),
        |_| {},
    );
    if cancelled != Err(Error::Cancelled)
        || !matches!(corrupt, Err(Error::Corrupt | Error::Io))
        || fs::read(&destination)? != original
        || fs::read_dir(root)?.any(|entry| {
            entry.is_ok_and(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".pv-media-")
            })
        })
    {
        return Err(Error::Native);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bitrate_and_frame_times_match_export_presets() {
        for (width, height, standard, high) in [
            (1920, 1080, 8, 12),
            (1080, 1920, 8, 12),
            (3840, 2160, 32, 48),
            (2160, 3840, 32, 48),
            (2160, 2160, 18, 27),
        ] {
            assert_eq!(
                Quality::Standard.video_rate(width, height),
                standard * 1_000_000
            );
            assert_eq!(Quality::High.video_rate(width, height), high * 1_000_000);
        }
        assert_eq!(Quality::Standard.video_rate(1080, 1080), 4_500_000);
        assert_eq!(Quality::High.video_rate(1080, 1080), 7_000_000);
        assert_eq!(frame_time(1), 333333);
        assert_eq!(frame_time(2) - frame_time(1), 333333);
        assert_eq!(frame_time(3) - frame_time(2), 333334);
    }
}
