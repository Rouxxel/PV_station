import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  quickCutSource,
  quickCutTrack,
  sourceFrameCount,
  sourceFrameRange,
  type QuickCutClip,
  type QuickCutSource,
} from '../../core/video/quickCut';
import type { TimeBase } from '../../core/video/time';
import type { ClipId, FrameInterval, Timeline } from '../../core/video/timeline';
import { openVideoPlayback, type VideoPlayback } from '../../io/native';
import {
  addQuickCutSource,
  editQuickCutSplit,
  editQuickCutTrim,
} from '../../state/actions/quickCut';
import { Button } from '../ui/Button';
import './VideoPreview.css';

interface EditingProps {
  timeline: Timeline;
  sourceToAdd?: QuickCutSource;
  frame: number;
}

function TrimFields({
  clip,
  range,
  sourceFrames,
  frame,
}: {
  clip: QuickCutClip;
  range: FrameInterval;
  sourceFrames: number;
  frame: number;
}) {
  const [error, setError] = useState('');
  const canSplit = frame > clip.frames.startFrame && frame < clip.frames.endFrame;

  function trim(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const startFrame = Number(data.get('source-in'));
    const endFrame = Number(data.get('source-out'));
    if (startFrame === range.startFrame && endFrame === range.endFrame) {
      setError('');
      return;
    }
    if (!editQuickCutTrim(clip.id, { startFrame, endFrame })) {
      setError('Choose a non-empty source range that does not overlap another clip.');
    }
  }

  return (
    <form className="video-preview__controls" onSubmit={trim}>
      <label>
        In frame
        <input
          type="number"
          name="source-in"
          min={0}
          max={sourceFrames - 1}
          required
          defaultValue={range.startFrame}
        />
      </label>
      <label>
        Out frame (exclusive)
        <input
          type="number"
          name="source-out"
          min={1}
          max={sourceFrames}
          required
          defaultValue={range.endFrame}
        />
      </label>
      <Button type="submit">Apply Trim</Button>
      <Button disabled={!canSplit} onClick={() => editQuickCutSplit(clip.id, frame)}>
        Split at Playhead
      </Button>
      {error && <span role="alert">{error}</span>}
    </form>
  );
}

export function QuickCutControls({ timeline, sourceToAdd, frame }: EditingProps) {
  const [selected, select] = useState<ClipId>();
  const track = quickCutTrack(timeline);
  const source = quickCutSource(timeline);
  if (!track || !source) {
    return timeline.tracks.length === 0 && sourceToAdd ? (
      <Button onClick={() => addQuickCutSource(sourceToAdd.id)}>Add to Timeline</Button>
    ) : null;
  }
  const active =
    track.clips.find(({ id }) => id === selected) ??
    track.clips.find(({ frames }) => frame >= frames.startFrame && frame < frames.endFrame) ??
    track.clips[0]!;
  const range = sourceFrameRange(active, source, timeline.frameTimeBase);
  return (
    <>
      <label>
        Clip
        <select value={active.id} onChange={(event) => select(event.currentTarget.value as ClipId)}>
          {track.clips.map((clip, index) => (
            <option key={clip.id} value={clip.id}>
              Clip {index + 1} · Frames {clip.frames.startFrame}–{clip.frames.endFrame - 1}
            </option>
          ))}
        </select>
      </label>
      <TrimFields
        key={JSON.stringify([active.id, range.startFrame, range.endFrame])}
        clip={active}
        range={range}
        sourceFrames={sourceFrameCount(source, timeline.frameTimeBase)}
        frame={frame}
      />
    </>
  );
}

interface PlaybackSpan extends FrameInterval {
  sourceFrame: number;
}

/** Keep continuous source material playing across splits, with no decoder restart. */
function playbackSpans(
  clips: readonly QuickCutClip[],
  source: QuickCutSource,
  timeBase: TimeBase,
): PlaybackSpan[] {
  const spans: PlaybackSpan[] = [];
  for (const clip of clips) {
    const range = sourceFrameRange(clip, source, timeBase);
    const prior = spans.at(-1);
    if (
      prior &&
      prior.endFrame === clip.frames.startFrame &&
      prior.sourceFrame + prior.endFrame - prior.startFrame === range.startFrame
    ) {
      spans[spans.length - 1] = { ...prior, endFrame: clip.frames.endFrame };
    } else {
      spans.push({ ...clip.frames, sourceFrame: range.startFrame });
    }
  }
  return spans;
}

interface PreviewProps {
  source: QuickCutSource;
  clips: readonly QuickCutClip[];
  timeBase: TimeBase;
  frame: number;
  onFrame: (frame: number) => void;
  width: number;
  height: number;
}

