import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncPath } from '../src/sync-path.js';

test('a file, a directory and nothing there', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-path-'));
  try {
    writeFileSync(join(dir, 'a'), 'a');
    syncPath(join(dir, 'a'));
    syncPath(dir);
    expect(() => syncPath(join(dir, 'none'))).toThrow('ENOENT');
  } finally {
    rmSync(dir, { recursive: true });
  }
});
