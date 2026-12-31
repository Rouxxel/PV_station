/** 8-bit SDR Y′CbCr decoded into the linear Rec.709 working space. */
export interface VideoColor {
  readonly range: 'full' | 'limited';
  readonly matrix: 'bt709' | 'bt601' | 'smpte240m';
  readonly transfer: 'bt709' | 'srgb' | 'smpte240m' | 'linear' | 1.8 | 2 | 2.2 | 2.8;
}

const MATRIX = {
  bt709: [0.2126, 0.0722],
  bt601: [0.299, 0.114],
  smpte240m: [0.212, 0.087],
} as const;

const clamp = (value: number) => Math.max(0, Math.min(1, value));

function inverseTransfer(value: number, transfer: VideoColor['transfer']): number {
  const e = clamp(value);
  switch (transfer) {
    case 'linear':
      return e;
    case 'srgb':
      return e <= 0.04045 ? e / 12.92 : ((e + 0.055) / 1.055) ** 2.4;
    case 'bt709':
      return e < 0.081 ? e / 4.5 : ((e + 0.099) / 1.099) ** (1 / 0.45);
    case 'smpte240m':
      return e < 0.0912 ? e / 4 : ((e + 0.1115) / 1.1115) ** (1 / 0.45);
    default:
      return e ** transfer;
  }
}

export function linearToSrgb(value: number): number {
  const linear = clamp(value);
  return linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
}

function ycbcrTransform(color: VideoColor, convert: (encoded: number) => number) {
  const [kr, kb] = MATRIX[color.matrix];
  const kg = 1 - kr - kb;
  const limited = color.range === 'limited';
  const yOffset = limited ? 16 : 0;
  const yScale = 1 / (limited ? 219 : 255);
  const chromaScale = 1 / (limited ? 224 : 255);
  const redV = 2 * (1 - kr) * chromaScale;
  const blueU = 2 * (1 - kb) * chromaScale;
  const greenU = (-kb * blueU) / kg;
  const greenV = (-kr * redV) / kg;
  return (luma: number, cb: number, cr: number): [number, number, number] => {
    const y = (luma - yOffset) * yScale;
    const u = cb - 128;
    const v = cr - 128;
    return [convert(y + redV * v), convert(y + greenU * u + greenV * v), convert(y + blueU * u)];
  };
}

/** Decode a source triplet before any display or grading transform. */
export function ycbcrToLinear(y: number, cb: number, cr: number, color: VideoColor) {
  return ycbcrTransform(color, (encoded) => inverseTransfer(encoded, color.transfer))(y, cb, cr);
}

/** Translate Media Foundation attributes. Unspecified video defaults to limited Rec.709. */
export function videoColorFromMediaFoundation(
  range: number,
  matrix: number,
  transfer: number,
): VideoColor {
  const ranges: Partial<Record<number, VideoColor['range']>> = {
    0: 'limited',
    1: 'full',
    2: 'limited',
  };
  const matrices: Partial<Record<number, VideoColor['matrix']>> = {
    0: 'bt709',
    1: 'bt709',
    2: 'bt601',
    3: 'smpte240m',
  };
  const transfers: Partial<Record<number, VideoColor['transfer']>> = {
    0: 'bt709',
    1: 'linear',
    2: 1.8,
    3: 2,
    4: 2.2,
    5: 'bt709',
    6: 'smpte240m',
    7: 'srgb',
    8: 2.8,
    11: 'bt709',
    17: 'linear',
  };
  const nominalRange = ranges[range];
  const coefficients = matrices[matrix];
  const curve = transfers[transfer];
  if (!nominalRange || !coefficients || !curve) {
    throw new Error('This video uses unsupported color metadata.');
  }
  return { range: nominalRange, matrix: coefficients, transfer: curve };
}

/** Convert a size-capped, tightly packed NV12 preview buffer into sRGB pixels. */
export function nv12ToSrgb(
  input: Uint8Array,
  width: number,
  height: number,
  color: VideoColor,
): Uint8ClampedArray<ArrayBuffer> {
  const pixels = width * height;
  const rgba = new Uint8ClampedArray(pixels * 4);
  // Interpolate a curve table so an off-thread decode only leaves bounded pixel work for the UI.
  const entries = 4096;
  const curve = new Float32Array(entries + 1);
  for (let i = 0; i <= entries; i++) {
    curve[i] = 255 * linearToSrgb(inverseTransfer(i / entries, color.transfer));
  }
  const toDisplay = ycbcrTransform(color, (encoded) => {
    const index = clamp(encoded) * entries;
    const low = Math.floor(index);
    const a = curve[low]!;
    return low === entries ? a : a + (curve[low + 1]! - a) * (index - low);
  });
  for (let row = 0; row < height; row++) {
    const lumaRow = row * width;
    const chromaRow = pixels + Math.floor(row / 2) * width;
    for (let x = 0; x < width; x++) {
      const luma = lumaRow + x;
      const uv = chromaRow + (x & ~1);
      const [r, g, b] = toDisplay(input[luma]!, input[uv]!, input[uv + 1]!);
      const dest = luma * 4;
      rgba[dest] = r;
      rgba[dest + 1] = g;
      rgba[dest + 2] = b;
      rgba[dest + 3] = 255;
    }
  }
  return rgba;
}
