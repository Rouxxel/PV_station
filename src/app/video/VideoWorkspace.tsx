import { useRef, useState } from 'react';
import type { MediaId } from '../../core/video/timeline';
import { enableTimeline } from '../../state/actions/documents';
import { useAppStore } from '../../state/store';
import { Button } from '../ui/Button';
import { MediaBin } from './MediaBin';
import { VideoPreview } from './VideoPreview';

const panels = [
  { id: 'media', label: 'Media' },
  { id: 'preview', label: 'Preview' },
  { id: 'properties', label: 'Properties' },
  { id: 'timeline', label: 'Timeline' },
] as const;

export function VideoWorkspace() {
  const doc = useAppStore((state) => state.documents[state.activeDocumentId ?? '']?.doc);
  const timeline = doc?.timeline;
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
              (doc && timeline && source?.kind === 'video' ? (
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
