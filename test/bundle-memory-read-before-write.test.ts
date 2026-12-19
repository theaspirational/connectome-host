// Read-Before-Write configuration and the decision parser. The pinned-OKFy integration tests that drove the
// Review outside the native pass through the old sample recipe were removed with that lane (the sample is a
// native v1 recipe now); the native Review's read-before-write rules are covered by the native Review tests.
import './bundle-memory-host.js';
import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_READ_BEFORE_WRITE_LIMITS,
  parseReadBeforeWriteStep,
  resolveBundleMemoryConfig,
  type ReadBeforeWriteConfig,
} from '../extensions/bundle-memory/index.js';

describe('Bundle Memory Read-Before-Write — Config & Parser Validation', () => {
  const validPin = 'b'.repeat(64);

  test('defaults to disabled and strictly validates opt-in bounds and unknown keys', () => {
    expect(resolveBundleMemoryConfig({ bundlePath: '/tmp/b', dnaSha256: validPin }).readBeforeWrite).toEqual({
      enabled: false,
    });
    expect(
      resolveBundleMemoryConfig({ bundlePath: '/tmp/b', dnaSha256: validPin, readBeforeWrite: false }).readBeforeWrite,
    ).toEqual({ enabled: false });
    expect(
      resolveBundleMemoryConfig({ bundlePath: '/tmp/b', dnaSha256: validPin, readBeforeWrite: { enabled: false } })
        .readBeforeWrite,
    ).toEqual({ enabled: false });

    expect(
      resolveBundleMemoryConfig({ bundlePath: '/tmp/b', dnaSha256: validPin, readBeforeWrite: { enabled: true } })
        .readBeforeWrite,
    ).toEqual({
      enabled: true,
      ...DEFAULT_READ_BEFORE_WRITE_LIMITS,
    });

    expect(
      resolveBundleMemoryConfig({
        bundlePath: '/tmp/b',
        dnaSha256: validPin,
        readBeforeWrite: {
          enabled: true,
          maxReadCalls: 4,
          maxRounds: 3,
          maxQueryHits: 3,
          maxQueryTokens: 1000,
          maxShowChars: 2000,
        },
      }).readBeforeWrite,
    ).toEqual({
      enabled: true,
      maxReadCalls: 4,
      maxRounds: 3,
      maxQueryHits: 3,
      maxQueryTokens: 1000,
      maxShowChars: 2000,
    });

    expect(() =>
      resolveBundleMemoryConfig({
        bundlePath: '/tmp/b',
        dnaSha256: validPin,
        readBeforeWrite: { enabled: true, maxReadCalls: 0 },
      }),
    ).toThrow(/maxReadCalls/);

    expect(() =>
      resolveBundleMemoryConfig({
        bundlePath: '/tmp/b',
        dnaSha256: validPin,
        readBeforeWrite: { enabled: true, maxRounds: 1 },
      }),
    ).toThrow(/maxRounds/);

    expect(() =>
      resolveBundleMemoryConfig({
        bundlePath: '/tmp/b',
        dnaSha256: validPin,
        readBeforeWrite: { enabled: true, maxShowChars: 100 },
      }),
    ).toThrow(/maxShowChars/);

    expect(() =>
      resolveBundleMemoryConfig({
        bundlePath: '/tmp/b',
        dnaSha256: validPin,
        readBeforeWrite: { enabled: true, allowDelete: true } as unknown as ReadBeforeWriteConfig,
      }),
    ).toThrow(/unknown option "allowDelete"/);
  });

  test('parseReadBeforeWriteStep rejects destructive delete/reorganize, DNA targets, unknown keys, and multi-note plans', () => {
    expect(
      parseReadBeforeWriteStep(JSON.stringify({ action: 'no_change', summary: 'Nothing durable', candidates: [] })),
    ).toEqual({ action: 'no_change', summary: 'Nothing durable', candidates: [] });

    expect(
      parseReadBeforeWriteStep(
        '```json\n' +
          JSON.stringify({
            action: 'lookup',
            candidates: ['Harbor Watch pier'],
            queries: [{ text: 'Harbor Watch' }],
            shows: ['notes/harbor-watch'],
          }) +
          '\n```',
      ),
    ).toEqual({
      action: 'lookup',
      summary: '',
      candidates: ['Harbor Watch pier'],
      queries: [{ text: 'Harbor Watch' }],
      shows: ['notes/harbor-watch'],
    });

    // Rejects destructive actions
    for (const badAction of ['delete', 'reorganize', 'move', 'merge', 'split', 'write']) {
      expect(() => parseReadBeforeWriteStep(JSON.stringify({ action: badAction }))).toThrow(/Unsupported/);
    }

    // Rejects delete mode or null content
    expect(() =>
      parseReadBeforeWriteStep(
        JSON.stringify({
          action: 'plan',
          updates: [{ path: 'notes/harbor-watch', mode: 'delete', content: 'x' }],
        }),
      ),
    ).toThrow(/Unsupported update mode/);
    expect(() =>
      parseReadBeforeWriteStep(
        JSON.stringify({
          action: 'plan',
          updates: [{ path: 'notes/harbor-watch', mode: 'update', content: null }],
        }),
      ),
    ).toThrow(/delete is not supported/);

    // Rejects multi-note plan (preserves single-update pilot limit)
    expect(() =>
      parseReadBeforeWriteStep(
        JSON.stringify({
          action: 'plan',
          updates: [
            { path: 'notes/one', mode: 'create', content: 'body 1' },
            { path: 'notes/two', mode: 'create', content: 'body 2' },
          ],
        }),
      ),
    ).toThrow(/at most one concept/);

    // Rejects DNA lookup and DNA edit
    expect(() =>
      parseReadBeforeWriteStep(JSON.stringify({ action: 'lookup', shows: ['dna/10-discipline'] })),
    ).toThrow(/protected DNA/);
    expect(() =>
      parseReadBeforeWriteStep(
        JSON.stringify({
          action: 'plan',
          updates: [{ path: 'dna/10-discipline', mode: 'update', content: 'tamper' }],
        }),
      ),
    ).toThrow(/protected DNA/);
  });
});
