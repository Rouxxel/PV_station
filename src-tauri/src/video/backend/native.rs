use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use super::mf::Runtime;
use serde::{Deserialize, Serialize};
use windows::core::{Interface, GUID};
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Multithread, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::Dxgi::IDXGIAdapter;
use windows::Win32::Media::MediaFoundation::*;

use super::{extension_is, probe_io, Error, Result};

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

/// Check declared container lengths without reading media payloads. Some readers
/// accept a truncated file and return all samples that precede the damage.
pub(super) fn check_container(path: &Path) -> Result<()> {
    let mut file = File::open(path).map_err(probe_io)?;
    let length = file.metadata().map_err(probe_io)?.len();
    if extension_is(path, "wav") {
        let mut header = [0; 12];
        file.read_exact(&mut header).map_err(probe_io)?;
        if &header[..4] != b"RIFF" || &header[8..] != b"WAVE" {
            return Err(Error::Unsupported);
        }
        let declared = u64::from(u32::from_le_bytes([
            header[4], header[5], header[6], header[7],
        ]));
        return if declared >= 4 && declared + 8 <= length {
            Ok(())
        } else {
            Err(Error::Corrupt)
        };
    }

    let mut offset = 0;
    let (mut movie, mut media) = (false, false);
    while offset < length {
        let mut size = [0; 4];
        let mut kind = [0; 4];
        file.read_exact(&mut size).map_err(probe_io)?;
        file.read_exact(&mut kind).map_err(probe_io)?;
        let (size, header) = match u32::from_be_bytes(size) {
            0 => (length - offset, 8),
            1 => {
                let mut extended = [0; 8];
                file.read_exact(&mut extended).map_err(probe_io)?;
                (u64::from_be_bytes(extended), 16)
            }
            size => (u64::from(size), 8),
        };
        if size < header || size > length - offset {
            return Err(Error::Corrupt);
        }
        movie |= &kind == b"moov" && size > header;
        media |= &kind == b"mdat" && size > header;
        offset += size;
        file.seek(SeekFrom::Start(offset)).map_err(probe_io)?;
    }
    if movie && media {
        Ok(())
    } else {
        Err(Error::Corrupt)
    }
}

