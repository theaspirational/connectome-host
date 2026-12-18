/**
 * idle-delete-3: the committed proof of an idle Review delete (BundleStore.committedDirectWrite with the
 * pages the same operation rewrote), read from a git fixture shaped as the OKFy fork commits a delete.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BundleStore } from '../extensions/bundle-memory/bundle-store.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const OP = '0f0e0d0c-0b0a-4908-8706-050403020100';
const OLD = 'Meetings are on Thursdays at 10.\n';
const LINKING = 'See /notes/old.md.\n';
const REWRITTEN = 'See /notes/kept.md.\n';

function fixture(rows: (bases: { old: string; linking: string }) => Array<Record<string, unknown>>,
                 opts: { rewriteLinking?: boolean; alsoWrite?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'idle-delete-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
  const write = (path: string, text: string) => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); };
  git('init', '-q');
  write('notes/old.md', OLD);
  write('notes/linking.md', LINKING);
  write('notes/kept.md', 'Meetings are on Thursdays.\n');
  write('log.md', '# Log\n');
  write('meta/memory.jsonl', '');
  git('add', '-A');
  git('commit', '-q', '-m', 'seed');
  rmSync(join(dir, 'notes/old.md'));
  if (opts.rewriteLinking !== false) write('notes/linking.md', REWRITTEN);
  if (opts.alsoWrite) write(opts.alsoWrite, 'Changed too.\n');
  write('log.md', '# Log\n- deleted notes/old\n');
  write('meta/memory.jsonl', rows({ old: sha(OLD), linking: sha(LINKING) }).map((r) => JSON.stringify(r)).join('\n') + '\n');
  git('add', '-A');
  git('commit', '-q', '-m', `delete notes/old\n\nOkfy-Operation: ${OP}`);
  const store = new BundleStore({ bundlePath: dir, coreDir: 'core', notesDir: 'notes', dnaSha256: 'a'.repeat(64) } as never);
  return { store, head: git('rev-parse', 'HEAD'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const row = (target: string, base: string, version: string) =>
  ({ event: 'accept', origin: 'agent-direct', target, base_sha256: base, receipt: { id: OP, sha256: version } });
const goodRows = (b: { old: string; linking: string }) => [row('notes/old', b.old, 'absent'), row('notes/linking', b.linking, sha(REWRITTEN))];

describe('idle-delete-3: the committed proof of a delete', () => {
  test('the delete and the page it rewrote prove it; the page alone does not', () => {
    const f = fixture(goodRows);
    try {
      expect(f.store.committedDirectWrite(f.head, OP, 'notes/old', ['notes/linking'])).toMatchObject({
        kind: 'committed', baseSha256: sha(OLD), sha256: 'absent' });
      expect(f.store.committedDirectWrite(f.head, OP, 'notes/old')).toEqual({
        kind: 'invalid', reason: 'not exactly the expected committed receipt rows' });
      expect(() => f.store.committedDirectWrite(f.head, OP, 'notes/old', ['notes/old'])).toThrow('Expected distinct canonical concept IDs');
      expect(() => f.store.committedDirectWrite(f.head, OP, 'notes/old', ['notes/linking', 'notes/linking'])).toThrow('Expected distinct');
    } finally { f.cleanup(); }
  });

  test('a delete alone, with no page linking to it, is proved by its own row', () => {
    const f = fixture((b) => [row('notes/old', b.old, 'absent')], { rewriteLinking: false });
    try {
      expect(f.store.committedDirectWrite(f.head, OP, 'notes/old')).toMatchObject({ kind: 'committed', sha256: 'absent' });
    } finally { f.cleanup(); }
    const more = fixture((b) => [row('notes/old', b.old, 'absent')], { rewriteLinking: false, alsoWrite: 'notes/kept.md' });
    try {
      expect(more.store.committedDirectWrite(more.head, OP, 'notes/old')).toEqual({ kind: 'invalid', reason: 'operation commit changes other paths' });
    } finally { more.cleanup(); }
  });

  test('the proof does not hold when the commit changes a page no row names, or a row does not match its page', () => {
    const wrongVersion = fixture((b) => [row('notes/old', b.old, 'absent'), row('notes/linking', b.linking, sha('other'))]);
    try {
      expect(wrongVersion.store.committedDirectWrite(wrongVersion.head, OP, 'notes/old', ['notes/linking'])).toEqual({
        kind: 'invalid', reason: 'receipt does not match the committed concept transition' });
    } finally { wrongVersion.cleanup(); }
    const notDeleted = fixture((b) => [row('notes/old', b.old, sha(OLD)), row('notes/linking', b.linking, sha(REWRITTEN))]);
    try {
      expect(notDeleted.store.committedDirectWrite(notDeleted.head, OP, 'notes/old', ['notes/linking'])).toMatchObject({ kind: 'invalid' });
    } finally { notDeleted.cleanup(); }
  });
});

describe('idle move: the committed proof of a move', () => {
  test('the old ID gone, the new ID created with the page, and the page whose link was rewritten prove it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'idle-move-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
      const write = (path: string, text: string) => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); };
      git('init', '-q');
      write('notes/old.md', OLD);
      write('notes/linking.md', LINKING);
      write('log.md', '# Log\n');
      write('meta/memory.jsonl', '');
      git('add', '-A');
      git('commit', '-q', '-m', 'seed');
      rmSync(join(dir, 'notes/old.md'));
      write('notes/topic/new.md', OLD);
      write('notes/linking.md', 'See /notes/topic/new.md.\n');
      write('log.md', '# Log\n- moved notes/old\n');
      const rows = [
        row('notes/old', sha(OLD), 'absent'),
        { ...row('notes/topic/new', 'unused', sha(OLD)), base_sha256: null },
        row('notes/linking', sha(LINKING), sha('See /notes/topic/new.md.\n')),
      ];
      write('meta/memory.jsonl', rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      git('add', '-A');
      git('commit', '-q', '-m', `move notes/old\n\nOkfy-Operation: ${OP}`);
      const store = new BundleStore({ bundlePath: dir, coreDir: 'core', notesDir: 'notes', dnaSha256: 'a'.repeat(64) } as never);
      const head = git('rev-parse', 'HEAD');
      // The strategy names every base of the move but the page itself (its new ID among them), sorted.
      expect(store.committedDirectWrite(head, OP, 'notes/old', ['notes/linking', 'notes/topic/new']))
        .toMatchObject({ kind: 'committed', sha256: 'absent', baseSha256: sha(OLD) });
      expect(store.committedDirectWrite(head, OP, 'notes/old', ['notes/linking']).kind).toBe('invalid');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
