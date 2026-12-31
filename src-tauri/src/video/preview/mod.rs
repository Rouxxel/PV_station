//! Source preview shares the file picker and helper lifecycle with the media backend.

mod frame;

use std::collections::HashMap;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use tauri::{ipc::Response, State};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_SHARE_READ,
};

use super::{
    extension_is, local_volume, probe_io, wait_for_helper, Control, Error, Helper, Result, Staging,
};

pub(super) const TASK: &str = "--video-preview-task";
pub(super) const OUTPUT: &str = "frame.nv12";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileId(u32, u32, u32);

fn open_local_video(path: &Path) -> Result<(File, FileId)> {
    local_volume(path)?;
    let canonical = path.canonicalize().map_err(probe_io)?;
    local_volume(&canonical)?;
    if canonical != path || !extension_is(path, "mp4") {
        return Err(Error::Permission);
    }
    // Hold a read-only handle while the decoder opens the selected file.
    // A writer cannot replace the file while that handle is open.
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ.0)
        .open(path)
        .map_err(probe_io)?;
    if !file.metadata().map_err(probe_io)?.is_file() {
        return Err(Error::Unsupported);
    }
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info)? };
    Ok((
        file,
        FileId(
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
        ),
    ))
}

#[derive(Default)]
struct Queue {
    active: Option<(String, Arc<Control>)>,
    cancelled_before_start: Option<String>,
}

#[derive(Clone, Default)]
pub(crate) struct Preview {
    selected: Arc<Mutex<HashMap<PathBuf, FileId>>>,
    queue: Arc<Mutex<Queue>>,
}

impl Preview {
    pub(super) fn authorize(&self, path: &Path) -> Result<()> {
        let (_file, identity) = open_local_video(path)?;
        self.selected
            .lock()
            .map_err(|_| Error::Native)?
            .insert(path.to_owned(), identity);
        Ok(())
    }

    pub(super) fn prepare(&self, request_id: String, path: PathBuf) -> Result<SeekJob> {
        let identity = self
            .selected
            .lock()
            .map_err(|_| Error::Native)?
            .get(&path)
            .copied()
            .ok_or(Error::Permission)?;
        let job = self.start(request_id)?;
        Ok(SeekJob {
            path,
            identity,
            job,
        })
    }

    fn start(&self, id: String) -> Result<Active> {
        let mut queue = self.queue.lock().map_err(|_| Error::Native)?;
        if queue.cancelled_before_start.as_ref() == Some(&id) {
            queue.cancelled_before_start = None;
            return Err(Error::Cancelled);
        }
        if queue.active.is_some() {
            return Err(Error::Busy);
        }
        let control = Arc::new(Control::new());
        queue.active = Some((id, Arc::clone(&control)));
        Ok(Active {
            preview: self.clone(),
            control,
        })
    }

    fn cancel(&self, id: String) {
        if let Ok(mut queue) = self.queue.lock() {
            if let Some((active, control)) = &queue.active {
                if *active == id {
                    control.cancel();
                }
            } else {
                // The cancel command can arrive before the blocking seek has started.
                queue.cancelled_before_start = Some(id);
            }
        }
    }
}

struct Active {
    preview: Preview,
    control: Arc<Control>,
}

impl Drop for Active {
    fn drop(&mut self) {
        if let Ok(mut queue) = self.preview.queue.lock() {
            queue.active = None;
        }
    }
}

pub(super) struct SeekJob {
    path: PathBuf,
    identity: FileId,
    job: Active,
}

impl SeekJob {
    pub(super) fn run(self, exe: &Path, tick: Tick) -> Result<Vec<u8>> {
        self.job.control.check()?;
        let (_file, actual) = open_local_video(&self.path)?;
        if actual != self.identity {
            return Err(Error::Permission);
        }
        run(exe, &self.path, tick, &self.job.control)
    }
}

#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub(crate) struct Tick {
    pub(super) numerator: i64,
    pub(super) denominator: i64,
}

impl Tick {
    fn validate(self) -> Result<Self> {
        const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
        if self.numerator.unsigned_abs() > MAX_SAFE_INTEGER
            || self.denominator <= 0
            || self.denominator as u64 > MAX_SAFE_INTEGER
        {
            return Err(Error::Unsupported);
        }
        Ok(self)
    }

    fn precedes(self, end: i64) -> bool {
        i128::from(self.numerator) < i128::from(end) * i128::from(self.denominator)
    }
}

fn run(exe: &Path, source: &Path, tick: Tick, control: &Control) -> Result<Vec<u8>> {
    control.check()?;
    let scratch = std::env::temp_dir();
    local_volume(&scratch)?;
    let staging = Staging::new(&scratch)?;
    let mut helper = Helper::start(
        Command::new(exe)
            .arg(TASK)
            .arg(source)
            .arg(&staging.0)
            .arg(tick.numerator.to_string())
            .arg(tick.denominator.to_string()),
    )?;
    match wait_for_helper(&mut helper, &staging.heartbeat(), control)? {
        Some(0) => {}
        Some(64) => return Err(Error::Unsupported),
        Some(65) => return Err(Error::Io),
        Some(67) => return Err(Error::Corrupt),
        _ => return Err(Error::Native),
    }
    let mut bytes = Vec::new();
    File::open(staging.0.join(OUTPUT))?
        .take(frame::MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > frame::MAX_BYTES {
        return Err(Error::Corrupt);
    }
    control.finish(|| Ok(()))?;
    Ok(bytes)
}

pub(super) fn task(arguments: &[OsString]) -> Result<()> {
    let [source, directory, numerator, denominator] = arguments else {
        return Err(Error::Unsupported);
    };
    let parse = |arg: &OsString| {
        arg.to_str()
            .and_then(|v| v.parse().ok())
            .ok_or(Error::Unsupported)
    };
    let tick = Tick {
        numerator: parse(numerator)?,
        denominator: parse(denominator)?,
    }
    .validate()?;
    let source = Path::new(source);
    let (_file, _identity) = open_local_video(source)?;
    let directory = Path::new(directory).canonicalize()?;
    local_volume(&directory)?;
    let bytes = frame::decode(source, tick)?;
    fs::write(directory.join(OUTPUT), bytes)?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn video_preview_seek(
    preview: State<'_, Preview>,
    request_id: String,
    path: String,
    tick: Tick,
) -> std::result::Result<Response, &'static str> {
    if request_id.len() != 36 {
        return Err(Error::Unsupported.label());
    }
    let tick = tick.validate().map_err(Error::label)?;
    let job = preview
        .prepare(request_id, PathBuf::from(path))
        .map_err(Error::label)?;
    tauri::async_runtime::spawn_blocking(move || job.run(&std::env::current_exe()?, tick))
        .await
        .map_err(|_| Error::Native.label())?
        .map(Response::new)
        .map_err(Error::label)
}

#[tauri::command]
pub(crate) fn video_preview_cancel(preview: State<'_, Preview>, request_id: String) {
    if request_id.len() == 36 {
        preview.cancel(request_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seek_queue_accepts_one_job_and_cancels_by_id() {
        let preview = Preview::default();
        preview.cancel("early".into());
        assert!(matches!(
            preview.start("early".into()),
            Err(Error::Cancelled)
        ));
        let job = preview.start("first".into()).unwrap();
        assert!(matches!(preview.start("second".into()), Err(Error::Busy)));
        preview.cancel("stale".into());
        assert_eq!(job.control.check(), Ok(()));
        preview.cancel("first".into());
        assert_eq!(job.control.check(), Err(Error::Cancelled));
        drop(job);
        assert!(preview.start("second".into()).is_ok());
    }
}
