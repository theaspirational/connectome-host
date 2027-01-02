/**
 * the core snapshot's prompt text carries each
 * concept's heading and Markdown body only. OKFy's YAML frontmatter
 * (type, title, description, identity, generated, evidence.ref) stays in the
 * file bytes and in the snapshot digest, unchanged. Offline.
 */
import { hostText } from '../extensions/bundle-memory/review-prompts.js';
import './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BundleMemoryCoordinator, resolveBundleMemoryConfig } from '../extensions/bundle-memory/index.js';
import { conceptBody, snapshot } from '../extensions/bundle-memory/bundle-store.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const REF = JSON.stringify(Array.from({ length: 40 }, (_, i) => ({ sourceType: 'chronicle-message', id: `m${i}`, sequence: i })));
/** A core concept as pinned OKFy writes it (frontmatter.serialize: PyYAML block style, then the body). */
const OKFY_CORE = '---\ntype: Memory\ntitle: Meeting venue rule\ndescription: The team meets at Pier Seven.\n' +
  `okf_id: 01J00000000000000000000000\ngenerated:\n  by: memory-review/1\n  at: '2026-12-03T12:00:00Z'\n` +
  `evidence:\n  kind: external-source\n  ref: '${REF}'\n---\nThe team meets at Pier Seven (User, this conversation).\n`;
const STANDING = '---\ntype: Memory\ntitle: Standing context\ndescription: Synthetic core.\n---\nSynthetic core: a fictional test team.\n';
const digestOf = (files: Array<[string, string]>) => createHash('sha256').update(JSON.stringify(files), 'utf8').digest('hex');

describe('core snapshot prompt render: Markdown body only, digest over the full bytes', () => {
  test('conceptBody splits exactly where pinned OKFy frontmatter.parse does, and keeps anything else whole', () => {
    expect(conceptBody(STANDING)).toBe('Synthetic core: a fictional test team.\n');
    expect(conceptBody(OKFY_CORE)).toBe('The team meets at Pier Seven (User, this conversation).\n');
    expect(conceptBody('---\ntype: Memory\n---')).toBe('');
    expect(conceptBody('---\ntype: Memory\n---\n')).toBe('');
    // No opener, an unclosed block, or CRLF: not frontmatter to OKFy, so nothing is stripped.
    for (const whole of ['Plain body.\n', '---\ntype: Memory\nno closing line\n', '---\r\ntype: Memory\r\n---\r\nBody.\r\n', ' ---\nx\n---\nb']) {
      expect(conceptBody(whole)).toBe(whole);
    }
    // A later horizontal rule in the body stays in the body.
    expect(conceptBody('---\ntype: Memory\n---\nOne.\n\n---\n\nTwo.\n')).toBe('One.\n\n---\n\nTwo.\n');
  });

  test('snapshot: exact text without frontmatter or evidence; digest unchanged (full bytes)', () => {
    const files = [{ relativePath: 'core/meeting-venue.md', content: OKFY_CORE }, { relativePath: 'core/standing.md', content: STANDING }];
    const snap = snapshot(files);
    expect(snap.text).toBe('## core/meeting-venue.md\nThe team meets at Pier Seven (User, this conversation).\n\n' +
      '## core/standing.md\nSynthetic core: a fictional test team.');
    for (const meta of ['evidence', 'ref:', 'okf_id', 'generated', 'type: Memory', 'description:', 'chronicle-message']) {
      expect(snap.text).not.toContain(meta);
    }
    expect(snap.sha256).toBe(digestOf(files.map((f) => [f.relativePath, f.content])));
    expect(snap.files).toEqual(files);
  });

  test('the coordinator pack is exact; the files on disk and the active digest are unchanged', () => {
    const dir = mkdtempSync(join(process.cwd(), 'tmp-core-render-'));
    dirs.push(dir);
    const bundlePath = join(dir, 'bundle');
    for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
    writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic DNA.\n');
    writeFileSync(join(bundlePath, 'core/standing.md'), STANDING);
    writeFileSync(join(bundlePath, 'core/meeting-venue.md'), OKFY_CORE);
    const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
      bundlePath, dnaSha256: readDnaManifest(bundlePath).sha256,
    }));
    const dna = coordinator.refreshAndVerifyDna();
    if (!dna.ok) throw new Error(dna.reason);
    const core = coordinator.loadDiskCore(dna.text);
    coordinator.installActiveCore(core, dna.sha256);
    coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), coreSha256: core.sha256 });
    expect(coordinator.pack()).toBe(`${hostText('dnaPreamble')}\n\nSynthetic DNA.\n\n${hostText('corePreamble')}\n\n` +
      '## core/meeting-venue.md\nThe team meets at Pier Seven (User, this conversation).\n\n' +
      '## core/standing.md\nSynthetic core: a fictional test team.');
    expect(core.sha256).toBe(digestOf([['core/meeting-venue.md', OKFY_CORE], ['core/standing.md', STANDING]]));
    expect(readFileSync(join(bundlePath, 'core/meeting-venue.md'), 'utf8')).toBe(OKFY_CORE);
    expect(readFileSync(join(bundlePath, 'core/standing.md'), 'utf8')).toBe(STANDING);
    expect(coordinator.confirmedDiskCore().sha256).toBe(core.sha256);
  });
});
