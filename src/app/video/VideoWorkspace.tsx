import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { nv12ToSrgb } from '../../core/video/color';
import {
  buildCompositionPlan,
  evaluateCompositionFrame,
  type CompositionPlan,
  type VisualSample,
} from '../../core/video/evaluate';
import { createVideoExportPlan } from '../../core/video/exportPlan';
import { quickCutSource, quickCutTrack } from '../../core/video/quickCut';
import { convertTimestamp } from '../../core/video/time';
import type { MediaId, MediaSource } from '../../core/video/timeline';
import { decodeImage } from '../../io/imageCodec';
import { readFile, seekVideoFrame } from '../../io/native';
import { enableTimeline } from '../../state/actions/documents';
import { openDialog } from '../../state/actions/ui';
import { useAppStore } from '../../state/store';
import { VIDEO_EXPORT_DIALOG_ID } from '../dialogs/VideoExportDialog';
import { Button } from '../ui/Button';
import { MediaBin } from './MediaBin';
import { QuickCutControls, QuickCutPreview } from './QuickCutControls';
import { Timeline } from './Timeline';
import { VideoPreview } from './VideoPreview';

const panels = [
  { id: 'media', label: 'Media' },
  { id: 'preview', label: 'Preview' },
  { id: 'properties', label: 'Properties' },
  { id: 'timeline', label: 'Timeline' },
] as const;

const NATIVE_TIME = { numerator: 1, denominator: 10_000_000 };
const MAX_PREVIEW_EDGE = 768;

interface PreviewLayer {
  raster: OffscreenCanvas;
  width: number;
  height: number;
  rotation: number;
}

type StillSource = Extract<MediaSource, { kind: 'still' }>;

function rasterFor(pixels: ImageData): OffscreenCanvas {
  const raster = new OffscreenCanvas(pixels.width, pixels.height);
  const context = raster.getContext('2d');
  if (!context) throw new Error('The preview canvas is unavailable.');
  context.putImageData(pixels, 0, 0);
  return raster;
}

async function previewLayer(
  sample: VisualSample,
  stills: WeakMap<StillSource, Promise<PreviewLayer>>,
  signal: AbortSignal,
): Promise<PreviewLayer | null> {
  if (sample.kind === 'video') {
    const tick = convertTimestamp(sample.tick, sample.source.video.timeBase, NATIVE_TIME);
    const frame = await seekVideoFrame(sample.source.path, tick, signal);
    if (!frame) return null;
    const pixels = nv12ToSrgb(frame.nv12, frame.width, frame.height, frame.color);
    return {
      raster: rasterFor(new ImageData(pixels, frame.width, frame.height)),
      width: frame.sourceWidth,
      height: frame.sourceHeight,
      rotation: frame.rotation,
    };
  }
  const source = sample.source;
  const cached = stills.get(source);
  if (cached) return cached;
  const loading = readFile(source.path)
    .then((bytes) => decodeImage(bytes, source.image?.mime))
    .then(({ pixels, width, height }) => ({
      raster: rasterFor(new ImageData(new Uint8ClampedArray(pixels), width, height)),
      width,
      height,
      rotation: 0,
    }))
    .catch((error: unknown) => {
      stills.delete(source);
      throw error;
    });
  stills.set(source, loading);
  return loading;
}

function drawLayer(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  layer: PreviewLayer,
) {
  const sideways = layer.rotation === 90 || layer.rotation === 270;
  const scale = Math.min(
    width / (sideways ? layer.height : layer.width),
    height / (sideways ? layer.width : layer.height),
  );
  const fittedWidth = layer.width * scale;
  const fittedHeight = layer.height * scale;
  context.save();
  context.translate(width / 2, height / 2);
  context.rotate((layer.rotation * Math.PI) / 180);
  context.drawImage(layer.raster, -fittedWidth / 2, -fittedHeight / 2, fittedWidth, fittedHeight);
  context.restore();
}

function CompositionPreview({
  plan,
  frame,
  width,
  height,
}: {
  plan: CompositionPlan;
  frame: number;
  width: number;
  height: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const stills = useRef(new WeakMap<StillSource, Promise<PreviewLayer>>());
  const [result, setResult] = useState<{ plan: CompositionPlan; frame: number; error?: string }>();
  const current = result?.plan === plan && result.frame === frame ? result : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function render() {
      try {
        const { visual } = evaluateCompositionFrame(plan, frame);
        const layers: PreviewLayer[] = [];
        // The native decoder accepts one pending request. Fetch the layers in stack order.
        for (const sample of visual) {
          signal.throwIfAborted();
          const layer = await previewLayer(sample, stills.current, signal);
          if (layer) layers.push(layer);
        }
        const target = canvas.current;
        if (signal.aborted || !target) return;
        const size = Math.min(1, MAX_PREVIEW_EDGE / Math.max(width, height));
        target.width = Math.max(1, Math.round(width * size));
        target.height = Math.max(1, Math.round(height * size));
        const context = target.getContext('2d', { alpha: false });
        if (!context) throw new Error('The preview canvas is unavailable.');
        context.fillStyle = 'black';
        context.fillRect(0, 0, target.width, target.height);
        for (const layer of layers) drawLayer(context, target.width, target.height, layer);
        setResult({ plan, frame });
      } catch (error) {
        if (!signal.aborted) {
          setResult({
            plan,
            frame,
            error: error instanceof Error ? error.message : 'Could not render this frame.',
          });
        }
      }
    }
    void render();
    return () => controller.abort();
  }, [plan, frame, width, height]);

  return (
    <div className="video-preview__surface edit-timeline__preview">
      <div
        className="video-preview__stage"
        style={{ '--preview-aspect': width / height } as CSSProperties}
      >
        <canvas
          ref={canvas}
          role="img"
          aria-label="Multitrack preview"
          data-timeline-frame={current && !current.error ? frame : undefined}
          hidden={!current || Boolean(current.error)}
        />
        {!current && <p role="status">Seeking…</p>}
        {current?.error && <p role="alert">{current.error}</p>}
      </div>
    </div>
  );
}

