import { useEffect, type MouseEvent } from 'react';
import { activateDocument } from '../../state/actions/documents';
import { useAppStore, type AppState } from '../../state/store';
import { requestCloseDocument } from '../menu/items/file-document';
import './DocumentTabs.css';

const APP_NAME = 'PV Station';

interface TabInfo {
  id: string;
  name: string;
  dirty: boolean;
}

// Serialised to a string so the selector result is stable: re-renders only when a tab's id, name
// or dirty flag changes, not on every document edit.
function tabsKey(state: AppState): string {
  return JSON.stringify(
    state.documentOrder.map((id) => {
      const entry = state.documents[id];
      return [id, entry?.doc.name ?? '', entry?.dirty ?? false];
    }),
  );
}

function parseTabs(key: string): TabInfo[] {
  return (JSON.parse(key) as [string, string, boolean][]).map(([id, name, dirty]) => ({
    id,
    name,
    dirty,
  }));
}

/** `<name>[*] — PV Station` for the active document, `PV Station` without one. */
export function windowTitle(active: TabInfo | undefined): string {
  return active ? `${active.name}${active.dirty ? '*' : ''} \u2014 ${APP_NAME}` : APP_NAME;
}

/**
 * One tab per open document in tab order: click activates, the × button or a middle-click
 * closes (asking first when there are unsaved changes). Also keeps the window title in sync.
 */
export function DocumentTabs() {
  const key = useAppStore(tabsKey);
  const activeId = useAppStore((state) => state.activeDocumentId);
  const tabs = parseTabs(key);
  const title = windowTitle(tabs.find((tab) => tab.id === activeId));

  useEffect(() => {
    document.title = title;
  }, [title]);

  if (tabs.length === 0) {
    return (
      <section className="slot slot--tabs" data-slot="tabs" aria-label="Document tabs">
        <span className="caption">NO DOCUMENT</span>
      </section>
    );
  }

  return (
    <section className="slot slot--tabs doc-tabs" data-slot="tabs" aria-label="Document tabs">
      <div className="doc-tabs__list" role="tablist" aria-label="Open documents">
        {tabs.map((tab) => {
          const active = tab.id === activeId;
          const label = `${tab.name}${tab.dirty ? '*' : ''}`;
          const onAuxClick = (event: MouseEvent) => {
            if (event.button !== 1) return;
            event.preventDefault();
            requestCloseDocument(tab.id);
          };
          return (
            <div
              key={tab.id}
              className="doc-tab"
              role="presentation"
              data-doc-id={tab.id}
              data-active={active ? '' : undefined}
              title={label}
              // Middle button: no autoscroll, close on release.
              onMouseDown={(event) => {
                if (event.button === 1) event.preventDefault();
              }}
              onAuxClick={onAuxClick}
            >
              <button
                type="button"
                className="doc-tab__name"
                role="tab"
                aria-selected={active}
                aria-label={label}
                onClick={() => activateDocument(tab.id)}
              >
                <span className="doc-tab__text">{tab.name}</span>
                {tab.dirty ? (
                  <span className="doc-tab__dirty" aria-hidden="true">
                    *
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                className="doc-tab__close"
                aria-label={`Close ${tab.name}`}
                onClick={() => requestCloseDocument(tab.id)}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                </svg>
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
