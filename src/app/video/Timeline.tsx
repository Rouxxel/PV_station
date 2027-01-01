import { useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { snapValue, type SnapTarget } from '../../core/geometry/snapping';
import type { TimelineEdit } from '../../core/video/clipEdits';
import type {
  ClipId,
  FrameInterval,
  MediaSource,
  Timeline as VideoTimeline,
  TimelineClip,
  TimelineTrack,
  TrackId,
} from '../../core/video/timeline';
import { mediaFileName } from '../../io/videoMedia';
import { editVideoTimeline } from '../../state/actions/videoTimeline';
import { Button } from '../ui/Button';
import './Timeline.css';

const ZOOM = [0.5, 1, 2, 4, 8, 16] as const;
const RULER_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 240] as const;

interface Props {
  timeline: VideoTimeline;
  frame: number;
  onSeek: (frame: number) => void;
  onEdit: () => void;
}

type DragMode = 'move' | 'start' | 'end';

interface Drag {
  pointerId: number;
  x: number;
  y: number;
  trackId: TrackId;
  clip: TimelineClip;
  clipIds: readonly ClipId[];
  mode: DragMode;
  targets: readonly SnapTarget[];
}

interface Draft {
  trackId: TrackId;
  frames: FrameInterval;
  edit: TimelineEdit;
}

function sourceName(source: MediaSource) {
  return mediaFileName(source.path);
}

function snapTargets(timeline: VideoTimeline, selected: readonly ClipId[], playhead: number) {
  const moving = new Set(selected);
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.kind !== 'still' && clip.linkedClipId && moving.has(clip.id)) {
        moving.add(clip.linkedClipId);
      }
    }
  }
  const targets: SnapTarget[] = [
    { axis: 'x', position: 0, kind: 'document' },
    { axis: 'x', position: playhead, kind: 'guide' },
  ];
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (moving.has(clip.id)) continue;
      targets.push(
        { axis: 'x', position: clip.frames.startFrame, kind: 'layer' },
        { axis: 'x', position: clip.frames.endFrame, kind: 'layer' },
      );
    }
  }
  return targets;
}

function dragDraft(
  drag: Drag,
  event: PointerEvent,
  scale: number,
  snapping: boolean,
): Draft | null {
  const deltaX = event.clientX - drag.x;
  if (Math.abs(deltaX) < 3 && Math.abs(event.clientY - drag.y) < 3) return null;
  const offset = Math.round(deltaX / scale);
  const { frames } = drag.clip;
  const snap = (value: number) =>
    snapValue(value, 'x', drag.targets, { zoom: scale, enabled: snapping }).value;

  if (drag.mode === 'move') {
    const rawStart = frames.startFrame + offset;
    const rawEnd = frames.endFrame + offset;
    const startSnap = snap(rawStart) - rawStart;
    const endSnap = snap(rawEnd) - rawEnd;
    const correction =
      startSnap !== 0 && (endSnap === 0 || Math.abs(startSnap) <= Math.abs(endSnap))
        ? startSnap
        : endSnap;
    const moved = Math.max(-frames.startFrame, offset + correction);
    const lane = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('[data-timeline-track]');
    const trackId = (lane?.dataset.timelineTrack as TrackId | undefined) ?? drag.trackId;
    return {
      trackId,
      frames: { startFrame: frames.startFrame + moved, endFrame: frames.endFrame + moved },
      edit: {
        type: 'move-clips',
        clipIds: drag.clipIds,
        offset: moved,
        destination: { clipId: drag.clip.id, trackId },
      },
    };
  }

  const trimmed =
    drag.mode === 'start'
      ? {
          ...frames,
          startFrame: Math.max(0, Math.min(frames.endFrame - 1, snap(frames.startFrame + offset))),
        }
      : { ...frames, endFrame: Math.max(frames.startFrame + 1, snap(frames.endFrame + offset)) };
  return {
    trackId: drag.trackId,
    frames: trimmed,
    edit: { type: 'trim-clip', clipId: drag.clip.id, frames: trimmed },
  };
}

