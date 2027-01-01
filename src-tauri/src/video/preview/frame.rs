use std::path::Path;

use windows::core::{Interface, GUID};
use windows::Win32::Media::MediaFoundation::*;

use super::super::mf::{seek, Runtime};
use super::super::native::{open_reader, reader_error, Stream, Video};
use super::{Error, Result, Tick};

const SEEK_PREROLL_100NS: i64 = 10_000_000;
const MAX_EDGE: usize = 768;
const HEADER_BYTES: usize = 32;
pub(super) const MAX_BYTES: usize = HEADER_BYTES + MAX_EDGE * MAX_EDGE * 3 / 2;

struct Sample {
    start: i64,
    end: i64,
    data: IMFSample,
}

impl Sample {
    fn covers(&self, tick: Tick) -> bool {
        !tick.precedes(self.start) && tick.precedes(self.end)
    }
}

fn read_covering_sample(
    reader: &IMFSourceReader,
    video: &Stream,
    tick: Tick,
) -> Result<(Option<Sample>, bool)> {
    let mut candidate: Option<Sample> = None;
    let mut has_preroll = false;
    let mut last_start = None;
    loop {
        let mut flags = 0;
        let mut start = 0;
        let mut sample = None;
        unsafe {
            reader
                .ReadSample(
                    video.index,
                    0,
                    None,
                    Some(&mut flags),
                    Some(&mut start),
                    Some(&mut sample),
                )
                .map_err(reader_error)?;
        }
        if flags & MF_SOURCE_READERF_ERROR.0 as u32 != 0 {
            return Err(Error::Corrupt);
        }
        if last_start.is_some() && flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32 != 0 {
            return Err(Error::Unsupported);
        }
        let stream_tick = flags & MF_SOURCE_READERF_STREAMTICK.0 as u32 != 0;
        if stream_tick || sample.is_some() {
            if let Some(previous) = &mut candidate {
                previous.end = previous.end.min(start);
            }
            if tick.precedes(start) {
                break;
            }
            has_preroll = true;
            candidate = None;
        }
        if let Some(data) = sample {
            if last_start.is_some_and(|last| last > start) {
                return Err(Error::Corrupt);
            }
            last_start = Some(start);
            video.check_video_sample(&data)?;
            let duration = unsafe { data.GetSampleDuration().unwrap_or(0) };
            let end = start.checked_add(duration).ok_or(Error::Corrupt)?;
            if duration < 0 {
                return Err(Error::Corrupt);
            }
            candidate = Some(Sample { start, end, data });
        }
        if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
            break;
        }
    }
    Ok((candidate.filter(|sample| sample.covers(tick)), has_preroll))
}

pub(in super::super) fn packed_nv12(
    sample: &IMFSample,
    media: &IMFMediaType,
    width: usize,
    height: usize,
) -> Result<Vec<u8>> {
    // With an IMF2DBuffer, Media Foundation packs rows and planes for us.
    // Its plain-memory fallback uses the negotiated stride, which may exceed the visible width.
    unsafe {
        let buffer = sample.ConvertToContiguousBuffer()?;
        if let Ok(surface) = buffer.cast::<IMF2DBuffer>() {
            let visible_luma = width * height;
            let padded_luma = width * height.next_multiple_of(16);
            let length = surface.GetContiguousLength()? as usize;
            let surface_luma = if length == visible_luma * 3 / 2 {
                visible_luma
            } else if length == padded_luma * 3 / 2 {
                // H.264 can retain padded macroblock rows below the visible picture.
                padded_luma
            } else {
                return Err(Error::Unsupported);
            };
            let mut bytes = vec![0; length];
            surface.ContiguousCopyTo(&mut bytes)?;
            if surface_luma != visible_luma {
                // UV starts after the coded luma plane, including its padding.
                bytes.copy_within(surface_luma..surface_luma + visible_luma / 2, visible_luma);
                bytes.truncate(visible_luma * 3 / 2);
            }
            return Ok(bytes);
        }
        let stride = media
            .GetUINT32(&MF_MT_DEFAULT_STRIDE)
            .unwrap_or(width as u32) as usize;
        let mut ptr = std::ptr::null_mut();
        let mut length = 0;
        buffer.Lock(&mut ptr, None, Some(&mut length))?;
        let rows = height + height / 2;
        let required = stride.checked_mul(rows).ok_or(Error::Corrupt);
        let pixels =
            if !ptr.is_null() && stride >= width && required.is_ok_and(|n| n <= length as usize) {
                let data = std::slice::from_raw_parts(ptr, length as usize);
                let mut bytes = Vec::with_capacity(width * rows);
                for row in data.chunks_exact(stride).take(rows) {
                    bytes.extend_from_slice(&row[..width]);
                }
                Ok(bytes)
            } else {
                Err(Error::Corrupt)
            };
        buffer.Unlock()?;
        pixels
    }
}

