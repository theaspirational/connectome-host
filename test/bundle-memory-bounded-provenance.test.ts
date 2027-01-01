// a Review write's OKFy evidence.ref is bounded for any span,
// and a note that still carries a legacy (unbounded) Host-generated ref is
// shown to the Review with its body, not cut at the show cap by generated
// provenance. The write base stays the whole file's sha256.
//
// The offline part pins the ref and view formats. The pinned part runs on
// the real pinned OKFy (git archive of the pin, over its stdio launcher)
// when OKFY_PYTHON and OKFY_REPO name it: it reproduces the truncation
// exactly as the legacy Host met it (a legacy ref past the default 8000
// cap), then reads and updates that note through the Review client, and
// repeats writes at the default cap. Synthetic fictional content only; no
// network, provider, credentials or live state.
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McplServerConnection, type McplServerConfig } from '@animalabs/agent-framework';
import { composeMcplChildEnv } from '../src/mcpl-config.js';
import { openReviewMemory, REVIEW_SHOW_FETCH_MAX_CHARS, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import {
  MAX_REVIEW_EVIDENCE_REF_CHARS,
  REVIEW_PROVENANCE_NS,
  compactReviewEvidenceRef,
  parseLegacyReviewProvenanceRef,
  reviewProvenanceView,
} from '../extensions/bundle-memory/review-provenance.js';
import type { ReviewProvenanceEntry } from '../extensions/bundle-memory/types.js';
import {
  REVIEW_EVIDENCE_INCOMPLETE_KIND,
  reviewEvidenceNotice,
  reviewEvidenceText,
} from '../extensions/bundle-memory/notices/review-evidence-notice.js';
import { provisionBundleMemory, readSampleOkfyPin } from '../extensions/bundle-memory/scripts/provision-bundle-memory.js';

const OKFY_PYTHON = process.env.OKFY_PYTHON ?? '';
const OKFY_REPO = process.env.OKFY_REPO ?? '';
const HAS_PINNED_OKFY =
  OKFY_PYTHON.length > 0 && existsSync(OKFY_PYTHON) && OKFY_REPO.length > 0 && existsSync(join(OKFY_REPO, '.git'));

const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const DEFAULT_SHOW_CAP = 8000;

/** Chronicle-message provenance as the legacy Host built it (buildDetailedTranscriptProvenance). */
function transcriptProvenance(count: number, opts: { from?: number; step?: number; at?: number } = {}): ReviewProvenanceEntry[] {
  const from = opts.from ?? 100;
  const step = opts.step ?? 3;
  const at = opts.at ?? Date.UTC(2026, 10, 30, 9, 0, 0);
  return Array.from({ length: count }, (_, i) => ({
    sourceType: 'chronicle-message' as const,
    id: `01JFICTIONAL${String(i).padStart(6, '0')}ROWID`,
    sequence: from + i * step,
    channelId: 'zulip:fictional-harbor/roster',
    participant: i % 2 ? "O'Neil of the Harbor Watch" : 'Synthetic User',
    timestamp: new Date(at + i * 61_000).toISOString(),
  }));
}

/** A PyYAML single-quoted scalar as pinned OKFy writes it, folded at one space past `width`. */
function pyyamlSingleQuoted(value: string, column: number, width = 80): string {
  const escaped = value.replaceAll("'", "''");
  let out = "'";
  let col = column + 1;
  for (let i = 0; i < escaped.length; i++) {
    const c = escaped[i]!;
    if (c === ' ' && col > width && escaped[i - 1] !== ' ' && escaped[i + 1] !== ' ' && i !== 0 && i !== escaped.length - 1) {
      out += '\n    ';
      col = 4;
      continue;
    }
    out += c;
    col++;
  }
  return out + "'";
}

const legacyConcept = (ref: string, body: string, extra = '') =>
  '---\ntype: Memory\ntitle: Harbor roster\ndescription: Synthetic roster note for a fictional crew.\n' +
  `okf_id: 01J00000000000000000000000\ngenerated:\n  by: memory-review/1\n  at: '2026-12-03T12:00:00Z'\n${extra}` +
  `evidence:\n  kind: external-source\n  ref: ${pyyamlSingleQuoted(ref, '  ref: '.length)}\n---\n${body}`;

describe('bounded Review evidence.ref (offline)', () => {
  test('any span: one compact object, ≤300 chars, Chronicle authority, trusted branch, ordered bounds/count/times, digest of the full list', () => {
    const provenance: ReviewProvenanceEntry[] = [
      ...transcriptProvenance(1500, { from: 12, step: 7 }).reverse(),
      { sourceType: 'bundle-note', id: `notes/harbor-roster@${'a'.repeat(64)}` },
    ];
    const ref = compactReviewEvidenceRef(provenance, { branch: 'main' });
    expect(ref.length).toBeLessThanOrEqual(MAX_REVIEW_EVIDENCE_REF_CHARS);
    const legacy = JSON.stringify(provenance);
    expect(legacy.length).toBeGreaterThan(200_000);
    const parsed = JSON.parse(ref);
    expect(parsed).toEqual({
      ns: REVIEW_PROVENANCE_NS,
      authority: 'chronicle',
      branch: 'main',
      messages: 1500,
      seq: [12, 12 + 1499 * 7],
      time: [new Date(Date.UTC(2026, 10, 30, 9, 0, 0)).toISOString(), new Date(Date.UTC(2026, 10, 30, 9, 0, 0) + 1499 * 61_000).toISOString()],
      notes: 1,
      sha256: sha256(legacy),
    });
    // No row identity, channel or participant text: the list is located by bounds and committed by digest.
    for (const text of ['01JFICTIONAL', 'zulip:', 'Harbor Watch', 'notes/harbor-roster']) expect(ref).not.toContain(text);
  });

  test('no fake contiguity: sparse rows give bounds and a count, nothing more; times ordered by instant, not by text', () => {
    const rows: ReviewProvenanceEntry[] = [
      { sourceType: 'chronicle-message', id: 'b', sequence: 900, timestamp: '2026-12-03T10:00:00Z' },
      { sourceType: 'chronicle-message', id: 'a', sequence: 5, timestamp: '2026-12-03T10:00:00.500Z' },
      { sourceType: 'chronicle-message', id: 'c', sequence: 40, timestamp: '2026-12-03T09:59:59.999Z' },
    ];
    const parsed = JSON.parse(compactReviewEvidenceRef(rows));
    expect(parsed).toEqual({
      ns: REVIEW_PROVENANCE_NS, authority: 'chronicle', messages: 3, seq: [5, 900],
      time: ['2026-12-03T09:59:59.999Z', '2026-12-03T10:00:00.500Z'], notes: 0, sha256: sha256(JSON.stringify(rows)),
    });
    // Rows without a sequence or a timestamp are counted, never folded into the bounds.
    const partial = JSON.parse(compactReviewEvidenceRef([
      ...rows, { sourceType: 'chronicle-message', id: 'd' }, { sourceType: 'external', id: 'x' },
    ]));
    expect(partial).toMatchObject({ messages: 4, seq: [5, 900], unsequenced: 1, untimed: 1, other: 1 });
    // The one-shot lane's rows carry no timestamp: no time field at all.
    expect(JSON.parse(compactReviewEvidenceRef([{ sourceType: 'chronicle-message', id: 'a', sequence: 1 }]))).not.toHaveProperty('time');
  });

  test('the bound holds at its worst case; an untrusted-looking branch is named by digest only', () => {
    const big = Number.MAX_SAFE_INTEGER;
    const worst: ReviewProvenanceEntry[] = [
      { sourceType: 'chronicle-message', id: 'x', sequence: big, timestamp: '2026-12-03T10:00:00.123456789Z' },
      { sourceType: 'chronicle-message', id: 'y', sequence: big - 1, timestamp: '2026-12-03T10:00:01.123456789Z' },
      { sourceType: 'chronicle-message', id: 'z' },
      { sourceType: 'external', id: 'e' },
    ];
    const ref = compactReviewEvidenceRef(worst, { branch: 'b'.repeat(48) });
    expect(ref.length).toBeLessThanOrEqual(MAX_REVIEW_EVIDENCE_REF_CHARS);
    expect(JSON.parse(ref)).toMatchObject({ branch: 'b'.repeat(48), seq: [big - 1, big] });
    const odd = JSON.parse(compactReviewEvidenceRef(worst, { branch: 'feature branch\nwith "text"' }));
    expect(odd.branch).toBeUndefined();
    expect(odd.branchSha256).toBe(sha256('feature branch\nwith "text"').slice(0, 16));
  });

  test('legacy view: an OKFy-serialized legacy ref is shown compact; every other line and the body are byte-identical', () => {
    // A participant with spaces and a quote: PyYAML folds the long scalar at a space and doubles the quote.
    const provenance = transcriptProvenance(60).map((p, i) => (i === 7 ? { ...p, participant: "O'Neil of the Watch" } : p));
    const legacyRef = JSON.stringify(provenance);
    const body = 'The fictional Harbor Watch roster: Ada (Mon), Bo (Tue).\n\nSee notes/harbor-shifts.\n';
    const file = legacyConcept(legacyRef, body);
    expect(file.split('\n').filter((l) => l.startsWith('    ')).length).toBeGreaterThan(0); // really folded
    expect(parseLegacyReviewProvenanceRef(legacyRef)).toEqual(provenance);

    const view = reviewProvenanceView(file);
    expect(view.compacted).not.toBeNull();
    expect(view.compacted!.storedRefChars).toBe(legacyRef.length);
    // The digest names the exact stored list (decoded from the folded YAML).
    expect(JSON.parse(view.compacted!.ref)).toMatchObject({ messages: 60, sha256: sha256(legacyRef) });
    expect(view.text.endsWith(`\n---\n${body}`)).toBe(true);
    const fileFront = file.slice(0, file.indexOf('evidence:'));
    expect(view.text.startsWith(fileFront)).toBe(true);
    expect(view.text).toContain(`evidence:\n  kind: external-source\n  ref: '${view.compacted!.ref}'\n---\n`);
    expect(view.text.length).toBeLessThan(fileFront.length + body.length + 400);
  });

  test('unknown metadata semantics are left alone: only an exact legacy Host-generated list is compacted', () => {
    const body = 'Body.\n';
    const legacy = JSON.stringify(transcriptProvenance(3));
    const cases = [
      // Not this Host's: other kinds, plain refs, a quote, an unknown key, a new bounded ref.
      '---\ntype: Memory\ntitle: t\ndescription: d\nevidence:\n  kind: agent-inference\n---\nBody.\n',
      `---\ntype: Memory\ntitle: t\ndescription: d\nevidence:\n  kind: external-source\n  ref: 'offline fixture seed'\n---\n${body}`,
      `---\ntype: Memory\ntitle: t\ndescription: d\nevidence:\n  kind: external-source\n  ref: '${legacy}'\n  quote: x\n---\n${body}`,
      `---\ntype: Memory\ntitle: t\ndescription: d\nevidence:\n  kind: external-source\n  ref: '${legacy.replace('"sourceType"', '"privacy":"shared","sourceType"')}'\n---\n${body}`,
      `---\ntype: Memory\ntitle: t\ndescription: d\nevidence:\n  kind: external-source\n  ref: '${compactReviewEvidenceRef(transcriptProvenance(3))}'\n---\n${body}`,
      // Not frontmatter to OKFy, or two evidence keys.
      `type: Memory\nevidence:\n  kind: external-source\n  ref: '${legacy}'\n`,
      `---\r\ntype: Memory\r\nevidence:\r\n  kind: external-source\r\n  ref: '${legacy}'\r\n---\r\n${body}`,
      `---\ntype: Memory\nevidence:\n  kind: external-source\n  ref: '${legacy}'\nevidence : x\n---\n${body}`,
    ];
    for (const text of cases) expect(reviewProvenanceView(text)).toEqual({ text, compacted: null });
  });

  test('an evidence key YAML could read twice, or any frontmatter outside the pinned serializer subset, is left verbatim', () => {
    // a recognised legacy block followed by `"evidence": other` was compacted.
    const body = 'Body.\n';
    const legacy = JSON.stringify(transcriptProvenance(3));
    const base = legacyConcept(legacy, body, "tags:\n- harbor\n- 'night watch'\n");
    // The base is recognised, so each case below is refused for its own change.
    expect(reviewProvenanceView(base).compacted).not.toBeNull();
    const append = (lines: string) => base.replace(`\n---\n${body}`, `\n${lines}\n---\n${body}`);
    const cases: Record<string, string> = {
      // The same key, spelled another way after the recognised block.
      doubleQuoted: append('"evidence": other'),
      singleQuoted: append("'evidence': other"),
      escaped: append('"evid\\x65nce": other'),
      explicit: append('? evidence\n: other'),
      tagged: append('!!str evidence: other'),
      anchored: append('&a evidence: other'),
      merged: append('<<: {evidence: other}'),
      flowMapping: append('{evidence: other}'),
      spaced: append('evidence : other'),
      plain: append('evidence: other'),
      // ... or before it.
      quotedFirst: base.replace('type: Memory\n', 'type: Memory\n"evidence": other\n'),
      // Any repeated key (pinned OKFy's reader refuses the file).
      duplicateOther: append('title: again'),
      // A quoted scalar that runs onto column 0: YAML reads the `evidence:` lines as its text.
      openDouble: base.replace('title: Harbor roster', 'title: "Harbor roster').replace(`\n---\n${body}`, `\nnote: x"\n---\n${body}`),
      openSingle: base.replace('title: Harbor roster', "title: 'Harbor roster").replace(`\n---\n${body}`, `\nnote: x'\n---\n${body}`),
      openNested: base.replace('  by: memory-review/1', '  by: "memory-review/1').replace(`\n---\n${body}`, `\nnote: x"\n---\n${body}`),
      openFlow: base.replace('title: Harbor roster', 'title: [Harbor roster,').replace(`\n---\n${body}`, `\nnote: x]\n---\n${body}`),
      // Separators and line breaks PyYAML reads that a split on \n does not.
      tabSeparator: base.replace('title: Harbor roster', 'title:\t"Harbor roster').replace(`\n---\n${body}`, `\nnote: x"\n---\n${body}`),
      nextLine: base.replace('title: Harbor roster', 'title: Harbor\u0085evidence: other'),
      lineSeparator: base.replace('title: Harbor roster', 'title: Harbor evidence: other'),
      // Not written by the pinned serializer at all.
      comment: base.replace('type: Memory\n', '# evidence: other\ntype: Memory\n'),
      blockScalar: base.replace('title: Harbor roster', 'title: |\n  Harbor roster'),
      blankInEvidence: base.replace("  ref: '", "\n  ref: '"),
      itemAfterEvidence: append('- other'),
      itemAfterValue: base.replace('title: Harbor roster\n', 'title: Harbor roster\n- other\n'),
    };
    for (const [name, text] of Object.entries(cases)) {
      expect({ name, view: reviewProvenanceView(text) }).toEqual({ name, view: { text, compacted: null } });
    }
    // A plain scalar PyYAML folded is still recognised; a second evidence key after one is still refused.
    const folded = base.replace('title: Harbor roster', "title: Harbor roster for the crew of\n  'Pier Seven' and [the tea page](tea.md)");
    expect(folded).not.toBe(base);
    expect(reviewProvenanceView(folded).compacted).not.toBeNull();
    for (const second of ['evidence: other', '"evidence": other']) {
      const text = folded.replace(`\n---\n${body}`, `\n${second}\n---\n${body}`);
      expect(reviewProvenanceView(text)).toEqual({ text, compacted: null });
    }
  });
});

describe('incomplete-evidence notice classification (offline)', () => {
  test('only the exact kind with a positive read count; only allowlisted integers are kept or rendered', () => {
    expect(reviewEvidenceNotice(REVIEW_EVIDENCE_INCOMPLETE_KIND, {
      truncatedReads: 2, maxShowChars: 8000, pass: 3, noteId: 'notes/secret-roster', query: 'harbor roster', content: 'Ada',
    })).toEqual({ truncatedReads: 2, maxShowChars: 8000, pass: 3 });
    for (const [kind, data] of [
      ['bundle-native-review-evidence-incomplete-clear', { truncatedReads: 1 }],
      ['bundle-native-review-finished', { truncatedReads: 1 }],
      [REVIEW_EVIDENCE_INCOMPLETE_KIND, { truncatedReads: 0 }],
      [REVIEW_EVIDENCE_INCOMPLETE_KIND, { truncatedReads: '2' }],
      [REVIEW_EVIDENCE_INCOMPLETE_KIND, { truncatedReads: 1.5 }],
      [REVIEW_EVIDENCE_INCOMPLETE_KIND, null],
      [REVIEW_EVIDENCE_INCOMPLETE_KIND, [1]],
    ] as const) expect(reviewEvidenceNotice(kind, data)).toBeNull();
    expect(reviewEvidenceNotice(REVIEW_EVIDENCE_INCOMPLETE_KIND, { truncatedReads: 1, maxShowChars: -1, pass: 'x' }))
      .toEqual({ truncatedReads: 1 });
    expect(reviewEvidenceText({ truncatedReads: 1 })).toBe(
      'Native Memory Review was credited with no memory change while its evidence was incomplete: the latest read of ' +
      '1 memory concept it requested was cut at the show limit and not read in full. Whether that changed the decision ' +
      'is not known. Nothing was written; the reviewed span is credited and is not reviewed again.');
  });
});

const OKFY_PIN = readSampleOkfyPin();

/** Pinned OKFy's own frontmatter module (git archive of the pin), run by OKFY_PYTHON in isolated mode. */
const PINNED_FRONTMATTER_SCRIPT = `
import json, sys
sys.path.insert(0, sys.argv[1])
from okfy import frontmatter
req = json.load(sys.stdin)
if sys.argv[2] == 'serialize':
    out = [frontmatter.serialize(meta, req['body']) for meta in req['metas']]
else:
    out = []
    for text in req['texts']:
        try:
            frontmatter.parse(text)
            out.append('parsed')
        except frontmatter.FrontmatterError:
            out.append('refused')
print(json.dumps(out))
`;

describe.skipIf(!HAS_PINNED_OKFY)('legacy view over the pinned OKFy serializer (frontmatter.serialize / parse)', () => {
  test('what pinned OKFy writes is recognised byte-exactly; duplicate spellings are files its own reader refuses', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-memory-serializer-')));
    try {
      expect(execFileSync('git', ['-C', OKFY_REPO, 'cat-file', '-t', OKFY_PIN]).toString().trim()).toBe('commit');
      const archive = execFileSync('git', ['-C', OKFY_REPO, 'archive', OKFY_PIN, 'core/src/okfy/frontmatter.py']);
      execFileSync('tar', ['-x', '-C', dir], { input: archive });
      const pinned = (op: 'serialize' | 'parse', payload: unknown): string[] => JSON.parse(execFileSync(
        OKFY_PYTHON, ['-I', '-c', PINNED_FRONTMATTER_SCRIPT, join(dir, 'core', 'src'), op],
        { input: JSON.stringify(payload), env: { ...PROGRAMS, PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' } },
      ).toString());

      const provenance = transcriptProvenance(60).map((p, i) => (i === 7 ? { ...p, participant: "O'Neil of the Watch" } : p));
      const legacy = JSON.stringify(provenance);
      const evidence = { kind: 'external-source', ref: legacy };
      const common = {
        type: 'Memory',
        title: `Harbor roster ${'of the fictional night watch '.repeat(4)}`,
        description: "Ada's shifts.\n\nBo covers Tuesdays: \"usually\".",
        okf_id: '01J00000000000000000000000',
        tags: ['harbor', 'night watch'],
        sources: [{ path: 'notes/harbor-shifts', line: 3 }],
        generated: { by: 'memory-review/1', at: '2026-12-03T12:00:00Z' },
      };
      const body = 'The fictional Harbor Watch roster: Ada (Mon), Bo (Tue).\n';
      const [middle, last, quotedKey] = pinned('serialize', {
        body,
        metas: [
          { ...common, evidence, extends: 'notes/harbor-shifts', related: [], offset: -5 },
          { ...common, evidence },
          { ...common, 'watch: lead': 'Ada', evidence },
        ],
      });

      for (const file of [middle!, last!]) {
        const start = file.indexOf('\nevidence:\n') + 1;
        // The block runs to the next line that is not indented (a key or the closing `---`).
        const stop = start + 'evidence:\n'.length + /\n(?! )/.exec(file.slice(start + 'evidence:\n'.length))!.index + 1;
        expect(file.slice(start, stop).split('\n').filter((l) => l.startsWith('    ')).length).toBeGreaterThan(0); // really folded
        const view = reviewProvenanceView(file);
        expect(view.compacted).not.toBeNull();
        expect(view.compacted!.storedRefChars).toBe(legacy.length);
        expect(JSON.parse(view.compacted!.ref)).toMatchObject({ messages: 60, sha256: sha256(legacy) });
        // Only the evidence block differs; every other byte is the serializer's own.
        const shown = `evidence:\n  kind: external-source\n  ref: '${view.compacted!.ref}'\n`;
        expect(view.text).toBe(file.slice(0, start) + shown + file.slice(stop));
      }
      expect(middle).toContain("\nextends: notes/harbor-shifts\nrelated: []\noffset: -5\n---\n");

      // The serializer quotes a key that cannot be plain; such a file is not
      // recognised (conservatively left whole), never misread.
      expect(quotedKey).toContain("\n'watch: lead': Ada\n");
      expect(reviewProvenanceView(quotedKey!)).toEqual({ text: quotedKey!, compacted: null });

      // A second evidence key in any spelling is a file pinned OKFy's reader
      // refuses (duplicate key), so the Host never projected one it wrote.
      const append = (key: string) => last!.replace(`\n---\n${body}`, `\n${key}: other\n---\n${body}`);
      const duplicates = ['"evidence"', "'evidence'", '"evid\\x65nce"', '!!str evidence', 'evidence'].map(append);
      expect(pinned('parse', { texts: [last, middle, ...duplicates] })).toEqual(['parsed', 'parsed', ...duplicates.map(() => 'refused')]);
      for (const text of duplicates) expect(reviewProvenanceView(text)).toEqual({ text, compacted: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!HAS_PINNED_OKFY)('bounded Review provenance on the pinned OKFy (default show cap)', () => {
  let tmpRoot: string;
  let cleanHome: string;
  const clients: ReviewMemory[] = [];

  beforeEach(() => {
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-memory-provenance-')));
    cleanHome = join(tmpRoot, 'clean-home');
    mkdirSync(join(cleanHome, 'tmp'), { recursive: true });
  });
  afterEach(async () => {
    while (clients.length) await clients.pop()!.close().catch(() => {});
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const childEnv = () => ({ ...PROGRAMS, PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cleanHome, TMPDIR: join(cleanHome, 'tmp'), LANG: 'C.UTF-8' });

  function setup() {
    const provisioned = provisionBundleMemory({
      targetDir: join(tmpRoot, 'agent'), okfyPython: OKFY_PYTHON, okfyRepo: OKFY_REPO, hostEnv: childEnv(),
    });
    expect(provisioned.okfyPin).toBe(readSampleOkfyPin());
    const config = (id: string): McplServerConfig => ({
      id, command: provisioned.launcherPath, args: ['serve', provisioned.bundleDir],
      env: composeMcplChildEnv(childEnv(), 'UTC'),
    } as McplServerConfig);
    const file = (id: string) => readFileSync(join(provisioned.bundleDir, `${id}.md`));
    return { ...provisioned, config, file };
  }

  /** Raw pinned OKFy calls on a separate operator connection (not a Review path). */
  async function raw<T>(config: McplServerConfig, tool: string, input: Record<string, unknown>): Promise<T> {
    const conn = await McplServerConnection.connect(config, { version: '0.5.0' });
    try {
      const res = await conn.sendToolsCall(tool, input);
      return JSON.parse(res.content[0]!.text!) as T;
    } finally {
      await conn.close();
    }
  }

  /** Seed a note exactly as the legacy Host's Review wrote it: evidence.ref = JSON.stringify(provenance). */
  async function seedLegacy(config: McplServerConfig, id: string, body: string, provenance: ReviewProvenanceEntry[]) {
    const value = await raw<{ effect?: string; error?: string; message?: string }>(config, 'okfy_write', {
      actor: 'memory-review/1', operation_id: randomUUID(), concept_id: id, expect_sha256: 'absent', content: body,
      evidence: { kind: 'external-source', ref: JSON.stringify(provenance) },
    });
    expect(value).toMatchObject({ effect: 'committed' });
  }

  const evidenceRefOf = (fileText: string) => {
    const m = /\nevidence:\n {2}kind: external-source\n {2}ref: '([^\n]*)'\n/.exec(fileText);
    return m ? m[1]!.replaceAll("''", "'") : null;
  };

  test('reproduce, then read and update a legacy long-ref note at the default cap; repeat writes stay bounded', async () => {
    const s = setup();
    const id = 'notes/harbor-roster';
    const body = 'The fictional Harbor Watch roster: Ada keeps Monday, Bo keeps Tuesday.\n';
    // A long reviewed span: the legacy ref alone is past the default show cap.
    const legacy = transcriptProvenance(41);
    await seedLegacy(s.config('seed'), id, body, legacy);
    const seeded = s.file(id);
    const seededText = seeded.toString('utf8');
    expect(seededText.length).toBeGreaterThan(DEFAULT_SHOW_CAP);
    expect(seededText.length).toBeLessThan(DEFAULT_SHOW_CAP + 1500);
    expect(seededText.endsWith(body)).toBe(true);
    // Generated provenance is nearly all of the file.
    expect(JSON.stringify(legacy).length).toBeGreaterThan(seededText.length - 600);

    // Reproduction (legacy semantics): the Review asked OKFy for max_chars=8000 and got a cut file
    // that ends inside the generated ref: the body never reached the Review.
    const before = await raw<{ content: string; sha256: string; truncated?: boolean }>(
      s.config('probe'), 'okfy_show', { concept_id: id, max_chars: DEFAULT_SHOW_CAP });
    expect(before.truncated).toBe(true);
    expect(before.sha256).toBe(sha256(seeded));
    expect(before.content).not.toContain(`\n---\n${body}`); // (its description echoes the first line)

    const review = await openReviewMemory(s.config('review'));
    clients.push(review);
    const shown = await review.show!(id, { maxChars: DEFAULT_SHOW_CAP });
    expect(shown.exists).toBe(true);
    expect(shown.truncated).toBe(false);
    expect(shown.sha256).toBe(sha256(seeded)); // CAS covers the whole original file
    expect(shown.content!.length).toBeLessThanOrEqual(DEFAULT_SHOW_CAP);
    expect(shown.content!.endsWith(`\n---\n${body}`)).toBe(true);
    expect(shown.provenanceCompacted).toEqual({ storedRefChars: JSON.stringify(legacy).length });
    // Every non-evidence frontmatter line as stored (identity, generated) is in the view unchanged.
    const front = seededText.slice(0, seededText.indexOf('\nevidence:\n'));
    expect(shown.content!.startsWith(front)).toBe(true);
    expect(JSON.parse(evidenceRefOf(shown.content!)!)).toMatchObject({ messages: 41, sha256: sha256(JSON.stringify(legacy)) });

    // The Review's full replacement (the view, body changed), on the whole file's sha256.
    const replaced = shown.content!.replace(`\n---\n${body}`, `\n---\n${body.replace('Tuesday', 'Tuesday and Thursday')}`);
    let base = shown.sha256!;
    const span = transcriptProvenance(400, { from: 300 });
    const first = await review.write(id, replaced, base, span, undefined, { branch: 'main' });
    const written = s.file(id);
    expect(first.sha256).toBe(sha256(written));
    const writtenText = written.toString('utf8');
    expect(writtenText.endsWith('\n---\nThe fictional Harbor Watch roster: Ada keeps Monday, Bo keeps Tuesday and Thursday.\n')).toBe(true);
    expect(writtenText.startsWith(front)).toBe(true); // okf_id and generated kept by the store
    const ref = evidenceRefOf(writtenText)!;
    expect(ref.length).toBeLessThanOrEqual(MAX_REVIEW_EVIDENCE_REF_CHARS);
    expect(JSON.parse(ref)).toMatchObject({
      ns: REVIEW_PROVENANCE_NS, authority: 'chronicle', branch: 'main', messages: 400, seq: [300, 300 + 399 * 3],
      sha256: sha256(JSON.stringify(span)),
    });
    expect(writtenText.length).toBeLessThan(front.length + 1000);
    base = first.sha256;

    // Focused repeat writes at the default cap: each reads in full, each file stays bounded.
    const sizes: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const again = await review.show!(id, { maxChars: DEFAULT_SHOW_CAP });
      expect(again.truncated).toBe(false);
      expect(again.provenanceCompacted).toBeUndefined(); // already bounded: shown verbatim
      expect(again.sha256).toBe(base);
      const next = again.content!.replace(/\n$/, `\nShift log entry ${i}.\n`);
      const res = await review.write(id, next, base, transcriptProvenance(200 * (i + 2), { from: 2000 * i }), undefined, { branch: 'main' });
      base = res.sha256;
      const text = s.file(id).toString('utf8');
      expect(evidenceRefOf(text)!.length).toBeLessThanOrEqual(MAX_REVIEW_EVIDENCE_REF_CHARS);
      sizes.push(text.length);
    }
    // Growth is the body's own lines only (~19 chars per write), never the span.
    for (let i = 1; i < sizes.length; i++) expect(sizes[i]! - sizes[i - 1]!).toBeLessThan(40);
    expect(sizes.at(-1)!).toBeLessThan(DEFAULT_SHOW_CAP / 4);
  }, 60_000);

  test('never a full read when it is not: a long body, a file past the fetch, and unknown evidence stay truncated', async () => {
    const s = setup();
    const seedConfig = s.config('seed');
    // A body genuinely over the cap (a short legacy ref): compacting the ref does not make it fit.
    const longBody = `${'Fictional harbor duty line. '.repeat(320)}\nEND-OF-BODY\n`;
    await seedLegacy(seedConfig, 'notes/long-body', longBody, transcriptProvenance(4));
    // Unknown evidence semantics (not this Host's list), long enough to pass the cap: left alone.
    const foreign = await raw<{ effect?: string }>(seedConfig, 'okfy_write', {
      actor: 'fixture/1', operation_id: randomUUID(), concept_id: 'notes/foreign', expect_sha256: 'absent',
      content: 'Foreign evidence body.\n', evidence: { kind: 'external-source', ref: `https://example.invalid/${'x'.repeat(9000)}` },
    });
    expect(foreign).toMatchObject({ effect: 'committed' });

    const review = await openReviewMemory(s.config('review'));
    clients.push(review);
    const long = await review.show!('notes/long-body', { maxChars: DEFAULT_SHOW_CAP });
    expect(long.truncated).toBe(true);
    expect(long.sha256).toBe(sha256(s.file('notes/long-body')));
    expect(long.content).not.toContain('END-OF-BODY');
    expect(long.content!.length).toBeLessThanOrEqual(DEFAULT_SHOW_CAP + 40);

    const other = await review.show!('notes/foreign', { maxChars: DEFAULT_SHOW_CAP });
    expect(other.truncated).toBe(true);
    expect(other.provenanceCompacted).toBeUndefined();
    expect(other.content).not.toContain('\n---\nForeign evidence body'); // the body (its description echoes it)

    // Past the fetch: a legacy ref longer than the Host fetches is never compacted or called full.
    await seedLegacy(seedConfig, 'notes/huge', 'Huge-span body.\n', transcriptProvenance(1400));
    expect(s.file('notes/huge').length).toBeGreaterThan(REVIEW_SHOW_FETCH_MAX_CHARS);
    const huge = await review.show!('notes/huge', { maxChars: DEFAULT_SHOW_CAP });
    expect(huge.truncated).toBe(true);
    expect(huge.provenanceCompacted).toBeUndefined();
    expect(huge.sha256).toBe(sha256(s.file('notes/huge')));

    // The ordinary connector's show is unchanged: same OKFy call, same cut at its own cap.
    const ordinary = await raw<{ truncated?: boolean; content: string }>(s.config('ordinary'), 'okfy_show', {
      concept_id: 'notes/long-body', max_chars: DEFAULT_SHOW_CAP,
    });
    expect(ordinary.truncated).toBe(true);
    expect(ordinary.content).toContain('use the section parameter');
    // Reads commit nothing: one commit per seeded concept only.
    const head = () => execFileSync('git', ['-C', s.bundleDir, 'rev-parse', 'HEAD'], { env: childEnv(), encoding: 'utf8' }).trim();
    const atSeed = head();
    await review.show!('notes/huge', { maxChars: DEFAULT_SHOW_CAP });
    await review.show!('notes/long-body', { maxChars: DEFAULT_SHOW_CAP });
    expect(head()).toBe(atSeed);
  }, 60_000);
});
