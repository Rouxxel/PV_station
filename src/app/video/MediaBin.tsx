import { useEffect, useRef, useState } from 'react';
import type { MediaId, MediaSource } from '../../core/video/timeline';
import { mediaAvailability, mediaFileName, type MediaAvailability } from '../../io/videoMedia';
import { editMediaSource } from '../../state/actions/videoMedia';
import { Button } from '../ui/Button';
import './MediaBin.css';

function sourceDetails(source: MediaSource): string {
  if (source.kind === 'still') return 'Still image';
  if (source.kind === 'audio') return 'Audio';
  return source.audio ? 'Video with audio' : 'Video only';
}

interface Props {
  sources: readonly MediaSource[];
  selectedVideo: MediaId | undefined;
  onSelectVideo: (sourceId: MediaId) => void;
}

export function MediaBin({ sources, selectedVideo, onSelectVideo }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [availability, setAvailability] = useState<ReadonlyMap<string, MediaAvailability>>();
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    let sequence = 0;
    function refresh() {
      const current = ++sequence;
      const paths = [...new Set(sources.map(({ path }) => path))];
      void Promise.all(
        paths.map(async (path) => [path, await mediaAvailability(path)] as const),
      ).then((results) => {
        if (sequence === current) setAvailability(new Map(results));
      });
    }
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      sequence += 1;
      window.removeEventListener('focus', refresh);
    };
  }, [sources]);

  async function select(sourceId?: MediaId) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      await editMediaSource(sourceId, controller.signal);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not open the media file.');
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <div className="media-bin">
      <div className="media-bin__actions">
        <Button disabled={busy} onClick={() => void select()}>
          Import Media
        </Button>
        {busy && <span role="status">Checking media…</span>}
      </div>
      {error && (
        <p className="media-bin__fault" role="alert">
          {error}
        </p>
      )}
      {sources.length === 0 ? (
        <p>No media imported</p>
      ) : (
        <ul className="media-bin__sources" aria-label="Imported media">
          {sources.map((source) => {
            const name = mediaFileName(source.path);
            const status = availability?.get(source.path);
            return (
              <li key={source.id} className="media-bin__source">
                {source.kind === 'video' ? (
                  <Button
                    className="media-bin__name video-preview__source-button"
                    title={source.path}
                    aria-label={`Preview ${name}`}
                    latched={selectedVideo === source.id}
                    onClick={() => onSelectVideo(source.id)}
                  >
                    {name}
                  </Button>
                ) : (
                  <div className="media-bin__name" title={source.path}>
                    {name}
                  </div>
                )}
                <div className="media-bin__details">
                  <span>{sourceDetails(source)}</span>
                  {status === 'missing' && <span className="media-bin__fault">Missing</span>}
                  {status === 'unavailable' && (
                    <span className="media-bin__fault">Unavailable</span>
                  )}
                  <Button
                    aria-label={`Relink ${name}`}
                    disabled={busy}
                    onClick={() => void select(source.id)}
                  >
                    Relink
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
