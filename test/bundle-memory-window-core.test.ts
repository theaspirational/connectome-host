// Under gitPublication a core file that somebody edits, or another Host is replacing, stops no turn and no start: the
// next window has the confirmed core all the same. A real Chronicle store and Git bundle, a scripted OKFy, no provider.
import './bundle-memory-host.js';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { page, provision, startHost, update, type PlanHost, type World } from './fixtures/publication-plan-host.js';

let w: World;
const hosts: PlanHost[] = [];
const start = async () => { const h = await startHost(w); hosts.push(h); return h; };
const edit = (text: string | Buffer) => writeFileSync(join(w.bundle, 'core/standing.md'), text);
const standing = (core: { files: Array<{ relativePath: string; content: string }> }) =>
  core.files.find(file => file.relativePath === 'core/standing.md')!.content;
/** What a turn does at the start of a window: gather the pack, then select on it. */
const newWindow = (h: PlanHost): string => {
  const pending = h.coordinator.getPendingGeneration();
  const text = h.coordinator.pack(pending !== null);
  (h.coordinator as unknown as { gatheredPending: unknown }).gatheredPending = pending;
  (h.strategy as unknown as { activateRollover(at: number): void }).activateRollover(h.strategy.getState().anchor);
  return text;
};
const alerts = (h: PlanHost) => h.notices.filter(notice => notice.startsWith('bundle-disk-core-unavailable')).map(notice => notice.split(':')[0]);

beforeEach(() => { w = provision(realpathSync(mkdtempSync(join(tmpdir(), 'bm-window-core-')))); });
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop();
  rmSync(w.root, { recursive: true, force: true });
});

test('a draft in core, or half a file, while a published generation waits: the window starts with what was published', async () => {
  let h = await start();
  expect(await h.review([update(w, 'core/standing', 'Published.')])).toMatchObject({ ok: true });
  await h.stop();
  h = await start();                        // credits the plan: its generation waits for the next window
  await h.look();
  await h.stop();
  const published = w.text('core/standing');
  for (const text of [page('A draft of mine.'), Buffer.from([0xff, 0xfe])]) {
    edit(text);
    h = await start();                      // the start itself, with the draft there
    expect(h.strategy.getState().pendingGeneration).toMatchObject({ gitCommit: w.head() });
    expect(standing(h.coordinator.windowCore())).toContain('Published.');
    if (typeof text !== 'string') break;
    await h.stop();
  }
  expect(newWindow(h)).toContain('Published.');
  expect(h.coordinator.getPendingGeneration()).toBeNull();
  expect(h.strategy.getState().activeGeneration.gitCommit).toBe(w.head());
  expect(h.coordinator.pack()).toContain('Published.');
  // The next window, with nothing pending: the core in use. The person is told once, and a Review still waits for the files.
  expect(newWindow(h)).toContain('Published.');
  expect(alerts(h)).toEqual(['bundle-disk-core-unavailable']);
  expect(() => h.coordinator.confirmedDiskCore()).toThrow('Memory pack unavailable');
  edit(published);
  newWindow(h);
  expect(alerts(h)).toEqual(['bundle-disk-core-unavailable', 'bundle-disk-core-unavailable-clear']);
}, 60_000);

test('a generation whose commit does not have its core is not made up: refused as before', async () => {
  const h = await start();
  edit(page('A draft of mine.'));
  h.coordinator.setPendingGeneration({ ...h.coordinator.getActiveGeneration(), createdAt: 0, provenance: [], gitCommit: w.head(), coreSha256: '0'.repeat(64) } as never);
  expect(() => h.coordinator.pack(true)).toThrow('Out-of-band core change');
}, 60_000);
