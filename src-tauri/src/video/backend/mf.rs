//! Resolve optional Windows codecs only when a media helper starts. A missing
//! Media Feature Pack must not stop the photo editor from launching.

use std::ffi::c_void;

use windows::core::{s, w, Interface, HRESULT, PCWSTR};
use windows::Win32::Foundation::{FreeLibrary, HMODULE};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
use windows::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
};
use windows::Win32::System::Variant::VT_I8;

use super::{Error, Result};

struct Library(HMODULE);

impl Library {
    fn load(name: PCWSTR) -> Result<Self> {
        // Bind only to operating-system libraries, rather than searching the
        // project directory or the application's working directory.
        unsafe {
            Ok(Self(LoadLibraryExW(
                name,
                None,
                LOAD_LIBRARY_SEARCH_SYSTEM32,
            )?))
        }
    }
}

impl Drop for Library {
    fn drop(&mut self) {
        unsafe {
            let _ = FreeLibrary(self.0);
        }
    }
}

// These are the Windows SDK declarations. The COM interfaces provide their
// own methods through their vtables after the factory functions return.
macro_rules! function {
    ($library:expr, $name:literal $(, $arg:ty)*) => {{
        let address = GetProcAddress($library.0, s!($name)).ok_or(Error::Native)?;
        std::mem::transmute::<unsafe extern "system" fn() -> isize, unsafe extern "system" fn($($arg),*) -> HRESULT>(address)
    }};
}

pub(super) struct Runtime {
    _platform: Library,
    _readwrite: Library,
    shutdown: unsafe extern "system" fn() -> HRESULT,
    attributes: unsafe extern "system" fn(*mut Option<IMFAttributes>, u32) -> HRESULT,
    device_manager:
        unsafe extern "system" fn(*mut u32, *mut Option<IMFDXGIDeviceManager>) -> HRESULT,
    media_type: unsafe extern "system" fn(*mut Option<IMFMediaType>) -> HRESULT,
    file: unsafe extern "system" fn(
        MF_FILE_ACCESSMODE,
        MF_FILE_OPENMODE,
        MF_FILE_FLAGS,
        PCWSTR,
        *mut Option<IMFByteStream>,
    ) -> HRESULT,
    reader: unsafe extern "system" fn(
        *mut c_void,
        *mut c_void,
        *mut Option<IMFSourceReader>,
    ) -> HRESULT,
    writer: unsafe extern "system" fn(
        PCWSTR,
        *mut c_void,
        *mut c_void,
        *mut Option<IMFSinkWriter>,
    ) -> HRESULT,
    memory_buffer: unsafe extern "system" fn(u32, *mut Option<IMFMediaBuffer>) -> HRESULT,
    sample: unsafe extern "system" fn(*mut Option<IMFSample>) -> HRESULT,
}

impl Runtime {
    pub(super) fn new() -> Result<Self> {
        let platform = Library::load(w!("mfplat.dll"))?;
        let readwrite = Library::load(w!("mfreadwrite.dll"))?;
        // This guard is constructed and destroyed on the task's MTA thread.
        // Both modules stay loaded until after the last interface is released.
        unsafe {
            let startup = function!(platform, "MFStartup", u32, u32);
            let shutdown = function!(platform, "MFShutdown");
            let attributes = function!(
                platform,
                "MFCreateAttributes",
                *mut Option<IMFAttributes>,
                u32
            );
            let device_manager = function!(
                platform,
                "MFCreateDXGIDeviceManager",
                *mut u32,
                *mut Option<IMFDXGIDeviceManager>
            );
            let media_type = function!(platform, "MFCreateMediaType", *mut Option<IMFMediaType>);
            let file = function!(
                platform,
                "MFCreateFile",
                MF_FILE_ACCESSMODE,
                MF_FILE_OPENMODE,
                MF_FILE_FLAGS,
                PCWSTR,
                *mut Option<IMFByteStream>
            );
            let reader = function!(
                readwrite,
                "MFCreateSourceReaderFromByteStream",
                *mut c_void,
                *mut c_void,
                *mut Option<IMFSourceReader>
            );
            let writer = function!(
                readwrite,
                "MFCreateSinkWriterFromURL",
                PCWSTR,
                *mut c_void,
                *mut c_void,
                *mut Option<IMFSinkWriter>
            );
            let memory_buffer = function!(
                platform,
                "MFCreateMemoryBuffer",
                u32,
                *mut Option<IMFMediaBuffer>
            );
            let sample = function!(platform, "MFCreateSample", *mut Option<IMFSample>);

            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            if let Err(error) = startup(MF_VERSION, MFSTARTUP_FULL).ok() {
                CoUninitialize();
                return Err(error.into());
            }
            Ok(Self {
                _platform: platform,
                _readwrite: readwrite,
                shutdown,
                attributes,
                device_manager,
                media_type,
                file,
                reader,
                writer,
                memory_buffer,
                sample,
            })
        }
    }