function spanStyle(frames: FrameInterval, scale: number): CSSProperties {
  return { left: frames.startFrame * scale, width: (frames.endFrame - frames.startFrame) * scale };
}

export function Timeline({ timeline, frame, onSeek, onEdit }: Props) {
  const [sourceId, setSourceId] = useState('');
  const [selection, setSelection] = useState<readonly ClipId[]>([]);
  const [zoom, setZoom] = useState(2);
  const [snapping, setSnapping] = useState(true);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const drag = useRef<Drag | null>(null);
  const scale = ZOOM[zoom]!;
  const source = timeline.sources.find(({ id }) => id === sourceId) ?? timeline.sources[0];
  const allClips = timeline.tracks.flatMap<TimelineClip>(({ clips }) => [...clips]);
  const clipIds = selection.filter((id) => allClips.some((clip) => clip.id === id));
  const selected = allClips.find(({ id }) => id === clipIds[0]);
  const selectedFrames = allClips
    .filter(({ id }) => clipIds.includes(id))
    .map(({ frames }) => frames);
  const canSplit = selectedFrames.some(
    ({ startFrame, endFrame }) => startFrame < frame && frame < endFrame,
  );
  const canDetach =
    selected &&
    selected.kind !== 'still' &&
    (selected.linkedClipId !== undefined ||
      (selected.kind === 'video' &&
        selected.embeddedAudio !== 'separate' &&
        timeline.sources.some(
          (media) => media.id === selected.sourceId && media.kind === 'video' && media.audio,
        )));
  const lastEnd = allClips.reduce((end, { frames }) => Math.max(end, frames.endFrame), 0);
  const step = RULER_STEPS.find((value) => value * scale >= 54) ?? 240;
  const frameLimit = Math.ceil((Math.max(lastEnd, frame, 149) + step) / step) * step;
  const labelStep = step * Math.max(1, Math.ceil(frameLimit / step / 200));
  const marks = Array.from(
    { length: Math.floor(frameLimit / labelStep) + 1 },
    (_, index) => index * labelStep,
  );
  const fps = timeline.frameTimeBase.denominator / timeline.frameTimeBase.numerator;

  function edit(
    operation: TimelineEdit,
    failure = 'This edit would overlap another clip or affect a locked track.',
  ) {
    if (editVideoTimeline(operation)) {
      setError('');
      onEdit();
    } else {
      setError(failure);
    }
  }

  function choose(id: ClipId, additive: boolean) {
    if (!additive) return clipIds.includes(id) ? clipIds : [id];
    return clipIds.includes(id) ? clipIds.filter((clipId) => clipId !== id) : [...clipIds, id];
  }

  function startDrag(
    event: PointerEvent<HTMLButtonElement>,
    track: TimelineTrack,
    clip: TimelineClip,
    mode: DragMode,
  ) {
    if (event.button !== 0 || !event.isPrimary) return;
    const additive = mode === 'move' && (event.ctrlKey || event.metaKey);
    const selectedIds = choose(clip.id, additive);
    setSelection(selectedIds);
    if (additive || track.locked) return;
    const moving = mode === 'move' ? selectedIds : [clip.id];
    drag.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      trackId: track.id,
      clip,
      clipIds: moving,
      mode,
      targets: snapTargets(timeline, moving, frame),
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function updateDrag(event: PointerEvent) {
    const current = drag.current;
    if (current?.pointerId === event.pointerId) {
      setDraft(dragDraft(current, event, scale, snapping));
    }
  }

  function endDrag(event: PointerEvent, commit: boolean) {
    const current = drag.current;
    if (current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDraft(null);
    if (!commit) return;
    const result = dragDraft(current, event, scale, snapping);
    if (result) edit(result.edit);
  }

  function seekAt(event: PointerEvent<HTMLDivElement>) {
    const left = event.currentTarget.getBoundingClientRect().left;
    const next = Math.max(0, Math.min(frameLimit, Math.round((event.clientX - left) / scale)));
    onSeek(
      snapValue(
        next,
        'x',
        snapTargets(timeline, [], -1).filter(({ position }) => position >= 0),
        {
          zoom: scale,
          enabled: snapping,
        },
      ).value,
    );
  }

  const gestures = {
    onPointerMove: updateDrag,
    onPointerUp: (event: PointerEvent) => endDrag(event, true),
    onPointerCancel: (event: PointerEvent) => endDrag(event, false),
    onLostPointerCapture: (event: PointerEvent) => endDrag(event, false),
  };

  let nextVideo = timeline.tracks.filter(({ kind }) => kind === 'video').length;
  let nextAudio = timeline.tracks.length - nextVideo;

  return (
    <div className="edit-timeline">
      <div className="edit-timeline__tools">
        <span>{fps} fps</span>
        <Button onClick={() => edit({ type: 'add-track', kind: 'video' })}>Add Video Track</Button>
        <Button onClick={() => edit({ type: 'add-track', kind: 'audio' })}>Add Audio Track</Button>
        {timeline.sources.length > 0 && (
          <label>
            Media
            <select value={source?.id ?? ''} onChange={(event) => setSourceId(event.target.value)}>
              {timeline.sources.map((item) => (
                <option key={item.id} value={item.id}>
                  {sourceName(item)}
                </option>
              ))}
            </select>
          </label>
        )}
        <Button disabled={!canSplit} onClick={() => edit({ type: 'split-clips', clipIds, frame })}>
          Split Selected
        </Button>
        <Button
          disabled={clipIds.length === 0}
          onClick={() => edit({ type: 'delete-clips', clipIds })}
        >
          Delete Selected
        </Button>
        <Button
          disabled={!canDetach || !selected}
          onClick={() => selected && edit({ type: 'detach-audio', clipId: selected.id })}
        >
          Detach Audio
        </Button>
        <Button latched={snapping} onClick={() => setSnapping(!snapping)}>
          Snap
        </Button>
        <label>
          Zoom
          <input
            type="range"
            min={0}
            max={ZOOM.length - 1}
            value={zoom}
            onChange={(event) => setZoom(event.currentTarget.valueAsNumber)}
          />
        </label>
        <label>
          Playhead frame
          <input
            type="number"
            min={0}
            max={frameLimit}
            step={1}
            value={frame}
            onChange={(event) => {
              const next = event.currentTarget.valueAsNumber;
              if (Number.isSafeInteger(next) && next >= 0 && next <= frameLimit) onSeek(next);
            }}
          />
        </label>
      </div>
      {error && (
        <p className="edit-timeline__error" role="alert">
          {error}
        </p>
      )}
      <div className="edit-timeline__scroll">
        <div
          className="edit-timeline__grid"
          style={{ '--track-width': frameLimit * scale + 1 + 'px' } as CSSProperties}
        >
          <div className="edit-timeline__corner">Tracks</div>
          <div
            className="edit-timeline__ruler"
            aria-label="Timeline ruler"
            onPointerDown={(event) => {
              if (event.button !== 0 || !event.isPrimary) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              seekAt(event);
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) seekAt(event);
            }}
          >
            {marks.map((mark) => (
              <span key={mark} style={{ left: mark * scale }}>
                {mark}
              </span>
            ))}
            <div className="edit-timeline__playhead" style={{ left: frame * scale }} />
          </div>
          {[...timeline.tracks].reverse().map((track, index) => {
            const name = track.kind === 'video' ? 'Video ' + nextVideo-- : 'Audio ' + nextAudio--;
            const actualIndex = timeline.tracks.length - index - 1;
            const sourceFits = source && (source.kind === 'audio') === (track.kind === 'audio');
            return (
              <div className="edit-timeline__row" key={track.id} role="group" aria-label={name}>
                <div className="edit-timeline__track">
                  <span>{name}</span>
                  <div>
                    {track.kind === 'video' ? (
                      <Button
                        aria-label={'Hide ' + name}
                        latched={track.visible === false}
                        onClick={() =>
                          edit({
                            type: 'set-track-visibility',
                            trackId: track.id,
                            visible: track.visible === false,
                          })
                        }
                      >
                        Hide
                      </Button>
                    ) : (
                      <Button
                        aria-label={'Mute ' + name}
                        latched={track.muted ?? false}
                        onClick={() =>
                          edit({ type: 'set-track-mute', trackId: track.id, muted: !track.muted })
                        }
                      >
                        Mute
                      </Button>
                    )}
                    <Button
                      aria-label={'Lock ' + name}
                      latched={track.locked ?? false}
                      onClick={() =>
                        edit({ type: 'set-track-lock', trackId: track.id, locked: !track.locked })
                      }
                    >
                      Lock
                    </Button>
                    <Button
                      aria-label={'Add clip to ' + name}
                      disabled={!sourceFits || track.locked}
                      onClick={() =>
                        source &&
                        edit({ type: 'add-clip', sourceId: source.id, trackId: track.id, frame })
                      }
                    >
                      Add Clip
                    </Button>
                    <Button
                      aria-label={'Raise ' + name}
                      disabled={index === 0 || track.locked}
                      onClick={() =>
                        edit({ type: 'reorder-track', trackId: track.id, index: actualIndex + 1 })
                      }
                    >
                      ↑
                    </Button>
                    <Button
                      aria-label={'Lower ' + name}
                      disabled={actualIndex === 0 || track.locked}
                      onClick={() =>
                        edit({ type: 'reorder-track', trackId: track.id, index: actualIndex - 1 })
                      }
                    >
                      ↓
                    </Button>
                  </div>
                </div>
                <div
                  className="edit-timeline__lane"
                  data-timeline-track={track.id}
                  data-kind={track.kind}
                  data-disabled={
                    track.locked ||
                    (track.kind === 'video' ? track.visible === false : track.muted) ||
                    undefined
                  }
                >
                  {track.clips.map((clip) => {
                    const media = timeline.sources.find(({ id }) => id === clip.sourceId);
                    const title = media ? sourceName(media) : 'Missing media';
                    return (
                      <div
                        key={clip.id}
                        className="edit-timeline__clip"
                        data-clip-id={clip.id}
                        data-start={clip.frames.startFrame}
                        data-end={clip.frames.endFrame}
                        data-selected={clipIds.includes(clip.id) || undefined}
                        style={spanStyle(clip.frames, scale)}
                      >
                        <button
                          type="button"
                          className="edit-timeline__clip-name"
                          title={
                            title +
                            ' · ' +
                            clip.frames.startFrame +
                            '–' +
                            (clip.frames.endFrame - 1)
                          }
                          aria-pressed={clipIds.includes(clip.id)}
                          onClick={(event) => {
                            if (event.detail === 0)
                              setSelection(choose(clip.id, event.ctrlKey || event.metaKey));
                          }}
                          onPointerDown={(event) => startDrag(event, track, clip, 'move')}
                          {...gestures}
                        >
                          {title}
                        </button>
                        <button
                          type="button"
                          className="edit-timeline__handle edit-timeline__handle--start"
                          aria-label={'Trim start of ' + title}
                          disabled={track.locked}
                          onPointerDown={(event) => startDrag(event, track, clip, 'start')}
                          {...gestures}
                        />
                        <button
                          type="button"
                          className="edit-timeline__handle edit-timeline__handle--end"
                          aria-label={'Trim end of ' + title}
                          disabled={track.locked}
                          onPointerDown={(event) => startDrag(event, track, clip, 'end')}
                          {...gestures}
                        />
                      </div>
                    );
                  })}
                  {draft?.trackId === track.id && (
                    <div className="edit-timeline__ghost" style={spanStyle(draft.frames, scale)} />
                  )}
                  <div className="edit-timeline__playhead" style={{ left: frame * scale }} />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
