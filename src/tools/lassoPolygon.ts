// Polygonal Lasso (L / Shift+L): the lasso tool in polygon mode (see ./lasso.ts).

import { createLassoTool } from './lasso';
import type { Tool } from './types';

export const tool: Tool = createLassoTool('polygon');
