// note-size.ts: what nativeReview.maxNoteBytes counts, in the plan check, the split check and the idle task list. Fictional pages only.
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BundleStore } from '../extensions/bundle-memory/bundle-store.js';
import { noteBytes, okfyAddedBytes } from '../extensions/bundle-memory/note-size.js';
import { noteSplitFault } from '../extensions/bundle-memory/note-split.js';
import { compactReviewEvidenceRef } from '../extensions/bundle-memory/review-provenance.js';
import { oversizedNoteUpdates, planIdleFoldTasks } from '../extensions/bundle-memory/review-runner.js';

const size = (text: string) => Buffer.byteLength(text, 'utf8');
const ROWS = [{ sourceType: 'chronicle-message' as const, id: 'm1', sequence: 1, timestamp: '2026-12-01T10:00:00Z' }];
const OKF_ID = 'okf_id: 0b9e6a52-1c1f-4a51-9a3a-2f0d1c8b7e11\n';
const GENERATED = "generated:\n  by: memory-review/1\n  at: '2026-12-01T10:00:00Z'\n";
const evidence = (ref: string, kind = 'external-source') => `evidence:\n  kind: ${kind}\n  ref: '${ref}'\n`;
const EVIDENCE = evidence(compactReviewEvidenceRef(ROWS, { branch: 'main' }));
const LEGACY = evidence(JSON.stringify(ROWS));
const BODY = 'Fictional café 🪸 naïve ledger.\nokf_id: 0b9e6a52-1c1f-4a51-9a3a-2f0d1c8b7e11\ngenerated:\n  by: memory-review/1\n';
const page = (added = '', body = BODY) => `---\ntype: Memory\ntitle: Harbor 🦆\ndescription: Synthetic.\n${added}---\n${body}`;

describe('noteBytes', () => {
  test('leaves out exactly the fields OKFy adds, counted in UTF-8 bytes', () => {
    for (const added of [OKF_ID, GENERATED, EVIDENCE, LEGACY, GENERATED + OKF_ID + EVIDENCE]) {
      expect(okfyAddedBytes(page(added))).toBe(size(added));
      expect(noteBytes(page(added))).toBe(size(page()));
    }
    expect(noteBytes(page())).toBe(size(page()));
  });

  test('lookalikes and the pages\' own metadata count', () => {
    for (const own of [
      'okf_id: harbor\n', `x_okf_id: ${OKF_ID.slice(8)}`, `origin:\n  ${OKF_ID}`,
      GENERATED + '  note: kept\n', 'generated:\n  by: the harbor master\n  at: yesterday\n', 'generated: by hand\n',
      evidence('minutes of the fictional crew'), evidence(JSON.stringify(ROWS), 'owner-decision'),
      EVIDENCE + '  quote: said so\n', evidence('{"ns":"connectome-host/review-provenance/2","authority":"chronicle","mine":"x"}'),
      evidence(`{"ns":"connectome-host/review-provenance/2","authority":"chronicle","sha256":"${'a'.repeat(400)}"}`),
      // Not the block form OKFy writes, or ambiguous: the whole frontmatter counts.
      OKF_ID + OKF_ID, `# comment\n${OKF_ID}`,
    ]) expect(noteBytes(page(own))).toBe(size(page(own)));
    for (const text of [BODY, page(OKF_ID).replaceAll('\n', '\r\n'), `---\n${OKF_ID}`]) expect(noteBytes(text)).toBe(size(text));
  });

  test('a long plain scalar folded as PyYAML writes it does not make the added fields count', () => {
    const added = GENERATED + OKF_ID + EVIDENCE;
    for (const folded of [
      "  'Pier Seven' by night.", '  [Pier Seven](tea.md) by day.', '  "Pier Seven" by day.', "  'Pier Seven", '  - and more.',
      '  {one} & *two* | > ! % @ `three` ?', "  the crew of the\n  'Pier Seven' by night.", '  evidence:kind and a#b.',
    ]) for (const own of [
      `note: Fictional notes for the crew of\n${folded}\n`,
      `aliases:\n- Fictional notes for the crew of\n${folded}\n`,
      `origin:\n  note: Fictional notes for the crew of\n  ${folded.replaceAll('\n', '\n  ')}\n`,
      `origin:\n- note: Fictional notes for the crew of\n  ${folded.replaceAll('\n', '\n  ')}\n  by: hand\n`,
    ]) expect(okfyAddedBytes(page(own + added))).toBe(size(added));
    // A continuation under an added field is not the block OKFy writes: that field counts.
    expect(okfyAddedBytes(page(`${OKF_ID}  more\n`))).toBe(0);
  });

  test('what PyYAML would not fold that way leaves the whole frontmatter counted', () => {
    const open = 'note: Fictional notes for the crew of\n';
    for (const own of [
      `${open}  evidence:\n`, `${open}  kind: external-source\n`, `${open}  # comment\n`, `${open}  text # comment\n`,
      `${open}'Pier Seven' by night.\n`, `${open}\n  'Pier Seven' by night.\n`, `${open}  Pier Seven.\nokf_id: harbor\n`,
      `${open}  Pier Seven.\nnote: again\n`, `origin:\n  note: Fictional\n  'Pier Seven' by night.\n`,
      'note: []\n  \'Pier Seven\' by night.\n',
    ]) expect(okfyAddedBytes(page(own + OKF_ID))).toBe(0);
  });

  test('the plan check and its shrink comparison count the same way', () => {
    const stored = page(GENERATED + OKF_ID + EVIDENCE);
    const limit = size(page());
    const update = (content: string) => [{ path: 'notes/harbor', mode: 'update' as const, content, baseSha256: 'x' }];
    expect(oversizedNoteUpdates(update(stored), limit)).toEqual([]);
    expect(oversizedNoteUpdates(update(stored + '!'), limit)).toEqual([0]);
    // Over the limit and smaller only for having lost added fields: not a shrink.
    expect(oversizedNoteUpdates(update(page()), limit - 1, () => noteBytes(stored))).toEqual([0]);
    expect(oversizedNoteUpdates(update(page('', BODY.slice(1))), limit - 2, () => noteBytes(stored))).toEqual([]);
  });

  test('a split that only drops added fields does not get smaller', () => {
    const fault = noteSplitFault([{ id: 'notes/harbor', before: page(OKF_ID), after: page() }], []);
    expect(fault).toBe('notes/harbor does not get smaller');
  });
});

