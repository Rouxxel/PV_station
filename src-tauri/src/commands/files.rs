//! Native file commands: raw-binary read, atomic write, remove and list.
//!
//! The pure functions (`read_bytes`, `write_atomic`, `remove`, `list_file_names`,
//! `decode_path_header`) hold all the logic and are unit-tested; the
//! `#[tauri::command]` wrappers only translate IPC types and errors.
//!
//! Errors returned to the frontend are fixed labels only (`not-found`,
//! `permission-denied`, `io-error`, `bad-request`): paths and OS messages never
//! leave this module.
//!
//! `write_file_atomic` receives the file bytes as the raw request body and the
//! destination path in the `x-path` header, percent-encoded as UTF-8 (the
//! frontend sends `encodeURIComponent(path)`), so non-ASCII paths survive the
//! ASCII-only HTTP header encoding.

#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used))]

use std::collections::hash_map::RandomState;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::hash::BuildHasher;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::ipc::{InvokeBody, Request, Response};

/// Header carrying the percent-encoded UTF-8 destination path of a write.
pub const PATH_HEADER: &str = "x-path";

/// How many temp-file names are tried before giving up on name collisions.
const TEMP_NAME_ATTEMPTS: u32 = 8;

/// A file command failure, reduced to the fixed labels the frontend sees.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileError {
    NotFound,
    PermissionDenied,
    Io,
    BadRequest,
}

impl FileError {
    /// The fixed label sent over IPC.
    pub fn label(self) -> &'static str {
        match self {
            FileError::NotFound => "not-found",
            FileError::PermissionDenied => "permission-denied",
            FileError::Io => "io-error",
            FileError::BadRequest => "bad-request",
        }
    }
}

impl From<io::Error> for FileError {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            ErrorKind::NotFound => FileError::NotFound,
            ErrorKind::PermissionDenied => FileError::PermissionDenied,
            _ => FileError::Io,
        }
    }
}

impl From<FileError> for String {
    fn from(error: FileError) -> Self {
        error.label().to_owned()
    }
}

/// Reads a whole file.
pub fn read_bytes(path: &Path) -> Result<Vec<u8>, FileError> {
    Ok(fs::read(path)?)
}

/// Removes a file; a missing file is `NotFound`.
pub fn remove(path: &Path) -> Result<(), FileError> {
    Ok(fs::remove_file(path)?)
}

