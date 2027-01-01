use windows::Win32::Media::MediaFoundation::*;

use super::super::mf::{seek, Runtime};
use super::super::native::{media_type, open_reader, reader_error, Stream};
use super::super::{Error, Result};
use super::{SourceTime, AUDIO_RATE, AUDIO_SAMPLES, TICKS};
use std::path::Path;

struct AudioPacket {
    pts: i64,
    samples: Vec<u8>,
}

pub(super) struct AudioSource {
    reader: IMFSourceReader,
    stream: Stream,
    channels: usize,
    rate: u32,
    packet: Option<AudioPacket>,
    ended: bool,
    last_start: Option<SourceTime>,
}

fn format(runtime: &Runtime) -> Result<IMFMediaType> {
    let pcm = media_type(runtime, &MFMediaType_Audio, &MFAudioFormat_PCM)?;
    unsafe {
        pcm.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2)?;
        pcm.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, AUDIO_RATE)?;
        pcm.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
        pcm.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 4)?;
        pcm.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, AUDIO_RATE * 4)?;
    }
    Ok(pcm)
}

impl AudioSource {
    pub(super) fn open(runtime: &Runtime, source: &Path) -> Result<Option<Self>> {
        let reader = open_reader(runtime, source, false)?;
        let Some(stream) = Stream::open(
            runtime,
            &reader,
            MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32,
            &MFMediaType_Audio,
            &MFAudioFormat_AAC,
            &MFAudioFormat_PCM,
        )?
        else {
            return Ok(None);
        };
        let channels = unsafe { stream.raw.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)? } as usize;
        let rate = unsafe { stream.raw.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND)? };
        let bits = unsafe { stream.raw.GetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE)? };
        let layout = unsafe { stream.raw.GetUINT32(&MF_MT_AUDIO_CHANNEL_MASK).unwrap_or(0) };
        if bits != 16
            || !(8_000..=192_000).contains(&rate)
            || !(matches!(channels, 1 | 2) || (channels == 6 && matches!(layout, 0x3f | 0x60f)))
        {
            return Err(Error::Unsupported);
        }
        Ok(Some(Self {
            reader,
            stream,
            channels,
            rate,
            packet: None,
            ended: false,
            last_start: None,
        }))
    }

    pub(super) fn output_format(runtime: &Runtime) -> Result<IMFMediaType> {
        format(runtime)
    }

    fn advance(&mut self) -> Result<()> {
        self.packet = None;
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
            if flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32 != 0 {
                let format = unsafe { self.reader.GetCurrentMediaType(self.stream.index)? };
                unsafe {
                    if format.GetGUID(&MF_MT_SUBTYPE)? != MFAudioFormat_PCM
                        || format.GetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE)? != 16
                        || format.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND)? != self.rate
                        || format.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)? as usize != self.channels
                        || format.GetUINT32(&MF_MT_AUDIO_CHANNEL_MASK).ok()
                            != self.stream.raw.GetUINT32(&MF_MT_AUDIO_CHANNEL_MASK).ok()
                    {
                        return Err(Error::Unsupported);
                    }
                }
            }
            self.ended = flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0;
            let Some(sample) = sample else {
                continue;
            };
            let data = unsafe {
                let buffer = sample.ConvertToContiguousBuffer()?;
                let mut ptr = std::ptr::null_mut();
                let mut len = 0;
                buffer.Lock(&mut ptr, None, Some(&mut len))?;
                let copied = if ptr.is_null() || len == 0 {
                    Vec::new()
                } else {
                    std::slice::from_raw_parts(ptr, len as usize).to_vec()
                };
                buffer.Unlock()?;
                copied
            };
            if data.len() % (self.channels * 2) != 0 {
                return Err(Error::Corrupt);
            }
            if !data.is_empty() {
                self.packet = Some(AudioPacket { pts, samples: data });
                break;
            }
        }
        Ok(())
    }

    fn seek(&mut self, position: i64) -> Result<()> {
        seek(&self.reader, position)?;
        self.packet = None;
        self.ended = false;
        Ok(())
    }

    pub(super) fn render(&mut self, start: SourceTime, output: &mut [u8]) -> Result<()> {
        let units = i128::from(AUDIO_RATE);
        let ticks = i128::from(TICKS);
        // Snap the edit to the nearest output audio sample while keeping video on its exact
        // frame time base. All subsequent frame boundaries are an exact 1,600 samples apart.
        let sample = (start.numerator * units + start.denominator * ticks / 2)
            .div_euclid(start.denominator * ticks);
        if let Some(position) = start.seek_position(self.last_start) {
            if position > 0 && self.seek(position).is_ok() {
                self.advance()?;
                if self
                    .packet
                    .as_ref()
                    .is_none_or(|packet| start.before(packet.pts))
                {
                    self.seek(0)?;
                }
            } else {
                self.seek(0)?;
            }
        }
        self.last_start = Some(start);
        debug_assert_eq!(output.len(), AUDIO_SAMPLES * 4);
        for (index, bytes) in output.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let offset = sample + index as i128;
            let [left, right] = self.stereo_at(offset)?;
            bytes[..2].copy_from_slice(&left.to_le_bytes());
            bytes[2..].copy_from_slice(&right.to_le_bytes());
        }
        Ok(())
    }

    fn stereo_at(&mut self, index: i128) -> Result<[i16; 2]> {
        let units = i128::from(AUDIO_RATE) * i128::from(TICKS);
        loop {
            if self.packet.is_none() {
                self.advance()?;
            }
            let Some(packet) = &self.packet else {
                return Ok([0; 2]);
            };
            // Media Foundation timestamps are rounded to 100 ns. Quantize the
            // packet start to the source PCM sample grid before interpolating.
            let rate = i128::from(self.rate);
            let start = (i128::from(packet.pts) * rate + i128::from(TICKS) / 2)
                .div_euclid(i128::from(TICKS));
            let position = index * rate * i128::from(TICKS) - start * units;
            if position < 0 {
                return Ok([0; 2]);
            }
            let frames = packet.samples.len() / (self.channels * 2);
            let frame = position / units;
            if frame >= frames as i128 {
                self.packet = None;
                continue;
            }
            let fraction = (position % units) as f32 / units as f32;
            let a = mix_stereo(&packet.samples, frame as usize, self.channels);
            let b = mix_stereo(
                &packet.samples,
                (frame as usize + 1).min(frames - 1),
                self.channels,
            );
            return Ok([0, 1].map(|channel| {
                (a[channel] + fraction * (b[channel] - a[channel]))
                    .round()
                    .clamp(f32::from(i16::MIN), f32::from(i16::MAX)) as i16
            }));
        }
    }
}

