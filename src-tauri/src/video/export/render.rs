use std::path::Path;
use windows::Win32::Media::MediaFoundation::*;

use super::super::mf::{seek, Runtime};
use super::super::native::{
    check_container, media_type, open_reader, pack, reader_error, writer_with_audio_rate, Stream,
};
use super::super::preview::frame::{color_attribute, packed_nv12};
use super::super::{Error, Result};
use super::audio::AudioSource;
use super::picture::{Canvas, Picture};
use super::{frame_time, Plan, Quality, SourceTime, AUDIO_SAMPLES, FPS};

struct Frame {
    pts: i64,
    end: i64,
    sample: IMFSample,
}

enum Presentation {
    Frame(Frame),
    Gap(i64),
}

impl Presentation {
    fn pts(&self) -> i64 {
        match self {
            Self::Frame(frame) => frame.pts,
            Self::Gap(pts) => *pts,
        }
    }
}

struct VideoSource {
    reader: IMFSourceReader,
    stream: Stream,
    picture: Picture,
    width: usize,
    height: usize,
    current: Option<Frame>,
    next: Option<Presentation>,
    pixels: Option<Vec<u8>>,
    last_pts: Option<i64>,
    last_request: Option<SourceTime>,
    ended: bool,
}

impl VideoSource {
    fn open(runtime: &Runtime, path: &Path) -> Result<Self> {
        let reader = open_reader(runtime, path, false)?;
        let stream = Stream::open_video(runtime, &reader)?;
        let video = stream.video()?;
        let native = unsafe { reader.GetNativeMediaType(stream.index, 0)? };
        let color = [
            color_attribute(&native, &stream.raw, &MF_MT_VIDEO_NOMINAL_RANGE)?,
            color_attribute(&native, &stream.raw, &MF_MT_YUV_MATRIX)?,
            color_attribute(&native, &stream.raw, &MF_MT_TRANSFER_FUNCTION)?,
        ];
        let width = video.width as usize;
        let height = video.height as usize;
        let picture = Picture::new(width, height, video.rotation, color)?;
        Ok(Self {
            reader,
            stream,
            picture,
            width,
            height,
            current: None,
            next: None,
            pixels: None,
            last_pts: None,
            last_request: None,
            ended: false,
        })
    }

    fn read_next(&mut self) -> Result<()> {
        while !self.ended {
            let mut flags = 0;
            let mut pts = 0;
            let mut sample = None;
            unsafe {
                self.reader
                    .ReadSample(
                        self.stream.index,
                        0,
                        None,
                        Some(&mut flags),
                        Some(&mut pts),
                        Some(&mut sample),
                    )
                    .map_err(reader_error)?;
            }
            if flags & MF_SOURCE_READERF_ERROR.0 as u32 != 0 {
                return Err(Error::Corrupt);
            }
            if self.last_pts.is_some()
                && flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32 != 0
            {
                return Err(Error::Unsupported);
            }
            self.ended = flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0;
            if let Some(sample) = sample {
                self.stream.check_video_sample(&sample)?;
                let duration = unsafe { sample.GetSampleDuration().unwrap_or(0) };
                let end = pts.checked_add(duration).ok_or(Error::Corrupt)?;
                if duration < 0 || self.last_pts.is_some_and(|previous| pts < previous) {
                    return Err(Error::Corrupt);
                }
                self.last_pts = Some(pts);
                self.next = Some(Presentation::Frame(Frame { pts, end, sample }));
                break;
            }
            if flags & MF_SOURCE_READERF_STREAMTICK.0 as u32 != 0 {
                self.next = Some(Presentation::Gap(pts));
                break;
            }
        }
        Ok(())
    }

    fn seek(&mut self, position: i64) -> Result<()> {
        seek(&self.reader, position)?;
        self.next = None;
        self.current = None;
        self.pixels = None;
        self.last_pts = None;
        self.ended = false;
        Ok(())
    }

    fn render(&mut self, time: SourceTime, canvas: &Canvas) -> Result<Option<&[u8]>> {
        // Keep decoding sequentially within an edit. Large jumps start with
        // preroll so trims near the end of long files can make progress quickly.
        if let Some(position) = time.seek_position(self.last_request) {
            if position > 0 && self.seek(position).is_ok() {
                self.read_next()?;
                if self
                    .next
                    .as_ref()
                    .is_none_or(|next| time.before(next.pts()))
                {
                    self.seek(0)?;
                }
            } else {
                self.seek(0)?;
            }
        }
        self.last_request = Some(time);
        if self.next.is_none() {
            self.read_next()?;
        }
        while self
            .next
            .as_ref()
            .is_some_and(|next| !time.before_picture(next.pts()))
        {
            self.pixels = None;
            self.current = match self.next.take() {
                Some(Presentation::Frame(frame)) => Some(frame),
                _ => None,
            };
            self.read_next()?;
        }
        let Some(frame) = self.current.as_ref().filter(|frame| time.before(frame.end)) else {
            return Ok(None);
        };
        if self.pixels.is_none() {
            let bytes = packed_nv12(&frame.sample, &self.stream.raw, self.width, self.height)?;
            self.pixels = Some(self.picture.fit(bytes, canvas));
        }
        Ok(self.pixels.as_deref())
    }
}

