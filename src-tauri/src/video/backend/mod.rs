//! Windows media tasks run in a fresh copy of the application process so a
//! blocked native codec cannot keep a cancelled job or staging file alive.

#[path = "../export/mod.rs"]
pub(crate) mod export;
mod fixture;
mod mf;
mod native;
#[path = "../preview/mod.rs"]
pub(crate) mod preview;

use std::collections::hash_map::RandomState;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::hash::BuildHasher;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf, Prefix};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use windows::core::PCWSTR;
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Storage::FileSystem::GetDriveTypeW;
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::Threading::CREATE_NO_WINDOW;

use native::{read_media, Decode, Report};

const HELPER: &str = "--video-backend-task";
const SMOKE: &str = "--video-backend-smoke";
const STALLED: Duration = Duration::from_secs(30);
const CHECK_INTERVAL: Duration = Duration::from_millis(20);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Error {
    Cancelled,
    Busy,
    Unsupported,
    Corrupt,
    Missing,
    Permission,
    Io,
    Native,
    Stalled,
}

impl Error {
    fn label(self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::Busy => "busy",
            Self::Unsupported => "unsupported-media",
            Self::Corrupt => "corrupt-media",
            Self::Missing => "not-found",
            Self::Permission => "permission-denied",
            Self::Io => "io-error",
            Self::Native => "media-backend-unavailable",
            Self::Stalled => "media-backend-timeout",
        }
    }

    fn code(self) -> i32 {
        match self {
            Self::Unsupported => 64,
            Self::Io => 65,
            Self::Corrupt => 67,
            _ => 66,
        }
    }
}

impl From<std::io::Error> for Error {
    fn from(_: std::io::Error) -> Self {
        Self::Io
    }
}

impl From<windows::core::Error> for Error {
    fn from(_: windows::core::Error) -> Self {
        Self::Native
    }
}

type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Running,
    Cancelled,
    Finished,
}

struct Control(Mutex<Phase>);

impl Control {
    fn new() -> Self {
        Self(Mutex::new(Phase::Running))
    }

    fn check(&self) -> Result<()> {
        if *self.0.lock().map_err(|_| Error::Native)? == Phase::Cancelled {
            return Err(Error::Cancelled);
        }
        Ok(())
    }

    fn cancel(&self) -> bool {
        if let Ok(mut phase) = self.0.lock() {
            if *phase == Phase::Running {
                *phase = Phase::Cancelled;
                return true;
            }
        }
        false
    }

    fn finish(&self, publish: impl FnOnce() -> Result<()>) -> Result<()> {
        let mut phase = self.0.lock().map_err(|_| Error::Native)?;
        if *phase == Phase::Cancelled {
            return Err(Error::Cancelled);
        }
        publish()?;
        *phase = Phase::Finished;
        Ok(())
    }
}

#[derive(Clone, Default)]
pub(crate) struct Jobs(Arc<Mutex<Option<Arc<Control>>>>);

struct ActiveJob {
    jobs: Jobs,
    control: Arc<Control>,
}

impl Jobs {
    fn start(&self) -> Result<ActiveJob> {
        let mut active = self.0.lock().map_err(|_| Error::Native)?;
        if active.is_some() {
            return Err(Error::Busy);
        }
        let control = Arc::new(Control::new());
        *active = Some(Arc::clone(&control));
        Ok(ActiveJob {
            jobs: self.clone(),
            control,
        })
    }
}

impl Drop for ActiveJob {
    fn drop(&mut self) {
        if let Ok(mut active) = self.jobs.0.lock() {
            *active = None;
        }
    }
}

pub(super) fn extension_is(path: &Path, ext: &str) -> bool {
    path.extension()
        .is_some_and(|value| value.eq_ignore_ascii_case(ext))
}

fn local_volume(path: &Path) -> Result<()> {
    let prefix = match path.components().next() {
        Some(Component::Prefix(prefix)) if path.is_absolute() => prefix.kind(),
        _ => return Err(Error::Unsupported),
    };
    let drive = match prefix {
        Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
        _ => return Err(Error::Unsupported),
    };
    let root = [u16::from(drive), u16::from(b':'), u16::from(b'\\'), 0];
    // Win32 volume types 2/3/5/6 are local removable/fixed/optical/RAM disks.
    if !matches!(
        unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) },
        2 | 3 | 5 | 6
    ) {
        return Err(Error::Unsupported);
    }
    Ok(())
}