fn mix_stereo(samples: &[u8], frame: usize, channels: usize) -> [f32; 2] {
    let read = |channel| {
        let byte = (frame * channels + channel) * 2;
        f32::from(i16::from_le_bytes([samples[byte], samples[byte + 1]]))
    };
    match channels {
        1 => [read(0); 2],
        2 => [read(0), read(1)],
        _ => {
            let surround = std::f32::consts::FRAC_1_SQRT_2;
            let headroom = 1.0 + 2.0 * surround;
            // Channel order follows the Windows 5.1 mask. The LFE channel is not
            // folded into the full-range stereo channels.
            let center = read(2) * surround;
            [
                (read(0) + center + read(4) * surround) / headroom,
                (read(1) + center + read(5) * surround) / headroom,
            ]
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_mono_and_keeps_surround_mix_inside_sample_range() {
        let pack = |samples: &[i16]| {
            samples
                .iter()
                .flat_map(|sample| sample.to_le_bytes())
                .collect::<Vec<_>>()
        };
        assert_eq!(mix_stereo(&pack(&[-500]), 0, 1), [-500.0, -500.0]);
        let stereo = mix_stereo(&pack(&[32760, 32760, 32760, 0, 32760, 32760]), 0, 6);
        assert!(stereo
            .iter()
            .all(|value| (32759.0..=32761.0).contains(value)));
        let stereo = mix_stereo(&pack(&[0, 0, 0, 0, 20000, 0]), 0, 6);
        assert!(stereo[0] > 0.0);
        assert_eq!(stereo[1], 0.0);
    }
}