pub(super) fn check_still_signature(path: &Path) -> Result<()> {
    let mut file = File::open(path).map_err(probe_io)?;
    let mut prefix = [0; 8];
    file.read_exact(&mut prefix).map_err(probe_io)?;
    let valid = if extension_is(path, "png") {
        prefix == *b"\x89PNG\r\n\x1a\n"
    } else {
        prefix.starts_with(&[0xff, 0xd8, 0xff])
    };
    if valid {
        Ok(())
    } else {
        Err(Error::Corrupt)
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Timing {
    count: u64,
    pub(super) first_100ns: i64,
    last_100ns: i64,
    pub(super) end_100ns: i64,
    pub(super) variable_cadence: bool,
}

impl Timing {
    fn record(&mut self, pts: i64, duration: i64) -> Result<()> {
        if duration < 0 || (self.count > 0 && pts < self.last_100ns) {
            return Err(Error::Unsupported);
        }
        if self.count == 0 {
            self.first_100ns = pts;
        }
        self.count += 1;
        self.last_100ns = pts;
        self.end_100ns = pts.checked_add(duration).ok_or(Error::Unsupported)?;
        Ok(())
    }
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Video {
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) frame_rate_numerator: u32,
    pub(super) frame_rate_denominator: u32,
    pub(super) rotation: u32,
    pub(super) timing: Timing,
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Audio {
    pub(super) channels: u32,
    pub(super) sample_rate: u32,
    pub(super) timing: Timing,
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    pub(super) hardware_decode: bool,
    pub(super) video: Option<Video>,
    pub(super) audio: Option<Audio>,
}

pub(super) fn reader_error(error: windows::core::Error) -> Error {
    match error.code() {
        MF_E_INVALID_FILE_FORMAT | MF_E_INVALID_FORMAT | MF_E_INVALID_STREAM_DATA => Error::Corrupt,
        MF_E_UNSUPPORTED_BYTESTREAM_TYPE | MF_E_INVALIDMEDIATYPE => Error::Unsupported,
        _ => error.into(),
    }
}

pub(super) struct Stream {
    pub(super) index: u32,
    pub(super) raw: IMFMediaType,
    output: Option<u32>,
    ended: bool,
    check_sample_interlace: bool,
    rotation: u32,
    initial_interval: Option<u64>,
    timing: Timing,
}

impl Stream {
    pub(super) fn open_video(runtime: &Runtime, reader: &IMFSourceReader) -> Result<Self> {
        Self::open(
            runtime,
            reader,
            MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
            &MFMediaType_Video,
            &MFVideoFormat_H264,
            &MFVideoFormat_NV12,
        )?
        .ok_or(Error::Unsupported)
    }

    pub(super) fn open(
        runtime: &Runtime,
        reader: &IMFSourceReader,
        index: u32,
        major: &GUID,
        source_subtype: &GUID,
        decoded_subtype: &GUID,
    ) -> Result<Option<Self>> {
        // The stream indices and attributes come from this source reader.
        unsafe {
            let native = match reader.GetNativeMediaType(index, 0) {
                Ok(native) => native,
                Err(error) if error.code() == MF_E_INVALIDSTREAMNUMBER => return Ok(None),
                Err(error) => return Err(error.into()),
            };
            if native.GetGUID(&MF_MT_SUBTYPE)? != *source_subtype {
                return Err(Error::Unsupported);
            }
            if *source_subtype == MFAudioFormat_PCM
                && native.GetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE)? != 16
            {
                return Err(Error::Unsupported);
            }
            // A decoding transform can drop presentation metadata from its output type.
            let rotation = native.GetUINT32(&MF_MT_VIDEO_ROTATION).ok();
            let decoded = media_type(runtime, major, decoded_subtype)?;
            reader
                .SetCurrentMediaType(index, None, &decoded)
                .map_err(reader_error)?;
            reader.SetStreamSelection(index, true)?;
            let raw = reader.GetCurrentMediaType(index)?;
            let mut check_sample_interlace = false;
            if *major == MFMediaType_Video {
                let interlace = raw.GetUINT32(&MF_MT_INTERLACE_MODE)?;
                check_sample_interlace =
                    interlace == MFVideoInterlace_MixedInterlaceOrProgressive.0 as u32;
                if !check_sample_interlace && interlace != MFVideoInterlace_Progressive.0 as u32 {
                    return Err(Error::Unsupported);
                }
            }
            let rotation =
                rotation.unwrap_or_else(|| raw.GetUINT32(&MF_MT_VIDEO_ROTATION).unwrap_or(0));
            Ok(Some(Self {
                index,
                raw,
                output: None,
                ended: false,
                check_sample_interlace,
                rotation,
                initial_interval: None,
                timing: Timing::default(),
            }))
        }
    }

    pub(super) fn video(&self) -> Result<Video> {
        // Packed attributes store dimensions and rational rates as two u32s.
        unsafe {
            let (width, height) = unpack(self.raw.GetUINT64(&MF_MT_FRAME_SIZE)?);
            let (frame_rate_numerator, frame_rate_denominator) =
                unpack(self.raw.GetUINT64(&MF_MT_FRAME_RATE)?);
            if width == 0
                || height == 0
                || width.max(height) > 3840
                || width.min(height) > 2160
                || frame_rate_numerator == 0
                || frame_rate_denominator == 0
                || !matches!(self.rotation, 0 | 90 | 180 | 270)
            {
                return Err(Error::Unsupported);
            }
            Ok(Video {
                width,
                height,
                frame_rate_numerator,
                frame_rate_denominator,
                rotation: self.rotation,
                timing: self.timing,
            })
        }
    }

    fn audio(&self) -> Result<Audio> {
        unsafe {
            Ok(Audio {
                channels: self.raw.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)?,
                sample_rate: self.raw.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND)?,
                timing: self.timing,
            })
        }
    }

    pub(super) fn check_video_sample(&self, sample: &IMFSample) -> Result<()> {
        // The H.264 decoder may advertise a mixed type and mark each decoded frame.
        if self.check_sample_interlace
            && unsafe { sample.GetUINT32(&MFSampleExtension_Interlaced).ok() } != Some(0)
        {
            return Err(Error::Unsupported);
        }
        Ok(())
    }

    fn read(
        &mut self,
        reader: &IMFSourceReader,
        writer: Option<&IMFSinkWriter>,
        require_gpu_surface: bool,
    ) -> Result<Option<i64>> {
        let mut flags = 0;
        let mut pts = 0;
        let mut sample = None;
        // ReadSample synchronously owns its outputs. They outlive WriteSample.
        unsafe {
            reader
                .ReadSample(
                    self.index,
                    0,
                    None,
                    Some(&mut flags),
                    Some(&mut pts),
                    Some(&mut sample),
                )
                .map_err(reader_error)?;
            if flags & MF_SOURCE_READERF_ERROR.0 as u32 != 0 {
                return Err(Error::Corrupt);
            }
            if flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32 != 0
                && self.timing.count != 0
            {
                return Err(Error::Unsupported);
            }
            if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                self.ended = true;
            }
            if let (Some(sink), Some(index)) = (writer, self.output) {
                if flags & MF_SOURCE_READERF_STREAMTICK.0 as u32 != 0 {
                    sink.SendStreamTick(index, pts)?;
                }
            }
            let Some(sample) = sample else {
                return Ok(None);
            };
            self.check_video_sample(&sample)?;
            if require_gpu_surface && self.timing.count == 0 {
                sample.GetBufferByIndex(0)?.cast::<IMFDXGIBuffer>()?;
            }
            let duration = sample.GetSampleDuration().unwrap_or(0);
            if self.timing.count > 0 {
                let interval = pts.abs_diff(self.timing.last_100ns);
                let initial = *self.initial_interval.get_or_insert(interval);
                // A constant cadence can round adjacent intervals by one 100 ns tick.
                self.timing.variable_cadence |= interval.abs_diff(initial) > 1;
            }
            self.timing.record(pts, duration)?;
            if let (Some(sink), Some(index)) = (writer, self.output) {
                sink.WriteSample(index, &sample)?;
            }
        }
        Ok(Some(pts))
    }
}

