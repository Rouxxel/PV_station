import { describe, expect, it } from 'vitest';

describe('unit test setup', () => {
  it('runs in the Node environment without a DOM', () => {
    expect(typeof globalThis.window).toBe('object'); // TEMP: intentional CI failure proof
    expect(typeof globalThis.document).toBe('undefined');
  });
});
