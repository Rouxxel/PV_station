import { describe, expect, it } from 'vitest';
import { titleText } from './ConfirmDialog';

describe('titleText', () => {
  it('keeps a plain title as it is', () => {
    expect(titleText('CANNOT OPEN FILE')).toBe('CANNOT OPEN FILE');
  });

  it('quotes the name in its real case and appends the suffix', () => {
    expect(titleText({ label: 'CANNOT OPEN', name: 'Photo.png' })).toBe('CANNOT OPEN "Photo.png"');
    expect(titleText({ label: 'SAVE CHANGES TO', name: 'Untitled-1', suffix: '?' })).toBe(
      'SAVE CHANGES TO "Untitled-1"?',
    );
  });
});