fn unpack(value: u64) -> (u32, u32) {
    ((value >> 32) as u32, value as u32)
}

pub(super) const fn pack(first: u32, second: u32) -> u64 {
    ((first as u64) << 32) | second as u64
}

pub(super) fn media_type(runtime: &Runtime, major: &GUID, subtype: &GUID) -> Result<IMFMediaType> {
    unsafe {
        let media = runtime.media_type()?;
        media.SetGUID(&MF_MT_MAJOR_TYPE, major)?;
        media.SetGUID(&MF_MT_SUBTYPE, subtype)?;
        Ok(media)
    }
}

fn d3d_manager(runtime: &Runtime) -> Result<IMFDXGIDeviceManager> {
    let mut device = None;
    let mut reset_token = 0;
    // Software/WARP devices are deliberately excluded from the accelerated attempt.
    unsafe {
        D3D11CreateDevice(
            None::<&IDXGIAdapter>,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )?;
        let device = device.ok_or(Error::Native)?;
        let protection = device.cast::<ID3D11Multithread>()?;
        let _ = protection.SetMultithreadProtected(true);
        let manager = runtime.device_manager(&mut reset_token)?;
        manager.ResetDevice(&device, reset_token)?;
        Ok(manager)
    }
}

pub(super) fn writer(
    runtime: &Runtime,
    path: &Path,
    video: &IMFMediaType,
    audio: Option<&IMFMediaType>,
    bitrate: u32,
) -> Result<(IMFSinkWriter, u32, Option<u32>)> {
    writer_with_audio_rate(runtime, path, video, audio, bitrate, 24_000)
}

pub(super) fn writer_with_audio_rate(
    runtime: &Runtime,
    path: &Path,
    video: &IMFMediaType,
    audio: Option<&IMFMediaType>,
    bitrate: u32,
    audio_bytes_per_second: u32,
) -> Result<(IMFSinkWriter, u32, Option<u32>)> {
    let path = wide(path);
    let options = runtime.attributes(3)?;
    // A fresh URL-only staging file lets the MP4 sink own its stream lifetime.
    unsafe {
        options.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 0)?;
        options.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1)?;
        options.SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4)?;
        let writer = runtime.writer(&path, &options)?;
        let h264 = media_type(runtime, &MFMediaType_Video, &MFVideoFormat_H264)?;
        for key in [MF_MT_FRAME_SIZE, MF_MT_FRAME_RATE, MF_MT_PIXEL_ASPECT_RATIO] {
            h264.SetUINT64(&key, video.GetUINT64(&key)?)?;
        }
        h264.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        h264.SetUINT32(&MF_MT_AVG_BITRATE, bitrate)?;
        for key in [
            MF_MT_VIDEO_NOMINAL_RANGE,
            MF_MT_YUV_MATRIX,
            MF_MT_VIDEO_PRIMARIES,
            MF_MT_TRANSFER_FUNCTION,
        ] {
            if let Ok(value) = video.GetUINT32(&key) {
                h264.SetUINT32(&key, value)?;
            }
        }
        let video_index = writer.AddStream(&h264)?;
        writer.SetInputMediaType(video_index, video, None::<&IMFAttributes>)?;
        let audio_index = audio
            .map(|pcm| -> Result<u32> {
                let aac = media_type(runtime, &MFMediaType_Audio, &MFAudioFormat_AAC)?;
                let channels = pcm.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)?;
                let rate = pcm.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND)?;
                if !matches!(channels, 1 | 2) || !matches!(rate, 44_100 | 48_000) {
                    return Err(Error::Unsupported);
                }
                aac.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, channels)?;
                aac.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, rate)?;
                aac.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
                aac.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, audio_bytes_per_second)?;
                aac.SetUINT32(&MF_MT_AAC_PAYLOAD_TYPE, 0)?;
                let index = writer.AddStream(&aac)?;
                writer.SetInputMediaType(index, pcm, None::<&IMFAttributes>)?;
                Ok(index)
            })
            .transpose()?;
        writer.BeginWriting()?;
        Ok((writer, video_index, audio_index))
    }
}