pub(super) fn verify_smoke_signal(path: &Path) -> Result<()> {
    let runtime = Runtime::new()?;
    let mut video = VideoSource::open(&runtime, path)?;
    let mut audio = AudioSource::open(&runtime, path)?.ok_or(Error::Native)?;
    let canvas = Canvas {
        width: 192,
        height: 108,
    };
    let mut pcm = vec![0; AUDIO_SAMPLES * 4];

    for frame in 0..24 {
        let timestamp = SourceTime {
            numerator: i128::from(frame_time(frame)),
            denominator: 1,
        };
        let pixels = video.render(timestamp, &canvas)?.ok_or(Error::Native)?;
        let visible = pixels[..canvas.width * canvas.height]
            .iter()
            .any(|&luma| luma > 100);
        if visible != ((3..12).contains(&frame) || (15..24).contains(&frame)) {
            return Err(Error::Native);
        }
        if matches!(frame, 1 | 7 | 13 | 19) {
            audio.render(timestamp, &mut pcm)?;
            let audible = pcm
                .as_chunks::<2>()
                .0
                .iter()
                .any(|sample| i16::from_le_bytes(*sample).unsigned_abs() > 3_000);
            if audible != matches!(frame, 7 | 19) {
                return Err(Error::Native);
            }
        }
    }
    Ok(())
}

fn output_video(runtime: &Runtime, plan: &Plan) -> Result<IMFMediaType> {
    let video = media_type(runtime, &MFMediaType_Video, &MFVideoFormat_NV12)?;
    unsafe {
        video.SetUINT64(&MF_MT_FRAME_SIZE, pack(plan.width, plan.height))?;
        video.SetUINT64(&MF_MT_FRAME_RATE, pack(FPS, 1))?;
        video.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1))?;
        video.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        video.SetUINT32(&MF_MT_DEFAULT_STRIDE, plan.width)?;
        video.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32)?;
        video.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32)?;
        video.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32)?;
        video.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32)?;
    }
    Ok(video)
}

pub(super) fn sample(runtime: &Runtime, data: &[u8], pts: i64, duration: i64) -> Result<IMFSample> {
    let length = u32::try_from(data.len()).map_err(|_| Error::Native)?;
    unsafe {
        let buffer = runtime.memory_buffer(length)?;
        let mut bytes = std::ptr::null_mut();
        buffer.Lock(&mut bytes, None, None)?;
        std::ptr::copy_nonoverlapping(data.as_ptr(), bytes, data.len());
        buffer.Unlock()?;
        buffer.SetCurrentLength(length)?;
        let sample = runtime.empty_sample()?;
        sample.AddBuffer(&buffer)?;
        sample.SetSampleTime(pts)?;
        sample.SetSampleDuration(duration)?;
        Ok(sample)
    }
}

pub(super) fn encode(
    plan: &Plan,
    quality: Quality,
    output: &Path,
    mut progress: impl FnMut(u32) -> Result<()>,
) -> Result<()> {
    let input = Path::new(&plan.source_path);
    check_container(input)?;
    let canvas = Canvas {
        width: plan.width as usize,
        height: plan.height as usize,
    };
    let runtime = Runtime::new()?;
    let mut video = VideoSource::open(&runtime, input)?;
    let mut audio = AudioSource::open(&runtime, input)?;
    let raw_audio = audio
        .as_ref()
        .map(|_| AudioSource::output_format(&runtime))
        .transpose()?;
    let raw_video = output_video(&runtime, plan)?;
    let (writer, video_index, audio_index) = writer_with_audio_rate(
        &runtime,
        output,
        &raw_video,
        raw_audio.as_ref(),
        quality.video_rate(plan.width, plan.height),
        quality.audio_rate(),
    )?;
    let mut spans = plan.spans.iter().peekable();
    let black = canvas.black();
    let mut pcm = vec![0; AUDIO_SAMPLES * 4];
    progress(0)?;
    for frame in 0..plan.frame_count {
        while spans.peek().is_some_and(|span| frame >= span.end_frame) {
            spans.next();
        }
        let source = spans
            .peek()
            .filter(|span| frame >= span.start_frame)
            .map(|span| span.at(frame));
        let time = frame_time(frame);
        let duration = frame_time(frame + 1) - time;
        let pixels = match source {
            Some(source) => video.render(source, &canvas)?.unwrap_or(&black),
            None => &black,
        };
        unsafe { writer.WriteSample(video_index, &sample(&runtime, pixels, time, duration)?)? };
        if let (Some(audio), Some(index)) = (&mut audio, audio_index) {
            if let Some(source) = source {
                audio.render(source, &mut pcm)?;
            } else {
                pcm.fill(0);
            }
            unsafe { writer.WriteSample(index, &sample(&runtime, &pcm, time, duration)?)? };
        }
        progress(frame + 1)?;
    }
    unsafe { writer.Finalize()? };
    Ok(())
}