fn source_path(path: &Path) -> Result<PathBuf> {
    local_volume(path)?;
    let path = path.canonicalize()?;
    local_volume(&path)?;
    if !(extension_is(&path, "mp4") || extension_is(&path, "wav")) || !path.is_file() {
        return Err(Error::Unsupported);
    }
    Ok(path)
}

fn destination_path(path: &Path) -> Result<PathBuf> {
    local_volume(path)?;
    let parent = path.parent().ok_or(Error::Unsupported)?.canonicalize()?;
    local_volume(&parent)?;
    let name = path.file_name().ok_or(Error::Unsupported)?;
    let path = parent.join(name);
    if !extension_is(&path, "mp4") || path.is_dir() {
        return Err(Error::Unsupported);
    }
    Ok(path)
}

struct Staging(PathBuf);

impl Staging {
    fn new(parent: &Path) -> Result<Self> {
        let random = RandomState::new();
        for attempt in 0..8 {
            let id = random.hash_one((std::process::id(), attempt));
            let path = parent.join(format!(".pv-media-{id:016x}"));
            match fs::create_dir(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
        }
        Err(Error::Io)
    }

    fn output(&self) -> PathBuf {
        self.0.join("export.mp4")
    }

    fn report(&self) -> PathBuf {
        self.0.join("report.json")
    }

    fn heartbeat(&self) -> PathBuf {
        self.0.join("activity")
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        for file in [
            self.output(),
            self.report(),
            self.heartbeat(),
            self.0.join(preview::OUTPUT),
        ] {
            let _ = fs::remove_file(file);
        }
        let _ = fs::remove_dir(&self.0);
    }
}

struct Helper {
    child: Child,
    _job: OwnedHandle,
}

impl Helper {
    fn start(command: &mut Command) -> Result<Self> {
        // The job handle kills the managed child if the parent disappears.
        unsafe {
            let handle = CreateJobObjectW(None, PCWSTR::null())?;
            let job = OwnedHandle::from_raw_handle(handle.0);
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )?;
            let mut child = command
                .creation_flags(CREATE_NO_WINDOW.0)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            if let Err(error) = AssignProcessToJobObject(handle, HANDLE(child.as_raw_handle())) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error.into());
            }
            Ok(Self { child, _job: job })
        }
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[derive(Clone, Copy)]
enum Acceleration {
    PreferHardware,
    Software,
    FixtureHardwareFailure,
}

fn run_media(
    exe: &Path,
    source: &Path,
    destination: Option<(&Path, u32)>,
    acceleration: Acceleration,
    control: &Control,
) -> Result<Report> {
    let source = source_path(source)?;
    let destination = destination
        .map(|(path, bitrate)| destination_path(path).map(|path| (path, bitrate)))
        .transpose()?;
    if let Some((path, _)) = &destination {
        if *path == source || path.canonicalize().is_ok_and(|existing| existing == source) {
            return Err(Error::Unsupported);
        }
    }
    let scratch = std::env::temp_dir();
    let parent = destination
        .as_ref()
        .and_then(|(path, _)| path.parent())
        .unwrap_or(&scratch);
    local_volume(parent)?;

    if !extension_is(&source, "wav") && !matches!(acceleration, Acceleration::Software) {
        let mode = if matches!(acceleration, Acceleration::FixtureHardwareFailure) {
            "force-hardware-failure"
        } else {
            "hardware"
        };
        match attempt(exe, &source, destination.as_ref(), parent, mode, control) {
            Ok(result) => return Ok(result),
            Err(Error::Cancelled) => return Err(Error::Cancelled),
            Err(_) => {}
        }
    }
    attempt(
        exe,
        &source,
        destination.as_ref(),
        parent,
        "software",
        control,
    )
}