export function QuickCutPreview({
  source,
  clips,
  timeBase,
  frame,
  onFrame,
  width,
  height,
}: PreviewProps) {
  const video = useRef<HTMLVideoElement>(null);
  const animation = useRef<number | undefined>(undefined);
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState('');
  const lifetime = useRef<AbortController>(null);
  const spans = playbackSpans(clips, source, timeBase);
  const lastFrame = clips.at(-1)!.frames.endFrame - 1;
  const position = Math.min(frame, lastFrame);
  const secondsPerFrame = timeBase.numerator / timeBase.denominator;

  const videoStart =
    source.video.extent.startTick *
    (source.video.timeBase.numerator / source.video.timeBase.denominator);
  const audioStart =
    source.audio &&
    source.audio.extent.startTick *
      (source.audio.timeBase.numerator / source.audio.timeBase.denominator);
  const sourceOffset = Math.max(0, videoStart - (audioStart ?? videoStart));
  const spanAt = (at: number) => spans.find((span) => at >= span.startFrame && at < span.endFrame);
  const sourceTime = (span: PlaybackSpan, at: number) =>
    (span.sourceFrame + at - span.startFrame) * secondsPerFrame + sourceOffset;

  function show(at: number) {
    const element = video.current;
    const span = spanAt(at);
    if (element && span && element.readyState > 0) element.currentTime = sourceTime(span, at);
    onFrame(at);
  }

  function stop() {
    if (animation.current !== undefined) cancelAnimationFrame(animation.current);
    animation.current = undefined;
    video.current?.pause();
    setPlaying(false);
  }

  useEffect(() => {
    const element = video.current!;
    const controller = new AbortController();
    lifetime.current = controller;
    let resource: VideoPlayback | undefined;
    void openVideoPlayback(source.path).then(
      (opened) => {
        if (controller.signal.aborted) opened.close();
        else {
          resource = opened;
          element.src = opened.url;
        }
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) {
          setError(failure instanceof Error ? failure.message : 'Could not open this video.');
        }
      },
    );
    function suspend() {
      if (!document.hidden) return;
      if (animation.current !== undefined) cancelAnimationFrame(animation.current);
      animation.current = undefined;
      element.pause();
      setPlaying(false);
    }
    document.addEventListener('visibilitychange', suspend);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', suspend);
      if (animation.current !== undefined) cancelAnimationFrame(animation.current);
      animation.current = undefined;
      element.pause();
      element.removeAttribute('src');
      element.load();
      resource?.close();
    };
  }, [source.path]);

  function play() {
    const element = video.current;
    const controller = lifetime.current;
    if (!ready || !element || !controller) return;
    setPlaying(true);

    function run(from: number) {
      if (!element) return;
      const span = spanAt(from);
      const next = spans.find((candidate) => candidate.startFrame > from);
      const started = performance.now();
      if (span) {
        const time = sourceTime(span, from);
        if (Math.abs(element.currentTime - time) > 0.001) element.currentTime = time;
        void element.play().catch((failure: unknown) => {
          if (controller?.signal.aborted || animation.current === undefined) return;
          if (failure instanceof DOMException && failure.name === 'AbortError') return;
          stop();
          setError('Could not play this video.');
        });
      } else {
        element.pause();
      }

      function tick(now: number) {
        if (!element) return;
        if (span) {
          const elapsed = element.currentTime - sourceTime(span, span.startFrame);
          const displayed =
            span.startFrame + Math.max(0, Math.floor(elapsed / secondsPerFrame + 1e-7));
          if (displayed >= span.endFrame || element.ended) {
            if (span.endFrame <= lastFrame && !element.ended) {
              onFrame(span.endFrame);
              run(span.endFrame);
            } else {
              stop();
              onFrame(Math.min(displayed, lastFrame));
            }
            return;
          }
          onFrame(displayed);
        } else if (next) {
          const displayed = from + Math.floor((now - started) / (secondsPerFrame * 1000));
          if (displayed >= next.startFrame) {
            onFrame(next.startFrame);
            run(next.startFrame);
            return;
          }
          onFrame(displayed);
        }
        animation.current = requestAnimationFrame(tick);
      }
      animation.current = requestAnimationFrame(tick);
    }

    run(position === lastFrame ? 0 : position);
  }

  const hasFrame = Boolean(spanAt(position));

  return (
    <div className="video-preview">
      <div className="video-preview__surface">
        <div
          className="video-preview__stage"
          style={{ '--preview-aspect': width / height } as React.CSSProperties}
        >
          <video
            ref={video}
            aria-label="Timeline preview"
            preload="auto"
            muted={!source.audio}
            style={{ width: '100%', height: '100%', objectFit: 'contain', position: 'absolute' }}
            hidden={!ready || !hasFrame || Boolean(error)}
            onLoadedMetadata={() => {
              setReady(true);
              show(position);
            }}
            onError={() => {
              stop();
              setError('The timeline video could not be decoded.');
            }}
          />
          {error ? (
            <p role="alert">{error}</p>
          ) : !ready ? (
            <p role="status">Loading video…</p>
          ) : !hasFrame ? (
            <p role="status">No clip at the playhead</p>
          ) : null}
        </div>
      </div>
      <div className="video-preview__controls" role="group" aria-label="Timeline playback controls">
        <Button disabled={!ready || Boolean(error)} onClick={() => (playing ? stop() : play())}>
          {playing ? 'Pause' : 'Play'}
        </Button>
        <input
          aria-label="Timeline playhead"
          type="range"
          min={0}
          max={lastFrame}
          step={1}
          value={position}
          onChange={(event) => {
            stop();
            show(event.currentTarget.valueAsNumber);
          }}
        />
        <span className="video-preview__position">Frame {position}</span>
      </div>
    </div>
  );
}
