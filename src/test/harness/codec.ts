// Codec and native-bridge probes for e2e/gpu/codec.spec.ts. Every function takes and returns
// plain data so it can be called through page.evaluate.

import {
  ImageCodecError,
  decodeImage,
  encodeJpeg,
  encodePng,
  type DecodedImage,
} from '../../io/imageCodec.ts';
import {
  NativeError,
  isNative,
  listDir,
  readFile,
  removeFile,
  resetVirtualFileSystem,
  writeFileAtomic,
} from '../../io/native.ts';
import { getJpegPpi, getPngPpi, setJpegPpi, setPngPpi } from '../../io/ppiMetadata.ts';

export interface PlainImage {
  width: number;
  height: number;
  pixels: number[];
}

const plain = (image: DecodedImage): PlainImage => ({
  width: image.width,
  height: image.height,
  pixels: Array.from(image.pixels),
});

export async function pngRoundTrip(
  pixels: number[],
  width: number,
  height: number,
): Promise<PlainImage & { encodedBytes: number }> {
  const encoded = encodePng(pixels, width, height);
  return { ...plain(await decodeImage(encoded, 'image/png')), encodedBytes: encoded.length };
}

/** The browser's own PNG encoder (canvas.convertToBlob), decoded the same way: for comparison. */
export async function canvasPngRoundTrip(
  pixels: number[],
  width: number,
  height: number,
): Promise<PlainImage> {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no 2d context');
  context.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return plain(await decodeImage(new Uint8Array(await blob.arrayBuffer())));
}

export async function jpegRoundTrip(
  pixels: number[],
  width: number,
  height: number,
  quality: number,
): Promise<PlainImage & { header: number[] }> {
  const encoded = await encodeJpeg(pixels, width, height, quality);
  return {
    ...plain(await decodeImage(encoded, 'image/jpeg')),
    header: Array.from(encoded.subarray(0, 3)),
  };
}

/** Encodes opaque pixels as WebP with the browser encoder and decodes them. */
export async function webpDecode(
  pixels: number[],
  width: number,
  height: number,
): Promise<PlainImage> {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no 2d context');
  context.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 1 });
  return plain(await decodeImage(new Uint8Array(await blob.arrayBuffer()), 'image/webp'));
}

/** Error code `decodeImage` rejects with, or 'resolved' when it decodes. */
export async function decodeErrorCode(bytes: number[], mime?: string): Promise<string> {
  try {
    await decodeImage(new Uint8Array(bytes), mime);
    return 'resolved';
  } catch (error) {
    return error instanceof ImageCodecError ? error.code : `unexpected: ${String(error)}`;
  }
}

/** A valid PNG of the given pixels: callers corrupt or truncate it. */
export function encodedPng(pixels: number[], width: number, height: number): number[] {
  return Array.from(encodePng(pixels, width, height));
}

/** PPI written into real encoded files, read back, and the files still decode to the same size. */
export async function ppiOnEncodedFiles(
  ppi: number,
): Promise<{ png: number | null; jpeg: number | null; pngPixelsKept: boolean; jpegWidth: number }> {
  const pixels = Array.from({ length: 4 * 4 * 4 }, (_, i) => (i * 29) % 256);
  const png = setPngPpi(encodePng(pixels, 4, 4), ppi);
  const jpeg = setJpegPpi(await encodeJpeg(pixels, 4, 4, 0.9), ppi);
  const decodedPng = await decodeImage(png);
  const decodedJpeg = await decodeImage(jpeg);
  return {
    png: getPngPpi(png),
    jpeg: getJpegPpi(jpeg),
    pngPixelsKept: Array.from(decodedPng.pixels).every((value, i) => value === pixels[i]),
    jpegWidth: decodedJpeg.width,
  };
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'resolved';
  } catch (error) {
    return error instanceof NativeError ? error.code : `unexpected: ${String(error)}`;
  }
}

/** Exercises the browser fallback of the native bridge with a write/replace/read/list/remove cycle. */
export async function nativeFallbackRoundTrip(bytes: number[]): Promise<{
  native: boolean;
  read: number[];
  replaced: number[];
  list: string[];
  missingRead: string;
  removedRead: string;
}> {
  resetVirtualFileSystem();
  const path = 'C:\\Users\\me\\Pictures\\photo é.png';
  await writeFileAtomic(path, new Uint8Array(bytes));
  const read = Array.from(await readFile(path));
  await writeFileAtomic(path, new Uint8Array([7, 7]));
  const replaced = Array.from(await readFile(path));
  await writeFileAtomic('C:/Users/me/Pictures/a.jpg', new Uint8Array([1]));
  const list = await listDir('C:/Users/me/Pictures');
  const missingRead = await codeOf(() => readFile('C:/Users/me/Pictures/missing.png'));
  await removeFile(path);
  const removedRead = await codeOf(() => readFile(path));
  resetVirtualFileSystem();
  return { native: isNative(), read, replaced, list, missingRead, removedRead };
}