fn attempt(
    exe: &Path,
    source: &Path,
    destination: Option<&(PathBuf, u32)>,
    parent: &Path,
    mode: &str,
    control: &Control,
) -> Result<Report> {
    control.check()?;
    let staging = Staging::new(parent)?;
    let bitrate = destination.map_or(0, |(_, bitrate)| *bitrate);
    let mut helper = Helper::start(
        Command::new(exe)
            .args([HELPER, mode])
            .arg(source)
            .arg(&staging.0)
            .arg(bitrate.to_string()),
    )?;
    let status = wait_for_helper(&mut helper, &staging.heartbeat(), control)?;
    let report: Report = match status {
        Some(0) => {
            serde_json::from_slice(&fs::read(staging.report())?).map_err(|_| Error::Native)?
        }
        Some(64) => return Err(Error::Unsupported),
        Some(65) => return Err(Error::Io),
        Some(67) => return Err(Error::Corrupt),
        _ => return Err(Error::Native),
    };
    control.finish(|| {
        if let Some((path, _)) = destination {
            fs::rename(staging.output(), path)?;
        }
        Ok(())
    })?;
    Ok(report)
}

fn wait_for_helper(
    helper: &mut Helper,
    heartbeat: &Path,
    control: &Control,
) -> Result<Option<i32>> {
    wait_for_helper_observing(helper, heartbeat, control, |_| {})
}

fn wait_for_helper_observing(
    helper: &mut Helper,
    heartbeat: &Path,
    control: &Control,
    mut on_activity: impl FnMut(&Path),
) -> Result<Option<i32>> {
    let mut last_activity = Instant::now();
    let mut last_heartbeat = None;
    loop {
        control.check()?;
        if let Some(status) = helper.child.try_wait()? {
            return Ok(status.code());
        }
        let updated = fs::metadata(heartbeat)
            .and_then(|metadata| metadata.modified())
            .ok();
        if updated != last_heartbeat {
            last_heartbeat = updated;
            last_activity = Instant::now();
            on_activity(heartbeat);
        }
        if last_activity.elapsed() >= STALLED {
            return Err(Error::Stalled);
        }
        thread::sleep(CHECK_INTERVAL);
    }
}

fn task(arguments: &[OsString]) -> Result<()> {
    let [mode, source, directory, bitrate] = arguments else {
        return Err(Error::Unsupported);
    };
    let bitrate = bitrate
        .to_str()
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or(Error::Unsupported)?;
    let source = source_path(Path::new(source))?;
    let directory = Path::new(directory).canonicalize()?;
    local_volume(&directory)?;
    let heartbeat = directory.join("activity");
    let mut last_write = Instant::now();
    fs::write(&heartbeat, [])?;
    let decode = match mode.to_str() {
        Some("force-hardware-failure") => {
            fs::write(directory.join("export.mp4"), b"partial hardware attempt")?;
            Decode::MissingHardware
        }
        Some("hold-for-cancellation" | "software") => Decode::Software,
        Some("hardware") => Decode::Hardware,
        _ => return Err(Error::Unsupported),
    };
    if bitrate == 0 {
        native::check_container(&source)?;
    }
    let hold = mode == "hold-for-cancellation";
    let mut paused = false;
    let output_path = directory.join("export.mp4");
    let output = (bitrate != 0).then_some((output_path.as_path(), bitrate));
    let report = read_media(&source, output, decode, |video, _| {
        if video && hold && !paused {
            paused = true;
            let _ = fs::write(&heartbeat, b"running");
            thread::sleep(STALLED);
        }
        if last_write.elapsed() >= Duration::from_secs(1) {
            let _ = fs::write(&heartbeat, []);
            last_write = Instant::now();
        }
    })?;
    let report = serde_json::to_vec(&report).map_err(|_| Error::Native)?;
    fs::write(directory.join("report.json"), report)?;
    Ok(())
}

/// Private command-line routes are handled before Tauri initializes WebView2.
pub(crate) fn run_helper_if_requested() {
    let mut args = std::env::args_os().skip(1);
    match args.next().as_deref().and_then(OsStr::to_str) {
        Some(HELPER) => {
            let result = task(&args.collect::<Vec<_>>());
            std::process::exit(result.map_or_else(Error::code, |()| 0));
        }
        Some(export::TASK) => {
            let result = export::task(&args.collect::<Vec<_>>());
            std::process::exit(result.map_or_else(Error::code, |()| 0));
        }
        Some(preview::TASK) => {
            let result = preview::task(&args.collect::<Vec<_>>());
            std::process::exit(result.map_or_else(Error::code, |()| 0));
        }
        Some(SMOKE) => {
            let result = args.next().ok_or(Error::Unsupported).and_then(|directory| {
                if args.next().is_some() {
                    return Err(Error::Unsupported);
                }
                fixture::smoke(Path::new(&directory))
            });
            std::process::exit(result.map_or_else(Error::code, |()| 0));
        }
        _ => {}
    }
}

