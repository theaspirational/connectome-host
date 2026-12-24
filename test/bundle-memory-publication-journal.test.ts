// The Host's durable side of an OKFy publication (publication-journal.ts).
// Fictional intents in a real Chronicle store only: no bundle, OKFy, provider,
// network or credentials.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { PublicationJournal, publicationRecordType, type PublicationIntent } from '../extensions/bundle-memory/publication-journal.js';

const NS = 'publication';
const TYPE = publicationRecordType(NS);
const hex = (seed: string, length = 64) => createHash('sha256').update(seed).digest('hex').slice(0, length);
const uuid = (n: number, kind = 'a') => `${kind.repeat(8)}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const op = (n: number) => uuid(n, 'b');
const intentOf = (n: number, over: Record<string, unknown> = {}) => ({
  version: 2, attempt: uuid(n), operation_id: op(n), request: hex(`request ${n}`), ref: 'refs/heads/main',
  old: hex(`old ${n}`, 40), new: hex(`new ${n}`, 40), epoch: { old: '0'.repeat(40), new: hex(`epoch ${n}`, 40) },
  memory: { length: 12_345, sha256: hex(`memory ${n}`) }, log: { length: 0, sha256: hex('') },
  plan: hex(`plan ${n}`), phase: 'intent', outcome: 'unknown', ...over,
}) as unknown as PublicationIntent;
const settled = { phase: 'settled', outcome: 'published' };
const fenced = { phase: 'fenced', outcome: 'not-published' };

let root: string;
let path: string;
let store: JsStore;
let journal: PublicationJournal;
const reopen = () => { store.close(); store = JsStore.open({ path }); journal = new PublicationJournal(store, NS); };
const count = () => store.getRecordIdsByType(TYPE).length;
const publish = (n: number, end: Record<string, unknown> = settled) => {
  journal.open(uuid(n), op(n));
  journal.record(uuid(n), intentOf(n));
  journal.record(uuid(n), intentOf(n, end));
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bm-publication-'));
  path = join(root, 'store');
  store = JsStore.create({ path });
  journal = new PublicationJournal(store, NS);
});
afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

describe('publication journal: what is kept', () => {
  test('the attempt, then the whole intent, are on disk when each call returns', () => {
    // A copy of the open store's files is what a killed process leaves.
    const copied = (name: string) => {
      const at = join(root, name);
      cpSync(path, at, { recursive: true });
      const other = JsStore.open({ path: at });
      try { return new PublicationJournal(other, NS).get(uuid(1)); } finally { other.close(); }
    };
    journal.open(uuid(1), op(1));
    expect(copied('opened')).toEqual({ attempt: uuid(1), operationId: op(1), intent: null, withdrawn: false });
    journal.record(uuid(1), intentOf(1));
    expect(copied('announced')).toEqual({ attempt: uuid(1), operationId: op(1), intent: intentOf(1), withdrawn: false });
  });

  test('sync comes after the record and before the return', () => {
    const calls: string[] = [];
    const j = new PublicationJournal({
      appendJson: (type: string, value: unknown) => { calls.push('append'); return store.appendJson(type, value); },
      sync: () => { calls.push('sync'); store.sync(); },
      getRecordIdsByType: (type: string) => store.getRecordIdsByType(type),
      getRecords: (ids: string[]) => store.getRecords(ids),
    } as never, NS);
    j.open(uuid(1), op(1));
    j.record(uuid(1), intentOf(1));
    expect(calls).toEqual(['append', 'sync', 'append', 'sync']);
  });

  test('published, settling and unpublished results survive a reopen; only settled ones stop being held', () => {
    publish(1);
    publish(2, fenced);
    publish(3, { phase: 'pending', outcome: 'published' });
    publish(4, { phase: 'diverged', outcome: 'published' });
    journal.open(uuid(5), op(5));
    journal.withdraw(uuid(5));
    journal.open(uuid(6), op(6));
    journal.record(uuid(6), intentOf(6));
    reopen();
    expect(journal.fault).toBeNull();
    expect(journal.get(uuid(1))?.intent).toEqual(intentOf(1, settled));
    expect(journal.get(uuid(2))?.intent).toEqual(intentOf(2, fenced));
    expect(journal.get(uuid(5))).toMatchObject({ intent: null, withdrawn: true });
    expect(journal.held().map(a => a.attempt)).toEqual([uuid(3), uuid(4), uuid(6)]);
    journal.record(uuid(3), intentOf(3, settled));
    expect(journal.held().map(a => a.attempt)).toEqual([uuid(4), uuid(6)]);
  });

  test('the same intent or result again adds nothing', () => {
    publish(1);
    const before = count();
    journal.record(uuid(1), intentOf(1, settled));
    expect(count()).toBe(before);
    journal.open(uuid(2), op(2));
    journal.record(uuid(2), intentOf(2));
    journal.record(uuid(2), intentOf(2));
    expect(count()).toBe(before + 2);
  });

  test('a branch cut before the attempt, and a deleted branch, forget nothing; another resident sees nothing', () => {
    store.appendJson('synthetic-message', { text: 'row' });
    const cut = store.currentSequence();
    store.createBranch('side');
    store.switchBranch('side');
    journal.open(uuid(1), op(1));
    journal.record(uuid(1), intentOf(1));
    store.createBranchAt('rewound', 'main', cut);
    store.switchBranch('rewound');
    store.deleteBranch('side');
    reopen();
    expect(store.currentBranch().name).toBe('rewound');
    expect(journal.held()).toEqual([{ attempt: uuid(1), operationId: op(1), intent: intentOf(1), withdrawn: false }]);
    expect(new PublicationJournal(store, 'someone-else').held()).toEqual([]);
  });

  test('a write costs the same at any history length', () => {
    const size = () => statSync(join(path, 'records.log')).size;
    const cost = (n: number) => { const from = size(); publish(n); return size() - from; };
    const first = cost(1);
    // Past 100 records, where an append_log state would have written a delta snapshot.
    for (let n = 2; n < 40; n++) publish(n);
    expect(Math.abs(cost(40) - first)).toBeLessThan(40);
    expect(first).toBeLessThan(1_800);
  }, 60_000);
});

describe('publication journal: what is refused', () => {
  const refused = (run: () => void, why: string) => {
    const before = count();
    expect(run).toThrow(why);
    expect(count()).toBe(before);
  };

  test('an intent without its opened attempt, for another one, or for another operation', () => {
    refused(() => journal.record(uuid(1), intentOf(1)), 'was not opened');
    journal.open(uuid(1), op(1));
    refused(() => journal.record(uuid(1), intentOf(2)), 'for another attempt');
    refused(() => journal.record(uuid(1), intentOf(1, { operation_id: op(2) })), 'for another operation');
    refused(() => journal.record(uuid(1), intentOf(1, settled)), 'an outcome without its intent');
    expect(journal.held()).toHaveLength(1);
  });

  test('any malformed, missing or additional field', () => {
    journal.open(uuid(1), op(1));
    const { plan: _plan, ...noPlan } = intentOf(1);
    const bad: unknown[] = [null, 'x', [], noPlan, ...[
      { version: 1 }, { version: 3 }, { files: ['notes/a.md'] }, { request: 'x' }, { ref: 'refs/okfy/epoch' }, { ref: 'refs/heads/a b' },
      { ref: `refs/heads/${'a'.repeat(300)}` }, { old: 'abc' }, { new: hex('old 1', 40) }, { new: hex('long') },
      { epoch: { old: '0'.repeat(40) } }, { epoch: { old: hex('e', 40), new: hex('e', 40) } },
      { memory: { length: -1, sha256: hex('') } }, { memory: { length: 1.5, sha256: hex('') } },
      { log: { length: 1, sha256: hex(''), text: 'content' } }, { plan: null },
      { phase: 'settled' }, { outcome: 'published' }, { outcome: 'toString' }, { phase: 'fenced', outcome: 'published' },
    ].map(over => intentOf(1, over))];
    for (const value of bad) refused(() => journal.record(uuid(1), value), 'Memory publication journal');
    expect(journal.fault).toBeNull();
    journal.record(uuid(1), intentOf(1));
  });

  test('another intent under the same attempt, a contradiction, and going back to unknown', () => {
    publish(1);
    refused(() => journal.record(uuid(1), intentOf(1)), 'contradicts');
    refused(() => journal.record(uuid(1), intentOf(1, fenced)), 'contradicts');
    refused(() => journal.record(uuid(1), intentOf(1, { ...settled, new: hex('other', 40) })), 'another intent');
    publish(2, fenced);
    refused(() => journal.record(uuid(2), intentOf(2, settled)), 'contradicts');
  });

  test('a used attempt ID, a published operation, and anything beside an attempt that is not settled', () => {
    publish(1);
    refused(() => journal.open(uuid(1), op(9)), 'used before');
    refused(() => journal.open(uuid(2), op(1)), 'already published');
    journal.open(uuid(3), op(3));
    refused(() => journal.open(uuid(4), op(4)), 'not settled');
    refused(() => journal.open(uuid(4), op(3)), 'not settled');
    journal.record(uuid(3), intentOf(3));
    reopen();
    refused(() => journal.open(uuid(4), op(4)), 'not settled');
    // The same operation may be sent again beside its held intent; both stay on record.
    journal.open(uuid(4), op(3));
    // It is the same write only with the same request.
    refused(() => journal.record(uuid(4), intentOf(4, { operation_id: op(3) })), 'another request');
    journal.record(uuid(4), intentOf(4, { operation_id: op(3), request: intentOf(3).request }));
    expect(journal.held().map(a => a.attempt)).toEqual([uuid(3), uuid(4)]);
  });

  test('an unpublished operation may be tried again with a new attempt', () => {
    publish(1, fenced);
    journal.open(uuid(2), op(1));
    expect(journal.get(uuid(1))?.intent).toEqual(intentOf(1, fenced));
  });

  test('a missing answer never closes an attempt; withdrawing one keeps every later intent out', () => {
    journal.open(uuid(1), op(1));
    reopen();
    expect(journal.held()).toHaveLength(1);
    journal.withdraw(uuid(1));
    refused(() => journal.record(uuid(1), intentOf(1)), 'was withdrawn');
    journal.open(uuid(2), op(1));
    journal.record(uuid(2), intentOf(2, { operation_id: op(1) }));
    refused(() => journal.withdraw(uuid(2)), 'has an intent');
  });
});

describe('publication journal: faults', () => {
  test('a failed write or sync is not acknowledged and stops writes until a reopen reads what is stored', () => {
    for (const failing of ['appendJson', 'sync'] as const) {
      const n = failing === 'sync' ? 2 : 1;
      let broken = false;
      const wrap = (name: 'appendJson' | 'sync') => (...args: unknown[]) => {
        if (broken && name === failing) throw new Error('disk');
        return (store[name] as (...a: unknown[]) => unknown).apply(store, args);
      };
      const j = new PublicationJournal({
        appendJson: wrap('appendJson'), sync: wrap('sync'),
        getRecordIdsByType: (t: string) => store.getRecordIdsByType(t), getRecords: (ids: string[]) => store.getRecords(ids),
      } as never, NS);
      j.open(uuid(n), op(n));
      broken = true;
      expect(() => j.record(uuid(n), intentOf(n))).toThrow('may or may not be stored');
      broken = false;
      expect(() => j.record(uuid(n), intentOf(n))).toThrow('writes are stopped');
      expect(() => j.withdraw(uuid(n))).toThrow('writes are stopped');
      reopen();
      // Append refused: no intent. Sync refused: the intent is there after all, and it is held as unknown.
      expect(journal.get(uuid(n))?.intent ?? null).toEqual(failing === 'sync' ? intentOf(n) : null);
      expect(journal.held()).toHaveLength(1);
      if (failing === 'appendJson') journal.withdraw(uuid(n));
    }
  });

  test('a stored record that is not understood stops writes at every reopen and hides no other attempt', () => {
    const records: unknown[] = [
      { kind: 'later-version', attempt: uuid(1) },
      { kind: 'result', attempt: uuid(1), plan: hex('another plan'), ...settled },
      { kind: 'result', attempt: uuid(1), plan: hex('plan 1'), ...settled, note: 'x' },
      { kind: 'intent', intent: intentOf(7) },
      null,
    ];
    for (const [i, record] of records.entries()) {
      store.close();
      rmSync(path, { recursive: true, force: true });
      store = JsStore.create({ path });
      journal = new PublicationJournal(store, NS);
      journal.open(uuid(1), op(1));
      journal.record(uuid(1), intentOf(1));
      store.appendJson(TYPE, record);
      for (let again = 0; again < 2; again++) {
        reopen();
        expect([i, journal.fault === null]).toEqual([i, false]);
        expect(journal.held().map(a => a.intent?.outcome)).toEqual(['unknown']);
        expect(() => journal.open(uuid(2), op(1))).toThrow('writes are stopped');
        expect(() => journal.record(uuid(1), intentOf(1, settled))).toThrow('writes are stopped');
        expect(() => journal.record(uuid(1), intentOf(1))).toThrow('writes are stopped');
      }
    }
  });
});
