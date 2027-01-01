import type { VideoExportPlan, VideoQuality } from '../core/video/exportPlan';
import { exportNativeVideo, isNative, NativeError } from './native';

export interface VideoExportRequest {
  readonly plan: VideoExportPlan;
  readonly quality: VideoQuality;
  readonly fileName: string;
}

export interface VideoExportProgress {
  readonly completedFrames: number;
}

type ExportResponder = (
  request: VideoExportRequest,
  signal: AbortSignal,
  onProgress: (progress: VideoExportProgress) => void,
) => Promise<void>;

let responder: ExportResponder | null = null;

/** Browser tests exercise the dialog without invoking Windows codecs. */
export function setVideoExportResponder(value: ExportResponder | null): void {
  responder = value;
}

function exportErrorMessage(value: unknown): string {
  switch (value) {
    case 'permission-denied':
      return 'Relink the source in the Media Bin or choose a writable export folder.';
    case 'not-found':
      return 'The source video or export folder is missing.';
    case 'unsupported-media':
      return 'This video or canvas cannot be exported as an MP4.';
    case 'corrupt-media':
      return 'The source video is corrupt or incomplete.';
    case 'busy':
      return 'A video export is already running.';
    case 'media-backend-unavailable':
      return 'The Windows media encoder is unavailable or rejected this video.';
    case 'media-backend-timeout':
      return 'The Windows media encoder stopped responding.';
    default:
      return 'The MP4 could not be exported.';
  }
}

export async function exportVideo(
  request: VideoExportRequest,
  signal: AbortSignal,
  onProgress: (progress: VideoExportProgress) => void,
): Promise<'saved' | 'cancelled'> {
  if (signal.aborted) return 'cancelled';
  if (!isNative()) {
    if (!responder) throw new Error('Video export is available in the Windows desktop app.');
    try {
      await responder(request, signal, (value) => {
        if (!signal.aborted) onProgress(value);
      });
      return signal.aborted ? 'cancelled' : 'saved';
    } catch (error) {
      if (signal.aborted) return 'cancelled';
      throw error;
    }
  }
  try {
    await exportNativeVideo(request, signal, onProgress);
    return 'saved';
  } catch (error) {
    if (error === 'cancelled' || (error instanceof NativeError && error.code === 'cancelled')) {
      return 'cancelled';
    }
    throw new Error(exportErrorMessage(error), { cause: error });
  }
}