#[derive(Clone, Copy)]
pub(super) enum Decode {
    Software,
    Hardware,
    MissingHardware,
}

pub(super) fn open_reader(
    runtime: &Runtime,
    input: &Path,
    hardware: bool,
) -> Result<IMFSourceReader> {
    let options = runtime.attributes(3)?;
    let path = wide(input);
    // The reader receives a file-backed byte stream, with no URL resolver.
    unsafe {
        if hardware {
            let manager = d3d_manager(runtime)?;
            options.SetUnknown(&MF_SOURCE_READER_D3D_MANAGER, &manager)?;
        } else {
            options.SetUINT32(&MF_SOURCE_READER_DISABLE_DXVA, 1)?;
        }
        options.SetUINT32(
            &MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS,
            u32::from(hardware),
        )?;
        let file = runtime.open_file(&path)?;
        let reader = runtime.reader(&file, &options)?;
        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
        Ok(reader)
    }
}

pub(super) fn read_media(
    input: &Path,
    output: Option<(&Path, u32)>,
    decode: Decode,
    mut on_sample: impl FnMut(bool, i64),
) -> Result<Report> {
    let runtime = Runtime::new()?;
    let is_wav = extension_is(input, "wav");
    let hardware = !matches!(decode, Decode::Software) && !is_wav;
    if hardware && matches!(decode, Decode::MissingHardware) {
        return Err(Error::Native);
    }
    let reader = open_reader(&runtime, input, hardware)?;
    let mut video = if is_wav {
        None
    } else {
        Some(Stream::open_video(&runtime, &reader)?)
    };
    let mut audio = Stream::open(
        &runtime,
        &reader,
        MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32,
        &MFMediaType_Audio,
        if is_wav {
            &MFAudioFormat_PCM
        } else {
            &MFAudioFormat_AAC
        },
        &MFAudioFormat_PCM,
    )?;
    if is_wav && audio.is_none() {
        return Err(Error::Unsupported);
    }

    let sink = if let Some((path, bitrate)) = output {
        let video = video.as_mut().ok_or(Error::Unsupported)?;
        if video.video()?.rotation != 0 {
            return Err(Error::Unsupported);
        }
        let (sink, video_index, audio_index) = writer(
            &runtime,
            path,
            &video.raw,
            audio.as_ref().map(|stream| &stream.raw),
            bitrate,
        )?;
        video.output = Some(video_index);
        if let Some(audio) = &mut audio {
            audio.output = audio_index;
        }
        Some(sink)
    } else {
        if let Some(video) = &video {
            video.video()?;
        }
        None
    };

    loop {
        let unended_video = video.as_mut().filter(|stream| !stream.ended);
        let unended_audio = audio.as_mut().filter(|stream| !stream.ended);
        if let Some(video) = unended_video {
            if unended_audio
                .as_ref()
                .is_some_and(|audio| audio.timing.last_100ns < video.timing.last_100ns)
            {
                if let Some(audio) = unended_audio {
                    if let Some(pts) = audio.read(&reader, sink.as_ref(), false)? {
                        on_sample(false, pts);
                    }
                }
            } else if let Some(pts) = video.read(&reader, sink.as_ref(), hardware)? {
                on_sample(true, pts);
            }
        } else if let Some(audio) = unended_audio {
            if let Some(pts) = audio.read(&reader, sink.as_ref(), false)? {
                on_sample(false, pts);
            }
        } else {
            break;
        }
    }
    if video
        .iter()
        .chain(audio.iter())
        .any(|stream| stream.timing.count == 0)
    {
        return Err(Error::Unsupported);
    }
    if let Some(writer) = sink {
        // End-of-stream for a complete file is handled by Finalize. The app can
        // reap this helper if a codec or driver blocks inside this call.
        unsafe { writer.Finalize()? };
    }
    Ok(Report {
        hardware_decode: hardware,
        video: video.map(|stream| stream.video()).transpose()?,
        audio: audio.map(|stream| stream.audio()).transpose()?,
    })
}
