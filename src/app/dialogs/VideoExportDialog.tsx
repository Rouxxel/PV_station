import { useEffect, useId, useRef, useState } from 'react';
import {
  createVideoExportPlan,
  estimateVideoExport,
  type VideoQuality,
} from '../../core/video/exportPlan';
import { exportVideo } from '../../io/videoExport';
import { useAppStore } from '../../state/store';
import { Button } from '../ui/Button';
import type { DialogComponentProps, DialogDefinition } from './DialogHost';

export const VIDEO_EXPORT_DIALOG_ID = 'video-export';

type ExportState =
  | { status: 'ready' | 'saved' | 'cancelling' }
  | { status: 'exporting'; completedFrames: number }
  | { status: 'failed'; message: string };

function VideoExportDialog({ titleId, close }: DialogComponentProps) {
  const doc = useAppStore((state) => state.documents[state.activeDocumentId ?? '']?.doc);
  const plan = doc?.timeline && createVideoExportPlan(doc.timeline, doc.width, doc.height);
  const [quality, setQuality] = useState<VideoQuality>('standard');
  const [state, setState] = useState<ExportState>({ status: 'ready' });
  const job = useRef<AbortController>(null);
  const labelId = useId();
  const busy = state.status === 'exporting' || state.status === 'cancelling';
  const estimate = plan && estimateVideoExport(plan, quality);

  useEffect(() => () => job.current?.abort(), []);

  function cancel() {
    if (job.current) {
      setState({ status: 'cancelling' });
      job.current.abort();
    } else close();
  }

  async function run() {
    if (!plan || !doc || job.current) return;
    const controller = new AbortController();
    job.current = controller;
    setState({ status: 'exporting', completedFrames: 0 });
    try {
      const result = await exportVideo(
        { plan, quality, fileName: doc.name + '.mp4' },
        controller.signal,
        ({ completedFrames }) => setState({ status: 'exporting', completedFrames }),
      );
      setState({ status: result === 'saved' ? 'saved' : 'ready' });
    } catch (error) {
      setState({
        status: 'failed',
        message: error instanceof Error ? error.message : 'The MP4 could not be exported.',
      });
    } finally {
      job.current = null;
    }
  }

  return (
    <div
      onKeyDown={(event) => {
        if (event.key === 'Escape' && busy) {
          event.preventDefault();
          cancel();
        }
      }}
    >
      <header className="dialog__header">
        <h2 className="dialog__title" id={titleId}>
          Export MP4
        </h2>
      </header>
      <div className="dialog__body">
        {plan && estimate && (
          <div className="dialog-form">
            <span id={labelId} className="dialog-form__label">
              Quality
            </span>
            <div
              className="dialog-form__control dialog-segmented"
              role="group"
              aria-labelledby={labelId}
            >
              <Button
                disabled={busy}
                latched={quality === 'standard'}
                onClick={() => setQuality('standard')}
              >
                Standard
              </Button>
              <Button
                disabled={busy}
                latched={quality === 'high'}
                onClick={() => setQuality('high')}
              >
                High
              </Button>
            </div>
            <span className="dialog-form__label">Output</span>
            <span className="dialog-form__control">
              {plan.width} × {plan.height} · 30 fps
            </span>
            <span className="dialog-form__label">Duration</span>
            <output className="dialog-form__control" aria-label="Duration">
              {estimate.duration.toFixed(2)} s
            </output>
            <span className="dialog-form__label">Estimated size</span>
            <output className="dialog-form__control" aria-label="Estimated size">
              {(estimate.bytes / 1_000_000).toFixed(1)} MB
            </output>
            {state.status === 'exporting' && (
              <>
                <span className="dialog-form__label">Progress</span>
                <progress
                  className="dialog-form__control"
                  aria-label="Export progress"
                  max={plan.frameCount}
                  value={state.completedFrames}
                />
              </>
            )}
          </div>
        )}
        {!plan && <p role="alert">Choose a 30 fps video timeline with a supported canvas size.</p>}
        {state.status === 'failed' && <p role="alert">{state.message}</p>}
        {state.status === 'saved' && <p role="status">MP4 exported.</p>}
        {state.status === 'cancelling' && <p role="status">Cancelling export…</p>}
      </div>
      <footer className="dialog__footer">
        <div className="dialog__actions">
          <Button disabled={state.status === 'cancelling'} onClick={cancel}>
            {busy ? 'Cancel export' : 'Close'}
          </Button>
          <Button
            variant="primary"
            disabled={!plan || busy}
            data-dialog-primary=""
            onClick={() => void run()}
          >
            Export…
          </Button>
        </div>
      </footer>
    </div>
  );
}

export const dialog: DialogDefinition = {
  id: VIDEO_EXPORT_DIALOG_ID,
  component: VideoExportDialog,
  width: 440,
};