describe('the idle task list counts the same way', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bm-size-')); mkdirSync(join(root, 'notes')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('a listed raw size over the limit is measured again; only a page\'s own text makes it oversized', () => {
    const near = page(GENERATED + OKF_ID + EVIDENCE);
    const long = page(EVIDENCE, BODY.repeat(20));
    // A frontmatter past the bounded head is not measured: its raw size stands.
    const wide = page(`note: ${'w'.repeat(20_000)}\n${OKF_ID}`);
    for (const [name, text] of [['near', near], ['long', long], ['wide', wide]]) writeFileSync(join(root, 'notes', `${name}.md`), text!);
    const store = Object.assign(Object.create(BundleStore.prototype), { rootPath: root }) as BundleStore;
    const limit = size(page());
    expect(store.conceptNoteBytes('notes/near', limit)).toBe(limit);
    expect(store.conceptNoteBytes('notes/long', limit)).toBe(size(long) - size(EVIDENCE));
    expect(store.conceptNoteBytes('notes/wide', limit)).toBe(size(wide));
    expect(store.conceptNoteBytes('notes/none', limit)).toBeNull();

    for (const raw of [true, false]) {
      const measured: string[] = [];
      const concepts = ['near', 'long'].map((name) => ({ id: `notes/${name}`, title: name,
        ...(raw ? { bytes: size(name === 'near' ? near : long) } : {}) }));
      concepts.push({ id: 'notes/small', title: 'small', bytes: 10 });
      const plan = planIdleFoldTasks({ concepts }, () => null, limit, undefined,
        { sizeOf: (id) => { measured.push(id); return store.conceptNoteBytes(id, limit); } });
      expect(measured).toEqual(['notes/long', 'notes/near']);
      expect(plan.listed).toEqual(['notes/long']);
      expect(plan.text).toContain(`- notes/long: ${size(long) - size(EVIDENCE)} bytes`);
      expect(plan.sizes).toEqual({ total: 3, checked: 3, oversized: 1 });
    }
  });
});
