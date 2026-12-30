import { useAppStore } from '../../state/store';

const panels = [
  { id: 'media', label: 'Media' },
  { id: 'preview', label: 'Preview' },
  { id: 'properties', label: 'Properties' },
  { id: 'timeline', label: 'Timeline' },
] as const;

export function VideoWorkspace() {
  const timeline = useAppStore(
    (state) => state.documents[state.activeDocumentId ?? '']?.doc.timeline,
  );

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
            <h2 id={`video-${id}-label`} className="caption">
              {label}
            </h2>
          </header>
          <div className="video-workspace__body">
            {id === 'timeline' && !timeline && <span>No timeline</span>}
          </div>
        </section>
      ))}
    </div>
  );
}
