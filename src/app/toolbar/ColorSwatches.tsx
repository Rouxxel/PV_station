import { useStore } from 'zustand';
import { resetColors, swapColors } from '../../state/actions/colors';
import { getAppStore, type AppStore } from '../../state/store';
import { openColorPicker } from '../dialogs/ColorPickerDialog.tsx';
import { useTooltip } from './tooltip.tsx';

export type ColorSlot = 'fg' | 'bg';

export interface ColorSwatchesProps {
  store?: AppStore;
  /** Called when a swatch is clicked. Default: opens the colour picker on that colour. */
  onPick?: (slot: ColorSlot) => void;
}

/**
 * Foreground/background swatches in the Photoshop layout: foreground square overlapping the
 * background square, swap in the top-right corner, reset to black/white in the bottom-left.
 */
export function ColorSwatches({
  store = getAppStore(),
  onPick = (slot) => openColorPicker(slot, store),
}: ColorSwatchesProps) {
  const colors = useStore(store, (state) => state.colors);
  const { trigger, tooltip } = useTooltip();

  return (
    <div className="swatches" data-testid="color-swatches" role="group" aria-label="Colours">
      <button
        type="button"
        className="swatches__swatch swatches__swatch--bg"
        data-testid="swatch-bg"
        data-color={colors.bg}
        aria-label={`Background colour ${colors.bg}`}
        style={{ backgroundColor: colors.bg }}
        onClick={() => onPick('bg')}
        {...trigger('BACKGROUND')}
      />
      <button
        type="button"
        className="swatches__swatch swatches__swatch--fg"
        data-testid="swatch-fg"
        data-color={colors.fg}
        aria-label={`Foreground colour ${colors.fg}`}
        style={{ backgroundColor: colors.fg }}
        onClick={() => onPick('fg')}
        {...trigger('FOREGROUND')}
      />
      <button
        type="button"
        className="swatches__mini swatches__mini--swap"
        aria-label="Swap colours"
        aria-keyshortcuts="X"
        onClick={() => swapColors(store)}
        {...trigger('SWAP (X)')}
      >
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="M3 3.5H8.5V9M4.5 2L3 3.5L4.5 5M7 7.5L8.5 9L10 7.5" />
        </svg>
      </button>
      <button
        type="button"
        className="swatches__mini swatches__mini--reset"
        aria-label="Reset colours"
        aria-keyshortcuts="D"
        onClick={() => resetColors(store)}
        {...trigger('RESET (D)')}
      >
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="M1.5 1.5H7.5V7.5H1.5ZM7.5 4.5H10.5V10.5H4.5V7.5" />
        </svg>
      </button>
      {tooltip}
    </div>
  );
}
