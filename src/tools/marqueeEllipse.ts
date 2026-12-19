// Elliptical Marquee (M / Shift+M): the marquee tool with an ellipse shape (see ./marquee.ts).

import { createMarqueeTool } from './marquee';
import type { Tool } from './types';

export const tool: Tool = createMarqueeTool('ellipse');
