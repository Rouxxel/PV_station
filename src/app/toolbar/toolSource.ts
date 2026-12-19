// The tool calls the toolbar and options bar make. The app uses the global registry; a harness
// can pass a registry built with `buildRegistry` from fixture tools instead.

import {
  activateTool,
  getTool,
  getToolOptions,
  getTools,
  setToolOption,
  type ToolRegistry,
} from '../../tools/registry';

export type ToolSource = Pick<ToolRegistry, 'tools' | 'get' | 'activate' | 'options' | 'setOption'>;

export const appToolSource: ToolSource = {
  get tools() {
    return getTools();
  },
  get: getTool,
  activate: activateTool,
  options: getToolOptions,
  setOption: setToolOption,
};
