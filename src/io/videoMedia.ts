import type { MediaId, MediaSource, TimedMediaStream } from '../core/video/timeline';
import { listDir, NativeError, pickLocalMedia, readFile, type ProbeTiming } from './native';
import { decodeImage, ImageCodecError, sniffImageMime } from './imageCodec';

export class MediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaError';
  }
}

const CORRUPT = 'The media file is corrupt or incomplete.';
const UNSUPPORTED = 'Choose an H.264 MP4, PCM WAV, PNG, or JPEG file.';

export function mediaFileName(path: string): string {
  return path.split(/[\\/]/).at(-1) || path;
}

function timedStream(timing: ProbeTiming): TimedMediaStream {
  const { first100ns, last100ns, end100ns, count } = timing;
  if (
    ![first100ns, last100ns, end100ns, count].every(Number.isSafeInteger) ||
    count <= 0 ||
    last100ns < first100ns ||
    last100ns > end100ns ||
    end100ns <= first100ns
  ) {
    throw new MediaError(CORRUPT);
  }
  return {
    timeBase: { numerator: 1, denominator: 10_000_000 },
    extent: { startTick: first100ns, endTick: end100ns },
    lastPresentationTick: last100ns,
    sampleCount: count,
  };
}

async function probeStill(path: string, id: MediaId): Promise<MediaSource> {
  const bytes = await readFile(path);
  const mime = sniffImageMime(bytes);
  const expected = /\.png$/i.test(path) ? 'image/png' : 'image/jpeg';
  if (mime === null) throw new MediaError(CORRUPT);
  if (mime !== expected) throw new MediaError(UNSUPPORTED);
  // Browser decoders can display partial images. Require the format's end marker.
  const end =
    mime === 'image/png'
      ? [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130] // Empty IEND chunk and CRC
      : [255, 217]; // JPEG EOI
  if (!end.every((byte, index) => bytes[bytes.length - end.length + index] === byte)) {
    throw new MediaError(CORRUPT);
  }
  const { width, height } = await decodeImage(bytes, mime);
  return { id, path, kind: 'still', image: { width, height, mime } };
}

/** AV probes cross IPC as metadata only. Decoded image bytes are temporary. */
export async function chooseMediaSource(id: MediaId): Promise<MediaSource | null> {
  try {
    const result = await pickLocalMedia();
    if (result === null) return null;
    const { path, report } = result;
    if (report === null) return await probeStill(path, id);
    const audio = report.audio && {
      ...timedStream(report.audio.timing),
      channels: report.audio.channels,
      sampleRate: report.audio.sampleRate,
    };
    if (report.video) {
      const { width, height, frameRateNumerator, frameRateDenominator, rotation, timing } =
        report.video;
      return {
        id,
        path,
        kind: 'video',
        video: {
          ...timedStream(timing),
          width,
          height,
          rotation,
          nominalFrameRate: { numerator: frameRateNumerator, denominator: frameRateDenominator },
          variableFrameRate: timing.variableCadence,
        },
        ...(audio ? { audio } : {}),
      };
    }
    if (audio) return { id, path, kind: 'audio', audio };
    throw new MediaError(UNSUPPORTED);
  } catch (error) {
    if (error instanceof NativeError && error.code === 'not-found') {
      throw new MediaError('The selected media file is missing.');
    }
    if (error instanceof ImageCodecError) {
      throw new MediaError(error.code === 'TOO_LARGE' ? error.message : CORRUPT);
    }
    throw error;
  }
}

export type MediaAvailability = 'available' | 'missing' | 'unavailable';

/** Check the reference without loading or decoding the media again. */
export async function mediaAvailability(path: string): Promise<MediaAvailability> {
  const name = mediaFileName(path);
  const parent = path.slice(0, path.length - name.length) || '.';
  try {
    const files = await listDir(parent);
    return files.includes(name) ? 'available' : 'missing';
  } catch (error) {
    return error instanceof NativeError && error.code === 'not-found' ? 'missing' : 'unavailable';
  }
}
