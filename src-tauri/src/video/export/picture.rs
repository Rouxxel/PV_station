use super::super::{Error, Result};

pub(super) struct Picture {
    width: usize,
    height: usize,
    rotation: u32,
    color: SourceColor,
}

pub(super) struct Canvas {
    pub width: usize,
    pub height: usize,
}

impl Canvas {
    pub(super) fn black(&self) -> Vec<u8> {
        let luma = self.width * self.height;
        let mut bytes = vec![128; luma * 3 / 2];
        bytes[..luma].fill(16);
        bytes
    }
}

struct SourceColor {
    range: u8,
    matrix: u8,
    transfer: u8,
}

const KR: f32 = 0.2126;
const KB: f32 = 0.0722;
const KG: f32 = 1.0 - KR - KB;

impl SourceColor {
    fn is_bt709(&self) -> bool {
        matches!(self.range, 0 | 2)
            && matches!(self.matrix, 0 | 1)
            && matches!(self.transfer, 0 | 5 | 11)
    }

    fn encode_bt709(&self, input: [u8; 3]) -> [f32; 3] {
        let range = self.range == 1;
        let y = (f32::from(input[0]) - if range { 0.0 } else { 16.0 })
            / if range { 255.0 } else { 219.0 };
        let chroma = if range { 255.0 } else { 224.0 };
        let u = (f32::from(input[1]) - 128.0) / chroma;
        let v = (f32::from(input[2]) - 128.0) / chroma;
        let (kr, kb) = match self.matrix {
            2 => (0.299, 0.114),
            3 => (0.212, 0.087),
            _ => (KR, KB),
        };
        let red = y + 2.0 * (1.0 - kr) * v;
        let blue = y + 2.0 * (1.0 - kb) * u;
        let green = (y - kr * red - kb * blue) / (1.0 - kr - kb);
        let [r, g, b] = [red, green, blue].map(|value| self.transfer(value));
        let y = KR * r + KG * g + KB * b;
        [
            16.0 + 219.0 * y,
            128.0 + 112.0 * (b - y) / (1.0 - KB),
            128.0 + 112.0 * (r - y) / (1.0 - KR),
        ]
    }

    fn transfer(&self, value: f32) -> f32 {
        let e = value.clamp(0.0, 1.0);
        let linear = match self.transfer {
            1 | 17 => e,
            2 => e.powf(1.8),
            3 => e * e,
            4 => e.powf(2.2),
            6 if e < 0.0912 => e / 4.0,
            6 => ((e + 0.1115) / 1.1115).powf(1.0 / 0.45),
            7 if e <= 0.04045 => e / 12.92,
            7 => ((e + 0.055) / 1.055).powf(2.4),
            8 => e.powf(2.8),
            _ => return e,
        };
        if linear < 0.018 {
            4.5 * linear
        } else {
            1.099 * linear.powf(0.45) - 0.099
        }
    }
}

impl Picture {
    pub(super) fn new(width: usize, height: usize, rotation: u32, color: [u8; 3]) -> Result<Self> {
        let [range, matrix, transfer] = color;
        if width < 2
            || height < 2
            || !width.is_multiple_of(2)
            || !height.is_multiple_of(2)
            || !matches!(rotation, 0 | 90 | 180 | 270)
            || !matches!(range, 0..=2)
            || !matches!(matrix, 0..=3)
            || !matches!(transfer, 0..=8 | 11 | 17)
        {
            return Err(Error::Unsupported);
        }
        Ok(Self {
            width,
            height,
            rotation,
            color: SourceColor {
                range,
                matrix,
                transfer,
            },
        })
    }

    fn source_pixel(&self, x: usize, y: usize) -> (usize, usize) {
        match self.rotation {
            90 => (y, self.height - 1 - x),
            180 => (self.width - 1 - x, self.height - 1 - y),
            270 => (self.width - 1 - y, x),
            _ => (x, y),
        }
    }

    pub(super) fn fit(&self, mut input: Vec<u8>, canvas: &Canvas) -> Vec<u8> {
        if self.rotation == 0
            && self.width == canvas.width
            && self.height == canvas.height
            && self.color.is_bt709()
        {
            // Preserve limited range even when the input carries superblack/superwhite.
            let (luma, chroma) = input.split_at_mut(self.width * self.height);
            luma.iter_mut()
                .for_each(|value| *value = (*value).clamp(16, 235));
            chroma
                .iter_mut()
                .for_each(|value| *value = (*value).clamp(16, 240));
            return input;
        }
        let (visible_width, visible_height) = if matches!(self.rotation, 90 | 270) {
            (self.height, self.width)
        } else {
            (self.width, self.height)
        };
        let (width, height) = if canvas.width * visible_height <= canvas.height * visible_width {
            (
                canvas.width,
                ((canvas.width * visible_height / visible_width) & !1).max(2),
            )
        } else {
            (
                ((canvas.height * visible_width / visible_height) & !1).max(2),
                canvas.height,
            )
        };
        let left = ((canvas.width - width) / 2) & !1;
        let top = ((canvas.height - height) / 2) & !1;
        let sample = |x, y| {
            let (sx, sy) =
                self.source_pixel(x * visible_width / width, y * visible_height / height);
            let luma = sy * self.width + sx;
            let chroma = self.width * self.height + sy / 2 * self.width + (sx & !1);
            [input[luma], input[chroma], input[chroma + 1]]
        };
        let mut output = canvas.black();
        let output_luma = canvas.width * canvas.height;
        for y in (0..height).step_by(2) {
            for x in (0..width).step_by(2) {
                let mut u = 0.0;
                let mut v = 0.0;
                for dy in 0..2 {
                    for dx in 0..2 {
                        let triplet = sample(x + dx, y + dy);
                        let [luma, cb, cr] = if self.color.is_bt709() {
                            triplet.map(f32::from)
                        } else {
                            self.color.encode_bt709(triplet)
                        };
                        let index = (top + y + dy) * canvas.width + left + x + dx;
                        output[index] = luma.round().clamp(16.0, 235.0) as u8;
                        u += cb;
                        v += cr;
                    }
                }
                let chroma = output_luma + (top + y) / 2 * canvas.width + left + x;
                output[chroma] = (u / 4.0).round().clamp(16.0, 240.0) as u8;
                output[chroma + 1] = (v / 4.0).round().clamp(16.0, 240.0) as u8;
            }
        }
        output
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_full_range_and_preserves_centered_black_padding() {
        let picture = Picture::new(4, 2, 0, [1, 1, 5]).unwrap();
        let canvas = Canvas {
            width: 4,
            height: 6,
        };
        let input = vec![0, 255, 0, 255, 255, 0, 255, 0, 128, 128, 128, 128];
        let frame = picture.fit(input, &canvas);
        assert_eq!(&frame[..8], &[16; 8]);
        assert_eq!(&frame[8..16], &[16, 235, 16, 235, 235, 16, 235, 16]);
        assert_eq!(
            &frame[16..],
            &[
                16, 16, 16, 16, 16, 16, 16, 16, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128,
                128, 128
            ]
        );
    }

    #[test]
    fn applies_clockwise_rotation_to_luma_and_chroma() {
        let picture = Picture::new(4, 2, 90, [2, 1, 5]).unwrap();
        let canvas = Canvas {
            width: 2,
            height: 4,
        };
        let frame = picture.fit(
            vec![20, 21, 22, 23, 24, 25, 26, 27, 34, 35, 36, 37],
            &canvas,
        );
        assert_eq!(frame, [24, 20, 25, 21, 26, 22, 27, 23, 34, 35, 36, 37]);
    }
}
