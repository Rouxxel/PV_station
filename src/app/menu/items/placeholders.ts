// Filter and AI menus: visible so the product shape is clear, disabled until their phase lands.

import type { MenuEntry, MenuName } from '../menuModel';

const LATER = 'COMING IN A LATER PHASE';

function later(menu: MenuName, id: string, label: string, order: number): MenuEntry {
  return {
    id: `${menu.toLowerCase()}.${id}`,
    menu,
    order,
    label,
    disabledReason: LATER,
    run: () => {},
  };
}

export const items: readonly MenuEntry[] = [
  later('Filter', 'blur', 'Blur…', 10),
  later('Filter', 'sharpen', 'Sharpen…', 20),
  later('Filter', 'noise', 'Noise…', 30),
  later('AI', 'remove-background', 'Remove Background…', 10),
  later('AI', 'upscale', 'Upscale…', 20),
  later('AI', 'generative-fill', 'Generative Fill…', 30),
  later('AI', 'relight', 'Relight…', 40),
];
