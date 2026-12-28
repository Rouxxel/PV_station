import { afterEach, describe, expect, it } from 'vitest';
import {
  NativeError,
  VIRTUAL_APP_DATA_DIR,
  appDataDir,
  isNative,
  listDir,
  openFileDialog,
  readFile,
  removeFile,
  resetVirtualFileSystem,
  saveFileDialog,
  setDialogResponder,
  toNativeError,
  writeFileAtomic,
  type DialogRequest,
} from './native.ts';

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof NativeError) return error.code;
    throw error;
  }
  return 'resolved';
}

afterEach(() => {
  resetVirtualFileSystem();
  setDialogResponder(null);
});

describe('native bridge browser fallback', () => {
  it('runs outside Tauri in Node', () => {
    expect(isNative()).toBe(false);
  });

  it('round-trips bytes and replaces a file atomically', async () => {
    await writeFileAtomic('C:\\docs\\a.png', new Uint8Array([1, 2, 3]));
    expect(await readFile('C:/docs/a.png')).toEqual(new Uint8Array([1, 2, 3]));
    await writeFileAtomic('C:/docs/a.png', new Uint8Array([9]));
    expect(await readFile('C:\\docs\\a.png')).toEqual(new Uint8Array([9]));
  });

  it('copies bytes on write and read', async () => {
    const bytes = new Uint8Array([5, 6]);
    await writeFileAtomic('/f.bin', bytes);
    bytes[0] = 0;
    const read = await readFile('/f.bin');
    read[1] = 0;
    expect(await readFile('/f.bin')).toEqual(new Uint8Array([5, 6]));
  });

  it('can take ownership of the backing buffer when the writer opts in', async () => {
    const bytes = new Uint8Array([5, 6]);
    const alias = new Uint8Array(bytes.buffer);
    await writeFileAtomic('/recovery.pvs', bytes, { allowTransfer: true });
    expect(alias.byteLength).toBe(0);
    expect(await readFile('/recovery.pvs')).toEqual(new Uint8Array([5, 6]));
  });

  it('reports not-found for missing files and folders', async () => {
    expect(await codeOf(readFile('/missing.png'))).toBe('not-found');
    expect(await codeOf(removeFile('/missing.png'))).toBe('not-found');
    expect(await codeOf(listDir('/nowhere'))).toBe('not-found');
  });

  it('reports bad-request for an empty path', async () => {
    expect(await codeOf(readFile(''))).toBe('bad-request');
    expect(await codeOf(writeFileAtomic(' ', new Uint8Array()))).toBe('bad-request');
  });

  it('lists only the files directly in a folder, sorted', async () => {
    for (const name of ['b.pvs', 'a.pvs', 'sub/c.pvs', 'C.pvs']) {
      await writeFileAtomic(`/data/${name}`, new Uint8Array([1]));
    }
    expect(await listDir('/data')).toEqual(['C.pvs', 'a.pvs', 'b.pvs']);
    await removeFile('/data/a.pvs');
    expect(await listDir('/data/')).toEqual(['C.pvs', 'b.pvs']);
  });

  it('answers dialogs through the responder and cancels without one', async () => {
    const filters = [{ name: 'Images', extensions: ['png'] }];
    expect(await openFileDialog({ filters })).toBeNull();

    const requests: DialogRequest[] = [];
    setDialogResponder((request) => {
      requests.push(request);
      return request.kind === 'open' ? ['/x.png', '/y.png'] : '/out.png';
    });
    expect(await openFileDialog({ filters })).toBe('/x.png');
    expect(await openFileDialog({ filters, multiple: true })).toEqual(['/x.png', '/y.png']);
    expect(await saveFileDialog({ defaultPath: 'Untitled.png', filters })).toBe('/out.png');
    expect(requests).toEqual([
      { kind: 'open', filters, multiple: false },
      { kind: 'open', filters, multiple: true },
      { kind: 'save', defaultPath: 'Untitled.png', filters },
    ]);
  });

  it('returns a fixed virtual app data directory', async () => {
    expect(await appDataDir()).toBe(VIRTUAL_APP_DATA_DIR);
  });

  it('maps native error labels to codes, unknown failures to io-error', () => {
    expect(toNativeError('permission-denied').code).toBe('permission-denied');
    expect(toNativeError('not-found').code).toBe('not-found');
    expect(toNativeError(new Error('boom')).code).toBe('io-error');
    expect(toNativeError('C:\\secret\\path').message).not.toContain('secret');
  });
});
