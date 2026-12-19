import {
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

/** Hover delay before a tooltip appears (AESTHETICS.md §5.7); it disappears instantly. */
export const TOOLTIP_DELAY_MS = 400;
const TOOLTIP_HEIGHT = 24;
const TOOLTIP_GAP = 4;

interface Tip {
  text: string;
  left: number;
  top: number;
}

/** Events a tooltip trigger forwards (spread onto the trigger element). */
export interface TooltipTriggerProps {
  onPointerEnter(event: PointerEvent<HTMLElement>): void;
  onPointerLeave(): void;
  onPointerDown(): void;
  onFocus(event: FocusEvent<HTMLElement>): void;
  onBlur(): void;
}

/**
 * Mono tooltips placed to the right of their trigger: after 400ms of hover or on keyboard focus,
 * hidden on leave, press or blur. The tooltip is portalled to <body> so clipped or isolated
 * slots cannot cover it.
 */
export function useTooltip(): { trigger(text: string): TooltipTriggerProps; tooltip: ReactNode } {
  const [tip, setTip] = useState<Tip | null>(null);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const place = (element: HTMLElement, text: string) => {
    const rect = element.getBoundingClientRect();
    setTip({
      text,
      left: Math.round(rect.right + TOOLTIP_GAP),
      top: Math.round(rect.top + (rect.height - TOOLTIP_HEIGHT) / 2),
    });
  };

  const hide = () => {
    window.clearTimeout(timer.current);
    setTip(null);
  };

  const trigger = (text: string): TooltipTriggerProps => ({
    onPointerEnter(event) {
      const element = event.currentTarget;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => place(element, text), TOOLTIP_DELAY_MS);
    },
    onPointerLeave: hide,
    onPointerDown: hide,
    onFocus(event) {
      if (event.currentTarget.matches(':focus-visible')) place(event.currentTarget, text);
    },
    onBlur: hide,
  });

  const tooltip =
    tip === null
      ? null
      : createPortal(
          <div className="tooltip" role="tooltip" style={{ left: tip.left, top: tip.top }}>
            {tip.text}
          </div>,
          document.body,
        );

  return { trigger, tooltip };
}
