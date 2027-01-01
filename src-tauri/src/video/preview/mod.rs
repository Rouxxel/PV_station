//! Source preview shares the file picker and helper lifecycle with the media backend.

pub(super) mod frame;

use std::collections::{hash_map::RandomState, HashMap};
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::hash::BuildHasher;
use std::io::{Read, Seek, SeekFrom};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use tauri::{
    http::{header, Method, Request, Response as HttpResponse, StatusCode},
    ipc::Response,
    Manager, State, UriSchemeContext, UriSchemeResponder, Wry,
};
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
    selected: Arc<Mutex<HashMap<PathBuf, (FileId, String)>>>,
    streams: Arc<Mutex<HashMap<String, Arc<PlaybackFile>>>>,
    queue: Arc<Mutex<Queue>>,
}

impl Preview {
    pub(super) fn authorize(&self, path: &Path) -> Result<String> {
        let (_file, identity) = open_local_video(path)?;
        let mut selected = self.selected.lock().map_err(|_| Error::Native)?;
        let (registered, key) = selected
            .entry(path.to_owned())
            .or_insert_with(|| (identity, playback_key()));
        if *registered != identity {
            *registered = identity;
            *key = playback_key();
        }
        Ok(key.clone())
    }

    pub(super) fn open_authorized_source(&self, path: &Path) -> Result<File> {
        let registered = self
            .selected
            .lock()
            .map_err(|_| Error::Native)?
            .get(path)
            .map(|(identity, _)| *identity)
            .ok_or(Error::Permission)?;
        let (file, identity) = open_local_video(path)?;
        if registered != identity {
            return Err(Error::Permission);
        }
        Ok(file)
    }

    fn open_playback(&self, key: &str) -> Result<String> {
        let (path, registered) = self
            .selected
            .lock()
            .map_err(|_| Error::Native)?
            .iter()
            .find(|(_, (_, candidate))| candidate == key)
            .map(|(path, (identity, _))| (path.clone(), *identity))
            .ok_or(Error::Permission)?;
        let (file, identity) = open_local_video(&path)?;
        if registered != identity {
            return Err(Error::Permission);
        }
        let len = file.metadata().map_err(probe_io)?.len();
        if len == 0 {
            return Err(Error::Corrupt);
        }
        let mut streams = self.streams.lock().map_err(|_| Error::Native)?;
        if streams.len() >= 4 {
            return Err(Error::Busy);
        }
        let session = playback_key();
        streams.insert(
            session.clone(),
            Arc::new(PlaybackFile {
                file: Mutex::new(file),
                len,
            }),
        );
        Ok(session)
    }

    fn stream(&self, session: &str) -> Option<Arc<PlaybackFile>> {
        self.streams.lock().ok()?.get(session).cloned()
    }

    fn close_playback(&self, session: &str) {
        if let Ok(mut streams) = self.streams.lock() {
            streams.remove(session);
        }
    }