fn pick_media(app: &AppHandle, supported: &[&str]) -> Result<PathBuf> {
    app.dialog()
        .file()
        .add_filter("Media", supported)
        .blocking_pick_file()
        .ok_or(Error::Cancelled)?
        .into_path()
        .map_err(|_| Error::Unsupported)
}

fn probe_io(error: std::io::Error) -> Error {
    match error.kind() {
        std::io::ErrorKind::NotFound => Error::Missing,
        std::io::ErrorKind::PermissionDenied => Error::Permission,
        std::io::ErrorKind::UnexpectedEof => Error::Corrupt,
        _ => Error::Io,
    }
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct PickedMedia {
    path: String,
    report: Option<Report>,
    #[serde(rename = "playbackKey", skip_serializing_if = "Option::is_none")]
    playback_key: Option<String>,
}

/// Only used with a path obtained from the OS picker or our packaged fixture.
fn probe_selected(exe: &Path, path: &Path, control: &Control) -> Result<PickedMedia> {
    control.check()?;
    local_volume(path)?;
    let path = path.canonicalize().map_err(probe_io)?;
    local_volume(&path)?;
    if !path.metadata().map_err(probe_io)?.is_file() {
        return Err(Error::Unsupported);
    }
    let report = if extension_is(&path, "mp4") || extension_is(&path, "wav") {
        Some(run_media(
            exe,
            &path,
            None,
            Acceleration::Software,
            control,
        )?)
    } else if extension_is(&path, "png")
        || extension_is(&path, "jpg")
        || extension_is(&path, "jpeg")
    {
        native::check_still_signature(&path)?;
        control.finish(|| Ok(()))?;
        None
    } else {
        return Err(Error::Unsupported);
    };
    Ok(PickedMedia {
        path: path.to_str().ok_or(Error::Unsupported)?.to_owned(),
        report,
        playback_key: None,
    })
}

async fn export_selected_media(
    app: AppHandle,
    jobs: Jobs,
    bitrate: u32,
) -> std::result::Result<Report, &'static str> {
    let job = jobs.start().map_err(Error::label)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<Report> {
        let control = &job.control;
        let source = pick_media(&app, &["mp4"])?;
        control.check()?;
        let destination = app
            .dialog()
            .file()
            .add_filter("MP4 video", &["mp4"])
            .blocking_save_file()
            .ok_or(Error::Cancelled)?
            .into_path()
            .map_err(|_| Error::Unsupported)?;
        run_media(
            &std::env::current_exe()?,
            &source,
            Some((&destination, bitrate)),
            Acceleration::PreferHardware,
            control,
        )
    })
    .await
    .map_err(|_| Error::Native.label())?
    .map_err(Error::label)
}

#[tauri::command]
pub(crate) async fn video_probe(
    app: AppHandle,
    jobs: State<'_, Jobs>,
    preview: State<'_, preview::Preview>,
) -> std::result::Result<PickedMedia, &'static str> {
    let job = jobs.start().map_err(Error::label)?;
    let preview = preview.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = pick_media(&app, &["mp4", "wav", "png", "jpg", "jpeg"])?;
        let mut picked = probe_selected(&std::env::current_exe()?, &path, &job.control)?;
        if picked
            .report
            .as_ref()
            .is_some_and(|report| report.video.is_some())
        {
            picked.playback_key = Some(preview.authorize(Path::new(&picked.path))?);
        }
        Ok(picked)
    })
    .await
    .map_err(|_| Error::Native.label())?
    .map_err(Error::label)
}

#[tauri::command]
pub(crate) async fn video_export(
    app: AppHandle,
    jobs: State<'_, Jobs>,
    video_bitrate: u32,
) -> std::result::Result<Report, &'static str> {
    if !(1_000_000..=48_000_000).contains(&video_bitrate) {
        return Err(Error::Unsupported.label());
    }
    export_selected_media(app, jobs.inner().clone(), video_bitrate).await
}

#[tauri::command]
pub(crate) fn video_cancel(jobs: State<'_, Jobs>) -> bool {
    jobs.0
        .lock()
        .ok()
        .and_then(|job| job.as_ref().map(|job| job.cancel()))
        .unwrap_or(false)
}
