import { FILTER_LABELS } from '../../../core/filters/filters';
import { canApplyFilter } from '../../../state/actions/filters';
import { openDialog } from '../../../state/actions/ui';
import { FILTER_DIALOG_ID } from '../../dialogs/FilterDialog';
import type { MenuEntry } from '../menuModel';

export const items: readonly MenuEntry[] = (['sharpen', 'grain'] as const).map((kind, index) => ({
  id: 'filter.' + kind,
  menu: 'Filter',
  order: 20 + index * 10,
  label: FILTER_LABELS[kind] + '…',
  enabled: canApplyFilter,
  run: () => openDialog(FILTER_DIALOG_ID, { kind }),
}));
