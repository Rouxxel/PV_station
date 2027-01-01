import { useRef, useState } from 'react';
import { createVideoExportPlan } from '../../core/video/exportPlan';
import { quickCutSource, quickCutTrack } from '../../core/video/quickCut';
import type { MediaId } from '../../core/video/timeline';
import { enableTimeline } from '../../state/actions/documents';
import { openDialog } from '../../state/actions/ui';
import { useAppStore } from '../../state/store';
import { VIDEO_EXPORT_DIALOG_ID } from '../dialogs/VideoExportDialog';
import { Button } from '../ui/Button';
import { MediaBin } from './MediaBin';
import { QuickCutControls, QuickCutPreview } from './QuickCutControls';
import { VideoPreview } from './VideoPreview';

const panels = [
  { id: 'media', label: 'Media' },
  { id: 'preview', label: 'Preview' },
  { id: 'properties', label: 'Properties' },
  { id: 'timeline', label: 'Timeline' },
] as const;

export function VideoWorkspace() {
  const doc = useAppStore((state) => state.documents[state.activeDocumentId ?? '']?.doc);
  return <VideoWorkspaceDocument key={doc?.id} />;
}

function VideoWorkspaceDocument() {
  const doc = useAppStore((state) => state.documents[state.activeDocumentId ?? '']?.doc);
  const timeline = doc?.timeline;
  const track = timeline ? quickCutTrack(timeline) : undefined;
  const editedSource = timeline ? quickCutSource(timeline) : undefined;
  const canExport = doc && timeline && createVideoExportPlan(timeline, doc.width, doc.height);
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
                onSelectVideo={(sourceId) => setSelection({ documentId: doc.id, sourceId })}
              />
            )}
            {id === 'preview' &&
              (doc &&
              timeline &&
              editedSource &&
              track &&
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
            {id === 'timeline' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-2)' }}>
                <span>
                  {timeline
                    ? timeline.frameTimeBase.denominator / timeline.frameTimeBase.numerator + ' fps'
                    : 'No timeline'}
                </span>
                {timeline && (
                  <QuickCutControls
                    timeline={timeline}
                    frame={frame}
                    sourceToAdd={source?.kind === 'video' ? source : undefined}
                  />
                )}
                {canExport && (
                  <Button onClick={() => openDialog(VIDEO_EXPORT_DIALOG_ID)}>Export MP4</Button>
                )}
                {doc && !timeline && (
                  <Button
                    onClick={() => {
                      if (enableTimeline()) timelineHeading.current?.focus();
                    }}
                  >
                    Enable Timeline
                  </Button>
                )}
              </div>
            )}
          </div>
        </section>
      ))}
    </div>
  );
}