    pub(super) fn attributes(&self, size: u32) -> Result<IMFAttributes> {
        let mut attributes = None;
        unsafe { (self.attributes)(&mut attributes, size).ok()? };
        attributes.ok_or(Error::Native)
    }

    pub(super) fn device_manager(&self, token: &mut u32) -> Result<IMFDXGIDeviceManager> {
        let mut manager = None;
        unsafe { (self.device_manager)(token, &mut manager).ok()? };
        manager.ok_or(Error::Native)
    }

    pub(super) fn media_type(&self) -> Result<IMFMediaType> {
        let mut media = None;
        unsafe { (self.media_type)(&mut media).ok()? };
        media.ok_or(Error::Native)
    }

    pub(super) fn open_file(&self, path: &[u16]) -> Result<IMFByteStream> {
        let mut file = None;
        unsafe {
            (self.file)(
                MF_ACCESSMODE_READ,
                MF_OPENMODE_FAIL_IF_NOT_EXIST,
                MF_FILEFLAGS_NONE,
                PCWSTR(path.as_ptr()),
                &mut file,
            )
            .ok()?;
        }
        file.ok_or(Error::Native)
    }

    pub(super) fn reader(
        &self,
        data: &IMFByteStream,
        options: &IMFAttributes,
    ) -> Result<IMFSourceReader> {
        let mut reader = None;
        unsafe { (self.reader)(data.as_raw(), options.as_raw(), &mut reader).ok()? };
        reader.ok_or(Error::Native)
    }

    pub(super) fn writer(&self, path: &[u16], options: &IMFAttributes) -> Result<IMFSinkWriter> {
        let mut writer = None;
        unsafe {
            (self.writer)(
                PCWSTR(path.as_ptr()),
                std::ptr::null_mut(),
                options.as_raw(),
                &mut writer,
            )
            .ok()?;
        }
        writer.ok_or(Error::Native)
    }

    pub(super) fn memory_buffer(&self, length: u32) -> Result<IMFMediaBuffer> {
        let mut buffer = None;
        unsafe { (self.memory_buffer)(length, &mut buffer).ok()? };
        buffer.ok_or(Error::Native)
    }

    pub(super) fn empty_sample(&self) -> Result<IMFSample> {
        let mut sample = None;
        unsafe { (self.sample)(&mut sample).ok()? };
        sample.ok_or(Error::Native)
    }
}

/// Source Reader seeks use signed 100 ns positions. Start before the target
/// when the caller needs the sample whose presentation window contains it.
pub(super) fn seek(reader: &IMFSourceReader, position_100ns: i64) -> Result<()> {
    let mut position = PROPVARIANT::default();
    unsafe {
        let value = &mut *position.Anonymous.Anonymous;
        value.vt = VT_I8;
        value.Anonymous.hVal = position_100ns;
        reader.SetCurrentPosition(&windows::core::GUID::zeroed(), &position)?;
    }
    Ok(())
}

impl Drop for Runtime {
    fn drop(&mut self) {
        unsafe {
            let _ = (self.shutdown)();
            CoUninitialize();
        }
    }
}
