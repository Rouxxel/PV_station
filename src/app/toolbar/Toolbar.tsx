import { useState, type ReactNode } from 'react';
import { useStore } from 'zustand';
import { getAppStore, type AppStore } from '../../state/store';
import type { Tool } from '../../tools/types';
import { Button } from '../ui/Button.tsx';
import { ColorSwatches } from './ColorSwatches.tsx';
import { appToolSource, type ToolSource } from './toolSource.ts';
import { useTooltip } from './tooltip.tsx';
import './toolbar.css';

/** Monoline 16px icons (1.5px stroke, square caps, miter joins), keyed by `Tool.icon`. */
const ICONS: Record<string, ReactNode> = {
  move: <path d="M8 2V14M2 8H14M6 4L8 2L10 4M6 12L8 14L10 12M4 6L2 8L4 10M12 6L14 8L12 10" />,
  hand: <path d="M5.5 10.5V4M8 8V2.5M10.5 8V3.5M13 5.5V10.5L11 14.5H6.5L3 10.5L4 9.5L5.5 10.5" />,
  zoom: <path d="M6.5 2A4.5 4.5 0 1 1 6.5 11A4.5 4.5 0 1 1 6.5 2ZM10 10L14.5 14.5" />,
  brush: (
    <path d="M14 2L7.5 8.5M7.5 8.5L9.5 10.5M7.5 8.5C5.5 8.5 4.5 9.5 4.5 11.5C4.5 13 3.5 14 2 14C5 14.5 9 14 9.5 10.5" />
  ),
  eraser: <path d="M9.5 2.5L14 7L7.5 13.5H4.5L2 11L9.5 2.5ZM5.5 6.5L10 11M7.5 13.5H14.5" />,
  'marquee-rect': (
    <path d="M2.5 2.5H5M7 2.5H9M11 2.5H13.5V5M13.5 7V9M13.5 11V13.5H11M9 13.5H7M5 13.5H2.5V11M2.5 9V7M2.5 5V2.5" />
  ),
  'marquee-ellipse': (
    <path d="M8 2.5A6 5.5 0 0 1 12.5 4.5M13.9 7A6 5.5 0 0 1 13.5 10M11.5 12.5A6 5.5 0 0 1 6 13.4M3.8 11.8A6 5.5 0 0 1 2.1 8M2.6 5.5A6 5.5 0 0 1 5.5 3" />
  ),
  lasso: (
    <path d="M8 2.5C11.6 2.5 14 4.3 14 6.5S11.6 10.5 8 10.5S2 8.7 2 6.5S4.4 2.5 8 2.5ZM4.5 9.5L4 11.5C3.8 12.6 4.6 13.5 5.7 13.5H6.5" />
  ),
  'lasso-polygon': <path d="M2.5 9L5 2.5L13.5 4.5L11 11L7 9ZM7 9L5.5 13.5" />,
  'magic-wand': <path d="M2.5 13.5L8.5 7.5M11.5 1.5V2.5M11.5 6.5V7.5M8.5 4.5H9.5M13.5 4.5H14.5" />,
  eyedropper: (
    <path d="M8 5L3 10V12H5L10 7M7 4L12 9M9 6L11.5 3.5A1.414 1.414 0 0 1 13.5 5.5L11 8M3 12L2 13" />
  ),
  // A frame whose hatching tightens from left to right: a ramp without a filled gradient.
  gradient: <path d="M2.5 3.5H13.5V12.5H2.5ZM6 3.5V12.5M9 3.5V12.5M11 3.5V12.5" />,
  // A tipped bucket (a diamond with its paint level and handle) and a drip.
  'paint-bucket': <path d="M7.5 2.5L12.5 7.5L8 12L3 7ZM3 7H12.5M5.5 4.5L3.5 2.5M14 10V12.5" />,
  // Two interlocking crop corners.
  crop: <path d="M4.5 1.5V11.5H14.5M1.5 4.5H11.5V14.5" />,
};

function ToolIcon({ tool }: { tool: Tool }) {
  const icon = tool.icon === undefined ? undefined : ICONS[tool.icon];
  if (icon === undefined) {
    return (
      <span className="toolbar__letter" aria-hidden="true">
        {tool.label.charAt(0)}
      </span>
    );
  }
  return (
    <svg className="toolbar__icon" viewBox="0 0 16 16" aria-hidden="true">
      {icon}
    </svg>
  );
}

/**
 * Toolbar slots in registry order: a grouped tool's slot sits where its first member does.
 * Hidden tools (modes entered from a command, e.g. Free Transform) get no slot.
 */
function toolSlots(tools: readonly Tool[]): Tool[][] {
  const slots: Tool[][] = [];
  const byGroup = new Map<string, Tool[]>();
  for (const tool of tools) {
    if (tool.hidden) continue;
    if (tool.group === undefined) {
      slots.push([tool]);
      continue;
    }
    const members = byGroup.get(tool.group);
    if (members) {
      members.push(tool);
    } else {
      const created = [tool];
      byGroup.set(tool.group, created);
      slots.push(created);
    }
  }
  return slots;
}

/** Tooltip text: `NAME (KEY)`, or just `NAME` for a tool without a shortcut. */
export function toolTooltip(tool: Tool): string {
  const name = tool.label.toUpperCase();
  return tool.shortcut ? `${name} (${tool.shortcut.keys})` : name;
}

export interface ToolbarProps {
  source?: ToolSource;
  store?: AppStore;
}

/**
 * The vertical tool strip (AESTHETICS.md §4.5, §5.1): one 28×28 icon button per slot, the
 * active tool latched with the orange bar on its left edge, colour swatches at the bottom.
 */
export function Toolbar({ source = appToolSource, store = getAppStore() }: ToolbarProps) {
  const activeToolId = useStore(store, (state) => state.activeToolId);
  const { trigger, tooltip } = useTooltip();
  // Group name -> its most recently active member, shown while another slot is active.
  const [lastUsed, setLastUsed] = useState<Record<string, string>>({});
  const active = source.get(activeToolId);
  if (active?.group !== undefined && lastUsed[active.group] !== active.id) {
    setLastUsed({ ...lastUsed, [active.group]: active.id });
  }

  return (
    <section
      className="slot slot--toolbar grain toolbar"
      data-slot="toolbar"
      aria-label="Tools"
      role="toolbar"
      aria-orientation="vertical"
    >
      <div className="toolbar__tools">
        {toolSlots(source.tools).map((members) => {
          const group = members[0]!.group;
          const shown =
            members.find((t) => t.id === activeToolId) ??
            members.find((t) => group !== undefined && t.id === lastUsed[group]) ??
            members[0]!;
          return (
            <Button
              key={group === undefined ? `tool.${shown.id}` : `group.${group}`}
              variant="icon"
              className="toolbar__button"
              data-tool={shown.id}
              data-group={group}
              aria-label={shown.label}
              aria-keyshortcuts={shown.shortcut?.keys}
              latched={shown.id === activeToolId}
              onClick={() => source.activate(shown.id, store)}
              {...trigger(toolTooltip(shown))}
            >
              <ToolIcon tool={shown} />
            </Button>
          );
        })}
      </div>
      <ColorSwatches store={store} />
      {tooltip}
    </section>
  );
}
