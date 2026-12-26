// compileReadDigest beside agent-framework's storedBodyDigest: the same members, but not the same digest, and why the first is kept.
import { expect, test } from 'bun:test';
import { storedBodyDigest } from '@animalabs/agent-framework';
import { compileReadDigest } from '../extensions/bundle-memory/native-review.js';

const row = (content: unknown[]) => ({ id: '7', participant: 'User', content }) as never as Parameters<typeof compileReadDigest>[0] & Parameters<typeof storedBodyDigest>[0][number];

test('a field that is undefined is no change of a row for compileReadDigest; for storedBodyDigest it is one', () => {
  const [bare, set] = [row([{ type: 'text', text: 'a' }]), row([{ type: 'text', text: 'a', cacheControl: undefined }])];
  expect(compileReadDigest(set)).toBe(compileReadDigest(bare));
  expect(storedBodyDigest([set])).not.toBe(storedBodyDigest([bare]));
  // What JSON cannot carry gives no digest here, and is taken for null there.
  expect(compileReadDigest(row([{ type: 'text', text: Number.NaN }]))).toBeUndefined();
  expect(storedBodyDigest([row([{ type: 'text', text: Number.NaN }])])).toBe(storedBodyDigest([row([{ type: 'text', text: null }])]));
});