/// Lists the names of the regular files in a directory, sorted. Directories
/// and names that are not valid UTF-8 are skipped.
pub fn list_file_names(path: &Path) -> Result<Vec<String>, FileError> {
    let mut names = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        if let Ok(name) = entry.file_name().into_string() {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

/// Writes `bytes` to `path` atomically: the data goes to
/// `<path>.tmp-<random>` in the same directory, is flushed to disk, and is
/// then renamed over the destination (which `std::fs::rename` replaces on
/// every platform). Missing parent folders are created first, so a write into
/// a fresh folder (such as the autosave `recovery` folder) succeeds; a path
/// without a file name is rejected before anything is created.
/// `before_rename` runs between the flush and the rename and lets tests
/// simulate an interruption. On any failure the temp file is removed and the
/// destination is left untouched.
pub fn write_atomic<F>(path: &Path, bytes: &[u8], before_rename: F) -> Result<(), FileError>
where
    F: FnOnce(&Path) -> io::Result<()>,
{
    ensure_parent_dir(path)?;
    let (temp_path, mut file) = create_temp_file(path)?;
    let written = write_and_sync(&mut file, bytes);
    drop(file);
    let result = written
        .and_then(|()| before_rename(&temp_path))
        .and_then(|()| fs::rename(&temp_path, path));
    if let Err(error) = result {
        // Best effort: the original error is what the caller needs to see.
        let _ = fs::remove_file(&temp_path);
        return Err(error.into());
    }
    Ok(())
}

fn write_and_sync(file: &mut File, bytes: &[u8]) -> io::Result<()> {
    file.write_all(bytes)?;
    file.sync_all()
}

/// Creates the folder that will hold `path`, including any missing ancestors
/// (a no-op when it already exists). A path without a file name is a
/// `BadRequest` and creates nothing.
fn ensure_parent_dir(path: &Path) -> Result<(), FileError> {
    if path.file_name().is_none() {
        return Err(FileError::BadRequest);
    }
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => Ok(fs::create_dir_all(parent)?),
        _ => Ok(()),
    }
}

/// Creates a new, uniquely named temp file next to `path`.
fn create_temp_file(path: &Path) -> Result<(PathBuf, File), FileError> {
    let file_name = path.file_name().ok_or(FileError::BadRequest)?;
    for _ in 0..TEMP_NAME_ATTEMPTS {
        let temp_path = path.with_file_name(temp_file_name(file_name));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
        {
            Ok(file) => return Ok((temp_path, file)),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
    Err(FileError::Io)
}

fn temp_file_name(file_name: &std::ffi::OsStr) -> OsString {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    // `RandomState` is seeded randomly per process, so the suffix is
    // unpredictable without pulling in a random-number crate.
    let random = RandomState::new().hash_one((count, nanos, std::process::id()));
    let mut name = file_name.to_os_string();
    name.push(format!(".tmp-{random:016x}"));
    name
}

/// Decodes a percent-encoded UTF-8 path header value. Rejects empty values,
/// malformed escapes, invalid UTF-8 and NUL characters.
pub fn decode_path_header(raw: &[u8]) -> Result<PathBuf, FileError> {
    let mut decoded = Vec::with_capacity(raw.len());
    let mut index = 0;
    while index < raw.len() {
        let byte = raw[index];
        if byte == b'%' {
            let high = raw.get(index + 1).copied().and_then(hex_value);
            let low = raw.get(index + 2).copied().and_then(hex_value);
            match (high, low) {
                (Some(high), Some(low)) => decoded.push((high << 4) | low),
                _ => return Err(FileError::BadRequest),
            }
            index += 3;
        } else {
            decoded.push(byte);
            index += 1;
        }
    }
    let text = String::from_utf8(decoded).map_err(|_| FileError::BadRequest)?;
    if text.is_empty() || text.contains('\0') {
        return Err(FileError::BadRequest);
    }
    Ok(PathBuf::from(text))
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Returns the raw bytes of the file at `path`.
#[tauri::command]
pub async fn read_file(path: String) -> Result<Response, String> {
    Ok(Response::new(read_bytes(Path::new(&path))?))
}

/// Atomically writes the raw request body to the path in the `x-path` header.
#[tauri::command]
pub async fn write_file_atomic(request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(FileError::BadRequest.into());
    };
    let header = request
        .headers()
        .get(PATH_HEADER)
        .ok_or(FileError::BadRequest)?;
    let path = decode_path_header(header.as_bytes())?;
    write_atomic(&path, bytes, |_| Ok(()))?;
    Ok(())
}

/// Removes the file at `path`.
#[tauri::command]
pub async fn remove_file(path: String) -> Result<(), String> {
    Ok(remove(Path::new(&path))?)
}

/// Lists the regular file names in the directory at `path`, sorted.
#[tauri::command]
pub async fn list_dir(path: String) -> Result<Vec<String>, String> {
    Ok(list_file_names(Path::new(&path))?)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh, empty directory under the system temp dir, removed on drop.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let unique = format!(
                "pv-station-test-{tag}-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            let dir = std::env::temp_dir().join(unique);
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn entries(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(&self.0)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn successful_write_replaces_content_and_leaves_no_temp_file() {
        let dir = TempDir::new("replace");
        let target = dir.path().join("doc.pvs");
        fs::write(&target, b"old content").unwrap();

        write_atomic(&target, b"new", |_| Ok(())).unwrap();

        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert_eq!(dir.entries(), vec!["doc.pvs".to_owned()]);
    }

    #[test]
    fn write_creates_a_missing_file() {
        let dir = TempDir::new("create");
        let target = dir.path().join("fresh.bin");

        write_atomic(&target, &[0, 1, 2, 255], |_| Ok(())).unwrap();

        assert_eq!(fs::read(&target).unwrap(), vec![0, 1, 2, 255]);
        assert_eq!(dir.entries(), vec!["fresh.bin".to_owned()]);
    }

    #[test]
    fn interrupted_write_keeps_old_file_and_removes_temp_file() {
        let dir = TempDir::new("interrupt");
        let target = dir.path().join("doc.pvs");
        fs::write(&target, b"old content").unwrap();
        let mut seen_temp = None;

        let result = write_atomic(&target, b"new content", |temp| {
            assert_eq!(fs::read(temp).unwrap(), b"new content");
            seen_temp = Some(temp.to_path_buf());
            Err(io::Error::other("simulated crash before rename"))
        });

        assert_eq!(result, Err(FileError::Io));
        assert_eq!(fs::read(&target).unwrap(), b"old content");
        let temp = seen_temp.unwrap();
        assert_eq!(temp.parent(), target.parent());
        let temp_name = temp.file_name().unwrap().to_str().unwrap();
        assert!(temp_name.starts_with("doc.pvs.tmp-"), "{temp_name}");
        assert!(!temp.exists());
        assert_eq!(dir.entries(), vec!["doc.pvs".to_owned()]);
    }

    #[test]
    fn interrupted_write_maps_permission_errors() {
        let dir = TempDir::new("interrupt-perm");
        let target = dir.path().join("doc.pvs");

        let result = write_atomic(&target, b"x", |_| {
            Err(io::Error::from(ErrorKind::PermissionDenied))
        });

        assert_eq!(result, Err(FileError::PermissionDenied));
        assert!(dir.entries().is_empty());
    }

    #[test]
    fn write_creates_missing_parent_folders() {
        let dir = TempDir::new("missing-dir");
        let target = dir.path().join("a").join("b").join("c").join("file.bin");

        write_atomic(&target, &[1, 2, 3, 254], |_| Ok(())).unwrap();

        assert_eq!(fs::read(&target).unwrap(), vec![1, 2, 3, 254]);
        let leaf = target.parent().unwrap();
        let leaf_entries: Vec<String> = fs::read_dir(leaf)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(leaf_entries, vec!["file.bin".to_owned()]);
    }

    #[test]
    fn write_without_a_file_name_is_bad_request_and_creates_nothing() {
        let dir = TempDir::new("no-file-name");
        let target = dir.path().join("new").join("..");

        assert_eq!(
            write_atomic(&target, b"x", |_| Ok(())),
            Err(FileError::BadRequest)
        );
        assert!(dir.entries().is_empty());
    }

    #[test]
    fn read_returns_bytes_and_missing_file_is_not_found() {
        let dir = TempDir::new("read");
        let target = dir.path().join("a.bin");
        fs::write(&target, [9u8, 8, 7]).unwrap();

        assert_eq!(read_bytes(&target).unwrap(), vec![9, 8, 7]);
        assert_eq!(
            read_bytes(&dir.path().join("missing.bin")),
            Err(FileError::NotFound)
        );
    }

    #[cfg(windows)]
    #[test]
    fn reading_a_directory_is_permission_denied_on_windows() {
        let dir = TempDir::new("read-dir");

        assert_eq!(read_bytes(dir.path()), Err(FileError::PermissionDenied));
    }

    #[cfg(windows)]
    #[test]
    fn writing_over_a_read_only_file_never_corrupts_it() {
        let dir = TempDir::new("readonly");
        let target = dir.path().join("locked.pvs");
        fs::write(&target, b"old").unwrap();
        let mut permissions = fs::metadata(&target).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&target, permissions).unwrap();

        // Whether the replace is refused depends on the OS rename semantics;
        // either way the file holds complete content and no temp file remains.
        match write_atomic(&target, b"new", |_| Ok(())) {
            Ok(()) => assert_eq!(fs::read(&target).unwrap(), b"new"),
            Err(error) => {
                assert_eq!(error, FileError::PermissionDenied);
                assert_eq!(fs::read(&target).unwrap(), b"old");
            }
        }
        assert_eq!(dir.entries(), vec!["locked.pvs".to_owned()]);

        let mut permissions = fs::metadata(&target).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        fs::set_permissions(&target, permissions).unwrap();
    }

    #[test]
    fn remove_deletes_file_and_missing_file_is_not_found() {
        let dir = TempDir::new("remove");
        let target = dir.path().join("gone.bin");
        fs::write(&target, b"x").unwrap();

        remove(&target).unwrap();

        assert!(!target.exists());
        assert_eq!(remove(&target), Err(FileError::NotFound));
    }

    #[test]
    fn list_returns_sorted_file_names_only() {
        let dir = TempDir::new("list");
        fs::write(dir.path().join("b.pvs"), b"").unwrap();
        fs::write(dir.path().join("a.pvs"), b"").unwrap();
        fs::write(dir.path().join("Grüße.pvs"), b"").unwrap();
        fs::create_dir(dir.path().join("subdir")).unwrap();

        assert_eq!(
            list_file_names(dir.path()).unwrap(),
            vec![
                "Grüße.pvs".to_owned(),
                "a.pvs".to_owned(),
                "b.pvs".to_owned()
            ]
        );
    }

    #[test]
    fn list_errors_map_to_fixed_labels() {
        let dir = TempDir::new("list-errors");
        let file = dir.path().join("file.txt");
        fs::write(&file, b"").unwrap();

        assert_eq!(
            list_file_names(&dir.path().join("missing")),
            Err(FileError::NotFound)
        );
        assert_eq!(list_file_names(&file), Err(FileError::Io));
    }

    #[test]
    fn io_errors_map_to_fixed_labels_without_details() {
        let cases = [
            (ErrorKind::NotFound, "not-found"),
            (ErrorKind::PermissionDenied, "permission-denied"),
            (ErrorKind::InvalidData, "io-error"),
            (ErrorKind::Other, "io-error"),
        ];
        for (kind, label) in cases {
            let error = io::Error::new(kind, "C:\\secret\\path.pvs");
            assert_eq!(String::from(FileError::from(error)), label);
        }
        assert_eq!(String::from(FileError::BadRequest), "bad-request");
    }

    #[test]
    fn decodes_percent_encoded_non_ascii_paths() {
        // encodeURIComponent("C:\\Users\\Jörg\\写真\\a b.pvs")
        let raw = b"C%3A%5CUsers%5CJ%C3%B6rg%5C%E5%86%99%E7%9C%9F%5Ca%20b.pvs";
        assert_eq!(
            decode_path_header(raw).unwrap(),
            PathBuf::from("C:\\Users\\Jörg\\写真\\a b.pvs")
        );
        assert_eq!(
            decode_path_header(b"/tmp/plain.pvs").unwrap(),
            PathBuf::from("/tmp/plain.pvs")
        );
        assert_eq!(decode_path_header(b"%c3%a9").unwrap(), PathBuf::from("é"));
    }

    #[test]
    fn rejects_malformed_path_headers() {
        let cases: [&[u8]; 6] = [b"", b"%", b"abc%4", b"%zz", b"%FF%FE", b"a%00b"];
        for raw in cases {
            assert_eq!(
                decode_path_header(raw),
                Err(FileError::BadRequest),
                "{raw:?}"
            );
        }
    }

    #[test]
    fn decoded_non_ascii_path_round_trips_through_write_and_read() {
        let dir = TempDir::new("unicode");
        let encoded: String = dir
            .path()
            .join("Ünïcødé 画像.pvs")
            .to_str()
            .unwrap()
            .bytes()
            .map(|byte| format!("%{byte:02X}"))
            .collect();
        let path = decode_path_header(encoded.as_bytes()).unwrap();

        write_atomic(&path, b"data", |_| Ok(())).unwrap();

        assert_eq!(read_bytes(&path).unwrap(), b"data");
        assert_eq!(dir.entries(), vec!["Ünïcødé 画像.pvs".to_owned()]);
    }
}
