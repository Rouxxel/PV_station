import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { nv12ToSrgb } from '../../core/video/color';
import { convertTicks, type TimeBase } from '../../core/video/time';
import type { MediaSource, TimedMediaStream } from '../../core/video/timeline';
import { seekVideoFrame, type SourcePreviewFrame } from '../../io/native';
import { mediaFileName } from '../../io/videoMedia';
import { Button } from '../ui/Button';
import './VideoPreview.css';

const MEDIA_FOUNDATION_TIME: TimeBase = { numerator: 1, denominator: 10_000_000 };
const MAX_CANVAS_EDGE = 768;

type VideoSource = Extract<MediaSource, { kind: 'video' }>;

interface Props {
  source: VideoSource;
  frameTimeBase: TimeBase;
  projectWidth: number;
  projectHeight: number;
}

function lastProjectFrame(stream: TimedMediaStream, frameTimeBase: TimeBase): number {
  const duration = BigInt(stream.extent.endTick) - BigInt(stream.extent.startTick);
  const numerator =
    duration * BigInt(stream.timeBase.numerator) * BigInt(frameTimeBase.denominator);
  const denominator = BigInt(stream.timeBase.denominator) * BigInt(frameTimeBase.numerator);
  return Math.min(Number.MAX_SAFE_INTEGER - 1, Number((numerator - 1n) / denominator));
}

function paint(
  canvas: HTMLCanvasElement,
  frame: SourcePreviewFrame,
  projectWidth: number,
  projectHeight: number,
) {
  const rasterScale = Math.min(1, MAX_CANVAS_EDGE / Math.max(projectWidth, projectHeight));
  canvas.width = Math.max(1, Math.round(projectWidth * rasterScale));
  canvas.height = Math.max(1, Math.round(projectHeight * rasterScale));
  const bitmap = new OffscreenCanvas(frame.width, frame.height);
  const bitmapContext = bitmap.getContext('2d');
  const context = canvas.getContext('2d', { alpha: false });
  if (!context || !bitmapContext) throw new Error('The preview canvas is unavailable.');
  const rgba = nv12ToSrgb(frame.nv12, frame.width, frame.height, frame.color);
  bitmapContext.putImageData(new ImageData(rgba, frame.width, frame.height), 0, 0);

  const sideways = frame.rotation === 90 || frame.rotation === 270;
  const orientedWidth = sideways ? frame.sourceHeight : frame.sourceWidth;
  const orientedHeight = sideways ? frame.sourceWidth : frame.sourceHeight;
  const fit = Math.min(canvas.width / orientedWidth, canvas.height / orientedHeight);
  const fittedWidth = frame.sourceWidth * fit;
  const fittedHeight = frame.sourceHeight * fit;
  context.fillStyle = 'black';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate((frame.rotation * Math.PI) / 180);
  context.drawImage(bitmap, -fittedWidth / 2, -fittedHeight / 2, fittedWidth, fittedHeight);
}

type Result = { source: VideoSource; frame: number } & (
  { kind: 'ready'; presentationTick: number } | { kind: 'gap' } | { kind: 'error'; message: string }
);

export function VideoPreview({ source, frameTimeBase, projectWidth, projectHeight }: Props) {
  const [position, setPosition] = useState(0);
  const [result, setResult] = useState<Result>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const lastFrame = lastProjectFrame(source.video, frameTimeBase);
  const frame = Math.min(position, lastFrame);
  const name = mediaFileName(source.path);
  const current = result?.source === source && result.frame === frame ? result : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const request = { source, frame };
    async function update() {
      try {
        const origin = convertTicks(
          source.video.extent.startTick,
          source.video.timeBase,
          MEDIA_FOUNDATION_TIME,
        );
        const tick = convertTicks(frame, frameTimeBase, MEDIA_FOUNDATION_TIME, origin);
        const decoded = await seekVideoFrame(source.path, tick, signal);
        if (signal.aborted) return;
        if (decoded && canvas.current) {
          paint(canvas.current, decoded, projectWidth, projectHeight);
          setResult({ ...request, kind: 'ready', presentationTick: decoded.startTick });
        } else {
          setResult({ ...request, kind: 'gap' });
        }
      } catch (error) {
        if (!signal.aborted) {
          setResult({
            ...request,
            kind: 'error',
            message: error instanceof Error ? error.message : 'Could not preview this video.',
          });
        }
      }
    }
    void update();
    return () => controller.abort();
  }, [source, frameTimeBase, frame, projectWidth, projectHeight]);

  return (
    <div className="video-preview">
      <div className="video-preview__surface">
        <div
          className="video-preview__stage"
          style={{ '--preview-aspect': projectWidth / projectHeight } as CSSProperties}
        >
          <canvas
            ref={canvas}
            role="img"
            aria-label={`Source preview of ${name}`}
            data-presentation-tick={
              current?.kind === 'ready' ? current.presentationTick : undefined
            }
            hidden={current?.kind !== 'ready'}
          />
          {!current && <p role="status">Seeking…</p>}
          {current?.kind === 'gap' && <p role="status">No source frame</p>}
          {current?.kind === 'error' && <p role="alert">{current.message}</p>}
        </div>
      </div>
      <div className="video-preview__controls" role="group" aria-label="Source frame controls">
        <Button disabled={frame === 0} onClick={() => setPosition(frame - 1)}>
          Previous Frame
        </Button>
        <input
          aria-label="Source frame"
          type="range"
          min={0}
          max={lastFrame}
          step={1}
          value={frame}
          disabled={lastFrame === 0}
          onChange={(event) => setPosition(event.currentTarget.valueAsNumber)}
        />
        <Button disabled={frame === lastFrame} onClick={() => setPosition(frame + 1)}>
          Next Frame
        </Button>
        <span className="video-preview__position">
          Frame {frame + 1} of {lastFrame + 1}
        </span>
      </div>
    </div>
  );
}