fn reduced_nv12(input: &[u8], width: usize, height: usize, out_w: usize, out_h: usize) -> Vec<u8> {
    if width == out_w && height == out_h {
        return input.to_vec();
    }
    let luma_len = width * height;
    let mut pixels = Vec::with_capacity(out_w * out_h * 3 / 2);
    for y in 0..out_h {
        let offset = y * height / out_h * width;
        for x in 0..out_w {
            pixels.push(input[offset + x * width / out_w]);
        }
    }
    for y in 0..out_h / 2 {
        let offset = luma_len + y * height / out_h * width;
        for x in 0..out_w / 2 {
            let uv = offset + (x * width / out_w) * 2;
            pixels.extend_from_slice(&input[uv..uv + 2]);
        }
    }
    pixels
}

pub(in super::super) fn color_attribute(
    native: &IMFMediaType,
    raw: &IMFMediaType,
    key: &GUID,
) -> Result<u8> {
    let value = unsafe {
        native
            .GetUINT32(key)
            .ok()
            .filter(|&value| value != 0)
            .unwrap_or_else(|| raw.GetUINT32(key).unwrap_or(0))
    };
    u8::try_from(value).map_err(|_| Error::Unsupported)
}

fn encode_sample(
    sample: &Sample,
    video: &Video,
    native: &IMFMediaType,
    raw: &IMFMediaType,
) -> Result<Vec<u8>> {
    let width = video.width as usize;
    let height = video.height as usize;
    if !width.is_multiple_of(2) || !height.is_multiple_of(2) {
        return Err(Error::Unsupported);
    }
    let long_edge = width.max(height);
    let reduced_edge = |edge| {
        if long_edge <= MAX_EDGE {
            edge
        } else {
            usize::max(2, (edge * MAX_EDGE / long_edge) & !1)
        }
    };
    let out_w = reduced_edge(width);
    let out_h = reduced_edge(height);
    let range = color_attribute(native, raw, &MF_MT_VIDEO_NOMINAL_RANGE)?;
    let matrix = color_attribute(native, raw, &MF_MT_YUV_MATRIX)?;
    let transfer = color_attribute(native, raw, &MF_MT_TRANSFER_FUNCTION)?;
    let mut bytes = Vec::with_capacity(HEADER_BYTES + out_w * out_h * 3 / 2);
    // Fixed little-endian header, followed by tightly packed NV12. An empty
    // response represents a presentation gap. Rotation is the stored display rotation.
    bytes.extend(sample.start.to_le_bytes());
    bytes.extend(sample.end.to_le_bytes());
    for value in [out_w, out_h, width, height, video.rotation as usize] {
        bytes.extend((value as u16).to_le_bytes());
    }
    bytes.extend([range, matrix, transfer, 0, 0, 0]);
    let pixels = packed_nv12(&sample.data, raw, width, height)?;
    bytes.extend(reduced_nv12(&pixels, width, height, out_w, out_h));
    Ok(bytes)
}

pub(super) fn decode(path: &Path, tick: Tick) -> Result<Vec<u8>> {
    let runtime = Runtime::new()?;
    let reader = open_reader(&runtime, path, false)?;
    let stream = Stream::open_video(&runtime, &reader)?;
    let video = stream.video()?;
    let native = unsafe { reader.GetNativeMediaType(stream.index, 0)? };
    // The MF seek API takes integer ticks and can discard samples preceding
    // its nominal position. Request preroll and compare exact rational ticks
    // against the decoded presentation windows before copying any pixels.
    let seek_to = tick
        .numerator
        .div_euclid(tick.denominator)
        .saturating_sub(SEEK_PREROLL_100NS);
    let positioned = seek_to > 0 && seek(&reader, seek_to).is_ok();
    let (mut sample, has_preroll) = read_covering_sample(&reader, &stream, tick)?;
    if positioned && !has_preroll {
        seek(&reader, 0)?;
        (sample, _) = read_covering_sample(&reader, &stream, tick)?;
    }
    sample.map_or_else(
        || Ok(Vec::new()),
        |sample| encode_sample(&sample, &video, &native, &stream.raw),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_visible_nv12_from_a_macroblock_padded_surface() {
        let runtime = Runtime::new().unwrap();
        let media = runtime.media_type().unwrap();
        let width = 1920usize;
        let height = 1080usize;
        let coded_height = 1088usize;
        let visible_luma = width * height;
        let coded_luma = width * coded_height;
        let mut surface_pixels = vec![54; coded_luma * 3 / 2];
        surface_pixels[..visible_luma].fill(23);
        surface_pixels[coded_luma..coded_luma + visible_luma / 2].fill(147);

        // Match the surface layout emitted by the Windows H.264 decoder.
        let sample = unsafe {
            let buffer = MFCreate2DMediaBuffer(
                width as u32,
                coded_height as u32,
                MFVideoFormat_NV12.data1,
                false,
            )
            .unwrap();
            let surface = buffer.cast::<IMF2DBuffer>().unwrap();
            assert_eq!(
                surface.GetContiguousLength().unwrap() as usize,
                surface_pixels.len()
            );
            surface.ContiguousCopyFrom(&surface_pixels).unwrap();
            let sample = runtime.empty_sample().unwrap();
            sample.AddBuffer(&buffer).unwrap();
            sample
        };
        let pixels = packed_nv12(&sample, &media, width, height).unwrap();
        assert_eq!(pixels.len(), visible_luma * 3 / 2);
        assert!(pixels[..visible_luma].iter().all(|&value| value == 23));
        assert!(pixels[visible_luma..].iter().all(|&value| value == 147));
    }
}