    pub(super) fn prepare(&self, request_id: String, path: PathBuf) -> Result<SeekJob> {
        let identity = self
            .selected
            .lock()
            .map_err(|_| Error::Native)?
            .get(&path)
            .map(|(identity, _)| *identity)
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

// One opaque capability identifies the probed source, and a second identifies the open handle.
fn playback_key() -> String {
    let first = RandomState::new().hash_one("pv-media-source");
    let second = RandomState::new().hash_one("pv-media-session");
    format!("{first:016x}{second:016x}")
}

struct PlaybackFile {
    file: Mutex<File>,
    len: u64,
}

const PLAYBACK_CHUNK: u64 = 1024 * 1024;

fn playback_range(value: &str, len: u64) -> Option<(u64, u64)> {
    let (first, last) = value.strip_prefix("bytes=")?.split_once('-')?;
    let parse = |text: &str| {
        (!text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| text.parse::<u64>().ok())
            .flatten()
    };
    let file_end = len.checked_sub(1)?;
    let (start, end) = if first.is_empty() {
        let suffix = parse(last)?;
        (len.saturating_sub(suffix), file_end)
    } else {
        let start = parse(first)?;
        let end = if last.is_empty() {
            file_end
        } else {
            parse(last)?.min(file_end)
        };
        (start, end)
    };
    let span = end.checked_sub(start)?.min(PLAYBACK_CHUNK - 1);
    Some((start, start + span))
}

fn empty_response(status: StatusCode) -> HttpResponse<Vec<u8>> {
    let mut response = HttpResponse::new(Vec::new());
    *response.status_mut() = status;
    response
}

fn playback_response(preview: &Preview, request: &Request<Vec<u8>>) -> HttpResponse<Vec<u8>> {
    let method = request.method();
    if *method != Method::GET && *method != Method::HEAD {
        return empty_response(StatusCode::METHOD_NOT_ALLOWED);
    }
    let Some(key) = request
        .uri()
        .path()
        .strip_prefix('/')
        .and_then(|path| path.strip_suffix(".mp4"))
    else {
        return empty_response(StatusCode::NOT_FOUND);
    };
    let Some(stream) = preview.stream(key) else {
        return empty_response(StatusCode::NOT_FOUND);
    };
    let len = stream.len;
    let response = HttpResponse::builder()
        .header(header::CONTENT_TYPE, "video/mp4")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store");
    let finish = |response: tauri::http::response::Builder, body| {
        response
            .body(body)
            .unwrap_or_else(|_| empty_response(StatusCode::INTERNAL_SERVER_ERROR))
    };
    if *method == Method::HEAD {
        return finish(response.header(header::CONTENT_LENGTH, len), Vec::new());
    }
    let range = request.headers().get(header::RANGE);
    let bounds = match range {
        Some(value) => value
            .to_str()
            .ok()
            .and_then(|value| playback_range(value, len)),
        None if len <= PLAYBACK_CHUNK => Some((0, len - 1)),
        _ => None,
    };
    let Some((start, end)) = bounds else {
        return finish(
            response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{len}")),
            Vec::new(),
        );
    };
    let size = end - start + 1;
    let mut body = vec![0; size as usize];
    let Ok(mut file) = stream.file.lock() else {
        return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
    };
    if file
        .seek(SeekFrom::Start(start))
        .and_then(|_| file.read_exact(&mut body))
        .is_err()
    {
        return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
    }
    let response = response.header(header::CONTENT_LENGTH, size);
    let response = if range.is_some() {
        response
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
    } else {
        response
    };
    finish(response, body)
}

pub(crate) fn playback_protocol(
    context: UriSchemeContext<'_, Wry>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    if context.webview_label() != "main" {
        responder.respond(empty_response(StatusCode::FORBIDDEN));
        return;
    }
    let preview = context.app_handle().state::<Preview>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        responder.respond(playback_response(&preview, &request));
    });
}

#[tauri::command]
pub(crate) async fn video_playback_open(
    preview: State<'_, Preview>,
    source_key: String,
) -> std::result::Result<String, &'static str> {
    let preview = preview.inner().clone();
    tauri::async_runtime::spawn_blocking(move || preview.open_playback(&source_key))
        .await
        .map_err(|_| Error::Native.label())?
        .map_err(Error::label)
}

#[tauri::command]
pub(crate) fn video_playback_close(preview: State<'_, Preview>, session: String) {
    preview.close_playback(&session);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn playback_ranges_are_bounded_and_use_inclusive_ends() {
        assert_eq!(playback_range("bytes=1-3", 5), Some((1, 3)));
        assert_eq!(
            playback_range("bytes=1-", PLAYBACK_CHUNK * 2),
            Some((1, PLAYBACK_CHUNK))
        );
        assert_eq!(playback_range("bytes=-2", 5), Some((3, 4)));
        assert_eq!(playback_range("bytes=2-9", 4), Some((2, 3)));
        for invalid in [
            "bytes=4-",
            "bytes=2-1",
            "bytes=1-2,3-4",
            "bytes=-0",
            "bytes=+1-2",
        ] {
            assert_eq!(playback_range(invalid, 4), None);
        }
        assert_eq!(playback_range("bytes=0-", 0), None);
    }

    #[test]
    fn playback_rejects_unknown_and_closed_sessions() {
        let preview = Preview::default();
        assert!(matches!(
            preview.open_playback("unknown"),
            Err(Error::Permission)
        ));
        let path = std::env::temp_dir().join(format!("pv-playback-{}.mp4", playback_key()));
        fs::write(&path, [1, 2, 3, 4]).unwrap();
        let path = path.canonicalize().unwrap();
        let key = preview.authorize(&path).unwrap();
        let session = preview.open_playback(&key).unwrap();
        let request = Request::builder()
            .uri(format!("/{session}.mp4"))
            .header(header::RANGE, "bytes=1-2")
            .body(Vec::new())
            .unwrap();
        let partial = playback_response(&preview, &request);
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial.headers()[header::CONTENT_RANGE], "bytes 1-2/4");
        assert_eq!(partial.body(), &[2, 3]);
        preview.close_playback(&session);
        assert_eq!(
            playback_response(&preview, &request).status(),
            StatusCode::NOT_FOUND
        );
        fs::remove_file(path).unwrap();
    }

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