export function VideoWorkspace() {
  const doc = useAppStore((state) => state.documents[state.activeDocumentId ?? '']?.doc);
  return <VideoWorkspaceDocument key={doc?.id} />;
}

function VideoWorkspaceDocument() {
  const doc = useAppStore((state) => state.documents[state.activeDocumentId ?? '']?.doc);
  const timeline = doc?.timeline;
  const track = timeline ? quickCutTrack(timeline) : undefined;
  const editedSource = timeline ? quickCutSource(timeline) : undefined;
  const plan = useMemo(() => timeline && buildCompositionPlan(timeline), [timeline]);
  const canExport =
    doc &&
    timeline &&
    plan?.visual.length &&
    createVideoExportPlan(timeline, doc.width, doc.height);
  const [compose, setCompose] = useState(false);
  const [frame, setFrame] = useState(0);
  const timelineHeading = useRef<HTMLHeadingElement>(null);
  const [selection, setSelection] = useState<{ documentId: string; sourceId: MediaId }>();
  const source =
    selection && selection.documentId === doc?.id
      ? timeline?.sources.find(({ id }) => id === selection.sourceId)
      : undefined;

  return (
    <div className="video-workspace" data-slot="video-workspace">
      {panels.map(({ id, label }) => (
        <section
          key={id}
          className="slot slot--column video-workspace__panel"
          data-panel={id}
          aria-labelledby={`video-${id}-label`}
        >
          <header className="dock-panel__header">
            <h2
              id={`video-${id}-label`}
              className="caption"
              ref={id === 'timeline' ? timelineHeading : undefined}
              tabIndex={id === 'timeline' ? -1 : undefined}
            >
              {label}
            </h2>
          </header>
          <div className="video-workspace__body">
            {id === 'media' && doc && timeline && (
              <MediaBin
                key={doc.id}
                sources={timeline.sources}
                selectedVideo={source?.id}
                onSelectVideo={(sourceId) => {
                  setCompose(false);
                  setSelection({ documentId: doc.id, sourceId });
                }}
              />
            )}
            {id === 'preview' &&
              (doc &&
              timeline &&
              editedSource &&
              track &&
              track.visible !== false &&
              !compose &&
              (!source || source.id === editedSource.id) ? (
                <QuickCutPreview
                  key={JSON.stringify([doc.id, editedSource.path, track.clips])}
                  source={editedSource}
                  clips={track.clips}
                  timeBase={timeline.frameTimeBase}
                  frame={frame}
                  onFrame={setFrame}
                  width={doc.width}
                  height={doc.height}
                />
              ) : doc && plan && (compose || (timeline?.tracks.length && !source)) ? (
                <CompositionPreview
                  plan={plan}
                  frame={frame}
                  width={doc.width}
                  height={doc.height}
                />
              ) : doc && timeline && source?.kind === 'video' ? (
                <VideoPreview
                  key={JSON.stringify([doc.id, source.id, source.path])}
                  source={source}
                  projectWidth={doc.width}
                  projectHeight={doc.height}
                  frameTimeBase={timeline.frameTimeBase}
                />
              ) : (
                <p>Select a video in the Media Bin</p>
              ))}
            {id === 'timeline' &&
              (timeline ? (
                <>
                  <div className="edit-timeline__tools">
                    <QuickCutControls
                      timeline={timeline}
                      frame={frame}
                      sourceToAdd={source?.kind === 'video' ? source : undefined}
                    />
                    {track?.visible !== false && track && compose && (
                      <Button onClick={() => setCompose(false)}>Quick Cut Playback</Button>
                    )}
                    {Boolean(canExport) && (
                      <Button onClick={() => openDialog(VIDEO_EXPORT_DIALOG_ID)}>Export MP4</Button>
                    )}
                  </div>
                  <Timeline
                    timeline={timeline}
                    frame={frame}
                    onSeek={(at) => {
                      setCompose(true);
                      setFrame(at);
                    }}
                    onEdit={() => setCompose(true)}
                  />
                </>
              ) : (
                <div className="edit-timeline__tools">
                  <span>No timeline</span>
                  {doc && (
                    <Button
                      onClick={() => {
                        if (enableTimeline()) timelineHeading.current?.focus();
                      }}
                    >
                      Enable Timeline
                    </Button>
                  )}
                </div>
              ))}
          </div>
        </section>
      ))}
    </div>
  );
}
