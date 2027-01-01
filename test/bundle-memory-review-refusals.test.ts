/**
 * The Host's one answer to a Review reply it refused (corrections.*), and "patch", the change of part of a page:
 * the same words in a Pressure, Idle, manual and Gap Review, each naming the page, the field and the numbers it knows.
 * Fictional pages, a mock provider and a mock store only.
 */
import { scratchPricer } from './bundle-memory-host.js';
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { StoredMessage } from '@animalabs/context-manager';
import { Membrane, type NormalizedMessage, type NormalizedRequest, type ProviderAdapter } from '@animalabs/membrane';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/index.js';
import { buildLateTranscript, LateSourceReader } from '../extensions/bundle-memory/late-transcript.js';
import { NATIVE_REVIEW_HOST_PARTICIPANT, nativeOpeningFingerprint, type PrivateRoundSend } from '../extensions/bundle-memory/native-review.js';
import { digest, OkfyWriteRefusedError, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { detectPrivateTailCompactor, passJournalSummary, privateTailFold } from '../extensions/bundle-memory/review-compaction.js';
import {
  DEFAULT_REVIEW_PROMPTS, nestedReviewPrompts, resolveReviewPrompts, RETIRED_REVIEW_PROMPT_KEYS, REVIEW_PROMPT_SPECS, REVIEW_WRITE_REFUSAL_CODES,
  type PromptVars,
} from '../extensions/bundle-memory/review-prompts.js';
import { patchedPage, refusalText, runMemoryReview, writeRefusal, type NativeReviewPassOptions } from '../extensions/bundle-memory/review-runner.js';

const { estimate, close } = scratchPricer();
afterAll(close);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const KINDS = ['context-full', 'early', 'manual', 'gap'] as const;
type Kind = typeof KINDS[number];
const AGENT = 'PilotAgent';
const PAGE = 'notes/meetings';
const CORE = 'core/standing';
/** The most bytes one update may make a page. */
const MAX_RBW_UPDATE_BYTES = 256 * 1024;
const LEAD = 'Your last reply could not be used: ';
const page = (body: string, more = '') => `---\ntype: Memory\ntitle: Meetings\ndescription: Synthetic.\n${more}---\n${body}\n`;
const TEXT = page('The team meets on Tuesdays.\nThe room is Pier Seven.\nTea is at four.');

type Reply = string | ((lastHost: string) => string);
interface Scene {
  /** The notes/ pages of the store, and on disk. */
  pages?: Record<string, string>;
  /** Pages whose read returns only this many characters. */
  cut?: Record<string, number>;
  /** The OKFy code the store refuses the first write with. */
  refuses?: string;
  maxNoteBytes?: number;
}

/** One pass of `kind` over two rows, on a store that holds `pages`; `answers`: the Host's last message of each request. */
async function pass(kind: Kind, replies: Reply[], scene: Scene = {}) {
  const pages: Record<string, string> = { [PAGE]: TEXT, ...scene.pages };
  const dir = mkdtempSync(join(tmpdir(), 'bm-refusals-'));
  dirs.push(dir);
  const bundlePath = join(dir, 'bundle');
  const put = (id: string, text: string) => {
    mkdirSync(dirname(join(bundlePath, id)), { recursive: true });
    writeFileSync(join(bundlePath, `${id}.md`), text);
  };
  put('dna/10-fixture', 'Synthetic DNA.\n');
  put(CORE, page('Standing: a fictional team.\nThe owner is Ada.'));
  for (const [id, text] of Object.entries(pages)) put(id, text);
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({
    bundlePath, dnaSha256: readDnaManifest(bundlePath).sha256, readBeforeWrite: { enabled: true },
    nativeReview: { enabled: true, ...(scene.maxNoteBytes ? { maxNoteBytes: scene.maxNoteBytes } : {}) },
  }));
  const dna = coordinator.refreshAndVerifyDna();
  if (!dna.ok) throw new Error('fixture DNA unverified');
  const core = coordinator.loadDiskCore(dna.text);
  coordinator.installActiveCore(core, dna.sha256);
  coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), coreSha256: core.sha256 });
  const writes: Array<{ id: string; content: string; base: string }> = [];
  let refuses = scene.refuses;
  coordinator.reviewMemory = {
    async readNote() { return ''; },
    async query(q) { return { query: q, results: [], omitted: [] }; },
    async show(id) {
      const whole = id === CORE ? core.files[0]!.content : pages[id];
      if (whole === undefined) return { id, exists: false, truncated: false };
      const cut = scene.cut?.[id];
      return { id, exists: true, content: whole.slice(0, cut), sha256: digest(whole), truncated: cut !== undefined && cut < whole.length };
    },
    async takesOrigin() { return false; },
    async write(id, content, base, _evidence, operationId) {
      if (refuses) {
        const code = refuses;
        refuses = undefined;
        throw new OkfyWriteRefusedError(operationId!, `${code}: synthetic`, { code, message: `${code}: synthetic` });
      }
      writes.push({ id, content, base });
      put(id, content);
      return { commit: 'c'.repeat(40), sha256: digest(content) };
    },
    async close() {},
  } as ReviewMemory;

  const rows = [
    { id: 'm1', sequence: 1, participant: 'Ada', content: [{ type: 'text', text: 'We meet on Thursdays now.' }], timestamp: new Date(0), metadata: {} },
    { id: 'm2', sequence: 2, participant: AGENT, content: [{ type: 'text', text: 'Noted: Thursdays.' }], timestamp: new Date(0), metadata: {} },
  ] as unknown as StoredMessage[];
  const answers: string[] = [];
  const wires: string[] = [];
  const reply = (messages: readonly NormalizedMessage[]): string => {
    wires.push(JSON.stringify(messages));
    answers.push((messages.at(-1)!.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n'));
    const next = replies.shift();
    if (next === undefined) throw new Error('no scripted reply');
    return typeof next === 'string' ? next : next(answers.at(-1)!);
  };
  const common = {
    messages: rows, reviewedThroughSequence: 0, model: 'mock', estimateTokens: () => 10,
    revalidateBeforeRead: () => ({ ok: true as const }), revalidateBeforeWrite: () => ({ ok: true as const }), writeJournal: { save() {} },
    writeOrigin: { trigger: kind, ...(kind === 'gap' ? { gap: 1 } : {}), fromSequence: 1, throughSequence: 2 },
  };
  let result;
  if (kind === 'gap') {
    const source = buildLateTranscript({ ordinal: 1, fromSequence: 1, throughSequence: 2, fromAt: null, throughAt: null, rows,
      before: [], after: [], later: [], estimateTokens: () => 10 });
    if (!source.ok) throw new Error('fixture source refused');
    const membrane = { async complete(r: NormalizedRequest) { return { content: [{ type: 'text', text: reply(r.messages) }] }; } } as unknown as Membrane;
    result = await runMemoryReview(coordinator, { ...common, membrane, lateSource: new LateSourceReader(source.cuts),
      late: { transcript: source.text, maxTokens: 100, signal: new AbortController().signal, ceilingTokens: 1_000_000, outputReserveTokens: 100,
        estimateRequestTokens: estimate } });
  } else {
    const prefix = rows.map((m) => ({ participant: m.participant, content: m.content })) as NormalizedMessage[];
    const compiled = { messages: prefix, provenance: { branch: { name: 'main' },
      messages: rows.map((m) => ({ kind: 'raw', bodies: [{ messageId: m.id, sequence: m.sequence, complete: true }] })) },
    } as unknown as NonNullable<NativeReviewPassOptions['compiled']>;
    const sendRound = (async (tail: readonly NormalizedMessage[]) =>
      ({ kind: 'response', content: [{ type: 'text', text: reply(tail) }], fidelity: { established: true, altered: [] } })) as unknown as PrivateRoundSend;
    result = await runMemoryReview(coordinator, { ...common, membrane: new Membrane({ name: 'unused', supportsModel: () => true } as unknown as ProviderAdapter),
      native: {
        prefix: { messages: prefix, system: '', assistantParticipant: AGENT, config: { model: 'mock', maxTokens: 64 } }, sendRound, compiled,
        openedFingerprint: nativeOpeningFingerprint(prefix, compiled),
        ceiling: { ok: true, ceilingTokens: 1_000_000, configuredLimitTokens: 1_000_000, overrideActive: false },
        outputReserveTokens: 0, estimateRequestTokens: estimate, branch: { name: 'main' }, fence: 'f',
        ...(kind === 'early' ? { idleReview: { maxPlanUpdates: 4 } } : {}),
      } });
  }
  return { result, writes, answers, wires };
}

const lookup = (...shows: string[]) => JSON.stringify({ action: 'lookup', summary: 's', candidates: ['meetings'], queries: [{ text: `meetings ${shows.join(' ')}` }], shows });
const plan = (...updates: Array<Record<string, unknown>>) => JSON.stringify({ action: 'plan', summary: 's', candidates: ['meetings'], handoff: 'h', updates });
const done = JSON.stringify({ action: 'no_change', summary: 's', candidates: [], handoff: 'h' });
const patch = (id: string, ...edits: Array<[old: string, next: string]>) => ({ path: id, mode: 'update', patch: edits.map(([old, next]) => ({ old, new: next })) });
/** The refusal in the Host's answer: the sentence after the lead, up to how the pass goes on. */
const why = (answer: string) => {
  expect(answer).toStartWith(LEAD);
  return answer.slice(LEAD.length, answer.indexOf('. Nothing was written.'));
};

describe('what the Host answers to a refused reply', () => {
  const FACTS: Record<string, PromptVars> = {
    'reply-empty': {}, 'tool-call-refused': {}, 'lookup-repeated': {}, 'candidate-search-required': {}, 'plan-search-required': {},
    'plan-target-unread': { page: PAGE }, 'plan-target-absent': { page: PAGE }, 'plan-target-truncated': { page: PAGE },
    'plan-relocate-truncated': { page: PAGE }, 'plan-read-evicted': { page: PAGE }, 'plan-base-mismatch': { page: PAGE, sha: 'a'.repeat(64) },
    'plan-base-moved': { page: PAGE }, 'plan-target-exists': { page: PAGE }, 'plan-update-count': { got: 7, limit: 4 },
    'plan-fact-row': { fault: 'X | plan | | : it has no value' }, 'plan-facts-page': { page: PAGE }, 'plan-rules-page': { page: PAGE }, 'facts-refused': { fault: 'it reads like a secret' }, 'events-refused': { page: PAGE, fault: 'it reads like a secret' },
    'plan-duplicate-path': { page: PAGE }, 'plan-duplicate-body': { page: PAGE, other: CORE }, 'plan-core-embeds-dna': { page: CORE },
    'plan-notes-only': { page: CORE }, 'plan-patch-absent': { page: PAGE, index: 3 }, 'plan-patch-repeated': { page: PAGE, index: 3, count: 5 },
    'plan-patch-overlap': { page: PAGE, index: 3, other: 6 }, 'plan-patch-size': { page: PAGE, bytes: 300_001, limit: 262_144 },
    'update-drops-text': { page: PAGE }, 'plan-delete-linked': { page: PAGE, links: 'notes/other links to it' },
    'plan-move-linked': { page: PAGE, links: 'core/other links to it' },
    'plan-frontmatter-date': { page: PAGE, field: 'expires', value: '"soon"' },
    'plan-fold-unread': { page: PAGE }, 'plan-fold-truncated': { page: PAGE }, 'plan-fold-folded': { page: PAGE }, 'plan-fold-unlinked': { page: PAGE },
    'evidence-outside': { field: 'updates[2].evidence', value: 99 }, 'evidence-required': { field: 'updates[2].evidence' },
    'evidence-unread': { field: 'updates[2].evidence', refs: 's3.0@5' }, 'write-refused': { page: PAGE, fault: 'its frontmatter is not closed' },
    'plan-note-too-large': { page: PAGE, bytes: 9_001, maxNoteBytes: 8_192 }, 'plan-split-missing': {}, 'plan-split-refused': { fault: 'a line is gone' },
    'plan-split-unsupported': {}, 'plan-continuation-page': { page: PAGE }, 'plan-note-unlinked': { page: PAGE },
    'plan-timeline-reserved': { page: PAGE, misclassified: 'leave it as it is' },
    'plan-core-only': { page: PAGE }, 'plan-step1-core-only': { page: PAGE }, 'plan-gap-create': { page: PAGE },
    'plan-gap-note-too-large': { page: PAGE, bytes: 9_001, maxNoteBytes: 8_192 }, 'record-refused': { fault: 'it holds a secret' },
  };

  test('every refusal has a text, and the text holds each fact it is given: the page, the field, the value, the numbers', () => {
    const codes = Object.keys(REVIEW_PROMPT_SPECS).filter((key) => key.startsWith('corrections.why.')).map((key) => key.slice('corrections.why.'.length));
    // A new refusal is added here with its facts.
    expect(Object.keys(FACTS).sort()).toEqual(codes.sort());
    for (const [code, vars] of Object.entries(FACTS)) {
      const said = refusalText({ code, vars });
      expect(said).toStartWith(LEAD);
      expect(said).toContain('. Nothing was written. Reply with only the JSON object of your next step');
      expect(said).toEndWith('A pass corrects at most two different refusals: the same one again ends it.');
      for (const fact of Object.values(vars)) expect([code, said.includes(String(fact))]).toEqual([code, true]);
      // No placeholder is left open, and nothing is counted down.
      expect(said).not.toMatch(/\{\w+\}|rounds? left|reads? left/);
    }
  });

  test('every page fault the memory store names is explained, with the page, and the format rule of a page after it', () => {
    for (const code of REVIEW_WRITE_REFUSAL_CODES) {
      const said = refusalText(writeRefusal(PAGE, code, ['Memory']));
      expect(said).toContain(`${LEAD}the memory store refused ${PAGE}: `);
      // What the store's scan of the words found has nothing to do with the format of a page.
      expect(said).toContain('No other update of the plan was sent. Nothing was written. ' +
        (code.startsWith('E_PROPOSAL_SECRET') || code.startsWith('E_PROPOSAL_INJECTION') ? 'Reply with only' : 'Each "content" is the whole file'));
      expect(said).not.toMatch(/\{\w+\}/);
    }
  });

  // One refused reply, and the facts its answer must name.
  const CASES: Array<[label: string, bad: string, facts: string[], scene?: Scene]> = [
    ['no action', JSON.stringify({ summary: 's' }), ['"action"']],
    ['a wrong field', JSON.stringify({ action: 'lookup', candidates: ['a', 7], queries: [{ text: 'x' }] }), ['candidates[1]']],
    ['a page ID with an extension', lookup(`${PAGE}.md`), ['shows[0]', `"${PAGE}.md"`, 'has no file extension']],
    ['an unread page', plan(patch('notes/other', ['a', 'b'])), ['notes/other', '"shows"'], { pages: { 'notes/other': page('Else.') } }],
    ['a page twice', plan(patch(PAGE, ['Tea is at four.', 'Tea is at four. Or five.']), { path: PAGE, mode: 'update', content: `${TEXT}More.\n` }), [PAGE, 'more than one update']],
    ['a create of a page that exists', plan({ path: PAGE, mode: 'create', baseSha256: 'absent', content: page('New: [the room](/notes/room.md).') }), [PAGE, 'exists already']],
    ['a wrong date', plan({ path: PAGE, mode: 'update', content: `${TEXT.replace('---\nThe team', 'expires: soon\n---\nThe team')}More.\n` }), [PAGE, '"expires"', 'soon']],
    ['a page only the Host writes', plan({ path: 'notes/timeline/2026-12/mine', mode: 'create', baseSha256: 'absent', content: page('Mine.') }), ['notes/timeline/2026-12/mine']],
    ['text a patch names that is not there', plan(patch(PAGE, ['The room is Pier Nine.', 'The room is Pier Nine. Upstairs.'])), [PAGE, 'patch[0]', 'not in the page']],
    ['a page the store refuses', plan(patch(PAGE, ['Tea is at four.', 'Tea is at four. Or five.'])), [PAGE, 'the memory store refused'], { refuses: 'E_FRONTMATTER' }],
  ];
  for (const [label, bad, facts, scene] of CASES) {
    test(`${label}: a Pressure, Idle, manual and Gap Review are told the same, with the facts; the reply is not written, and the pass goes on`, async () => {
      const told = new Map<Kind, string>();
      for (const kind of KINDS) {
        const r = await pass(kind, [lookup(PAGE), bad, done], scene);
        expect([kind, r.result.ok]).toEqual([kind, true]);
        expect(r.writes).toEqual([]);
        expect(r.answers).toHaveLength(3);
        told.set(kind, why(r.answers[2]!));
        for (const fact of facts) expect(r.answers[2]!).toContain(fact);
      }
      expect(new Set(told.values()).size).toBe(1);
    });
  }

  test('the same refusal again ends a pass of every kind, with nothing written', async () => {
    for (const kind of KINDS) {
      const bad = plan(patch(PAGE, ['not there', 'x']));
      const r = await pass(kind, [lookup(PAGE), bad, bad, done]);
      expect([kind, r.result.ok, r.writes, r.answers.length]).toEqual([kind, false, [], 3]);
    }
  });
});

describe('"patch": the change of part of a page', () => {
  test('patchedPage: every "old" is looked up in the page as it was; one absent, repeated, overlapping or too large is refused by name', () => {
    const refusal = (text: string, ...edits: Array<[string, string]>) => {
      const r = patchedPage(PAGE, text, edits.map(([old, next]) => ({ old, new: next })));
      return 'refusal' in r ? r.refusal : r.text;
    };
    expect(refusal('one two three', ['three', '3'], ['one', 'two'])).toBe('two two 3');
    expect(refusal('one two', ['one ', ''])).toBe('two');
    expect(refusal('one two', ['one', 'a'], [' two', 'b'])).toBe('ab');
    expect(refusal('one two', ['four', '4'])).toMatchObject({ key: 'plan-patch-absent', vars: { page: PAGE, index: 0 } });
    expect(refusal('a b a', ['b', 'c'], ['a', 'd'])).toMatchObject({ key: 'plan-patch-repeated', vars: { index: 1, count: 2 } });
    // Text that overlaps itself is counted at each place it stands.
    expect(refusal('aaa', ['aa', 'b'])).toMatchObject({ key: 'plan-patch-repeated', vars: { count: 2 } });
    expect(refusal('one two three', ['two three', 'x'], ['one two', 'y'])).toMatchObject({ key: 'plan-patch-overlap', vars: { index: 1, other: 0 } });
    expect(refusal('one', ['one', 'x'.repeat(MAX_RBW_UPDATE_BYTES + 1)])).toMatchObject({ key: 'plan-patch-size', vars: { bytes: MAX_RBW_UPDATE_BYTES + 1, limit: MAX_RBW_UPDATE_BYTES } });
  });

  test('a page read in this pass: the store gets the whole page with the change, against the version that was read', async () => {
    for (const kind of KINDS) {
      const r = await pass(kind, [lookup(PAGE), plan(patch(PAGE, ['on Tuesdays.', 'on Tuesdays. Since December: on Thursdays.'], ['at four.', 'at four. Bring cups.']))]);
      expect([kind, r.result.ok]).toEqual([kind, true]);
      expect(r.writes).toEqual([{ id: PAGE, base: digest(TEXT),
        content: TEXT.replace('on Tuesdays.', 'on Tuesdays. Since December: on Thursdays.').replace('at four.', 'at four. Bring cups.') }]);
    }
  });

  test('a core file needs no "shows": its text is in the context already', async () => {
    const r = await pass('manual', [lookup(PAGE), plan(patch(CORE, ['The owner is Ada.', 'The owner is Bo.']))]);
    expect(r.result.ok).toBe(true);
    expect(r.writes).toHaveLength(1);
    expect(r.writes[0]).toMatchObject({ id: CORE, content: page('Standing: a fictional team.\nThe owner is Bo.') });
    // A Gap Review writes no core page at all.
    const gap = await pass('gap', [lookup(PAGE), plan(patch(CORE, ['The owner is Ada.', 'The owner is Ada. Or Bo.'])), done]);
    expect(why(gap.answers[2]!)).toContain(CORE);
    expect(gap.writes).toEqual([]);
  });

  test('a page shown only in part is changed in the part that was not shown, and nothing of the rest is lost; its whole replacement is refused and told of "patch"', async () => {
    const long = page(`${'A line of the start.\n'.repeat(20)}The room is Pier Seven.\n${'A line of the end.\n'.repeat(20)}`);
    const scene = { pages: { [PAGE]: long }, cut: { [PAGE]: 100 } };
    for (const kind of KINDS) {
      const r = await pass(kind, [lookup(PAGE), plan(patch(PAGE, ['Pier Seven.', 'Pier Seven. Upstairs.']))], scene);
      expect([kind, r.writes.map((w) => w.content)]).toEqual([kind, [long.replace('Pier Seven.', 'Pier Seven. Upstairs.')]]);
      const whole = await pass(kind, [lookup(PAGE), plan({ path: PAGE, mode: 'update', content: `${long.slice(0, 100)}\nMore.\n` }), done], scene);
      expect(why(whole.answers[2]!)).toContain('send the change as a "patch"');
      expect(whole.writes).toEqual([]);
    }
  });

  test('a page over maxNoteBytes is measured as a whole: a patch that makes it shorter is written, one that makes it longer is not', async () => {
    const long = page(`${'A line that is no longer true.\n'.repeat(40)}Keep this.`);
    const scene = { pages: { [PAGE]: long }, cut: { [PAGE]: 100 }, maxNoteBytes: 600 };
    const cutLines = 'A line that is no longer true.\n'.repeat(40);
    const shrunk = await pass('early', [lookup(PAGE), plan(patch(PAGE, [cutLines, cutLines.slice(0, 310)]))], scene);
    expect(shrunk.writes.map((w) => w.content)).toEqual([long.replace(cutLines, cutLines.slice(0, 310))]);
    const grown = await pass('early', [lookup(PAGE), plan(patch(PAGE, ['Keep this.', 'Keep this, and that.'])), done], scene);
    expect(why(grown.answers[2]!)).toContain(`the plan makes ${PAGE} ${Buffer.byteLength(long) + 10} bytes long, over 600`);
    expect(grown.writes).toEqual([]);
  });

  test('every bad entry and every page over the limit is named in one correction, so that a reply which mends them all is written', async () => {
    const OTHER = 'notes/room';
    const scene: Scene = { pages: { [OTHER]: page('Beans come weekly.\nThe room is blue.') } };
    for (const kind of KINDS.filter((k) => k !== 'context-full')) {
      const add = (id: string, line: string, more: string): ReturnType<typeof patch> => patch(id, [line, `${line} ${more}`]);
      const r = await pass(kind, [lookup(PAGE, OTHER),
        plan(patch(PAGE, ['Tea is at 4.', 'x'], ['on Mondays', 'y']), patch(OTHER, ['The room was blue.', 'z'])),
        plan(add(PAGE, 'Tea is at four.', 'Or five.'), add(OTHER, 'The room is blue.', 'Or red.'))], scene);
      const said = why(r.answers[2]!);
      for (const part of [`patch[0] of ${PAGE}`, `patch[1] of ${PAGE}`, `patch[0] of ${OTHER}`]) expect(said).toContain(part);
      expect(r.result).toMatchObject({ ok: true });
      expect(r.writes.map((w) => w.id).sort()).toEqual([PAGE, OTHER].sort());

      // A Gap Review with no timeline record of its own takes no limit of a page.
      if (kind === 'gap') continue;
      const long = 'x'.repeat(900);
      const big = await pass(kind, [lookup(PAGE, OTHER), plan(add(PAGE, 'Tea is at four.', long), add(OTHER, 'The room is blue.', long)),
        plan(add(PAGE, 'Tea is at four.', 'Or five.'), add(OTHER, 'The room is blue.', 'Or red.'))], { ...scene, maxNoteBytes: 600 });
      for (const id of [PAGE, OTHER]) expect(why(big.answers[2]!)).toContain(`${id} `);
      expect(big.writes).toHaveLength(2);
    }
  });

  test('a correction names at most twelve faults and counts the rest', () => {
    const r = patchedPage(PAGE, 'one', Array.from({ length: 15 }, (_, i) => ({ old: `absent ${i}`, new: 'x' })));
    if (!('refusal' in r)) throw new Error('patched');
    const said = refusalText(r.refusal);
    expect(said).toContain('patch[11]');
    expect(said).not.toContain('patch[12]');
    expect(said).toContain('3 more of the same kind');
  });

  test('a Gap Review only adds: a patch whose "new" does not hold its "old" is refused, and the same change that keeps it is written', async () => {
    const r = await pass('gap', [lookup(PAGE), plan(patch(PAGE, ['on Tuesdays', 'on Thursdays'])),
      (host) => {
        expect(host).toContain(`the update of ${PAGE} takes away or rewrites text the page has now, and a Gap Review only adds`);
        expect(host).toContain('each "new" holds its "old" text word for word');
        return plan(patch(PAGE, ['on Tuesdays', 'on Tuesdays (and once on Thursdays)']));
      }]);
    expect(r.result).toMatchObject({ ok: true, lateCorrection: 'update-drops-text' });
    expect(r.writes.map((w) => w.content)).toEqual([TEXT.replace('on Tuesdays', 'on Tuesdays (and once on Thursdays)')]);
    // The other Reviews may rewrite.
    const manual = await pass('manual', [lookup(PAGE), plan(patch(PAGE, ['on Tuesdays', 'on Thursdays']))]);
    expect(manual.writes).toHaveLength(1);
  });

  test('a page that changed on disk after a cut read is not patched from another version', async () => {
    const r = await pass('manual', [lookup(PAGE), () => {
      const file = join(dirs.at(-1)!, 'bundle', `${PAGE}.md`);
      writeFileSync(file, TEXT.replace('Pier Seven', 'Pier Eight'));
      return plan(patch(PAGE, ['Tea is at four.', 'Tea is at five.']));
    }, done], { cut: { [PAGE]: 60 } });
    expect(why(r.answers[2]!)).toContain(`the version of ${PAGE} this pass read is no longer the current one`);
    expect(r.writes).toEqual([]);
  });
});

describe('a fold keeps conclusions', () => {
  const host = NATIVE_REVIEW_HOST_PARTICIPANT;
  const round = (n: number): NormalizedMessage[] => [
    { participant: AGENT, content: [{ type: 'text', text: lookup(`notes/page-${n}`) }] },
    { participant: host, content: [{ type: 'text', text: `results of round ${n}: ${'words of a page. '.repeat(200)}` }] },
  ];
  const tail: NormalizedMessage[] = [{ participant: host, content: [{ type: 'text', text: 'opening' }] }, ...round(1), ...round(2)];

  test('the summary model is asked with the recipe\'s texts, first for a summary and then for one that takes in the earlier one; no note tells the Review to read pages again', async () => {
    const compactor = detectPrivateTailCompactor();
    if (!compactor) throw new Error('the installed packages cannot fold');
    const asked: string[] = [];
    const prompts = DEFAULT_REVIEW_PROMPTS;
    const compaction = privateTailFold({
      settings: { triggerFraction: 0.85, keepRecentRounds: 1, summaryMaxTokens: 400, mode: 'model' }, compactor,
      pass: {
        base: { messages: [], assistantParticipant: AGENT, config: { model: 'mock', maxTokens: 400 } } as unknown as NormalizedRequest,
        complete: async (request: NormalizedRequest) => {
          asked.push(JSON.stringify(request));
          return { content: [{ type: 'text', text: `## Decided\nCONCLUSION-${asked.length}: meetings are on Thursdays.` }], stopReason: 'end_turn' } as never;
        },
      },
      roundParticipant: AGENT, noteParticipant: host, windowTokens: 50_000, prompts,
    });
    const first = await compaction.fold(tail, { keepRecentRounds: 1, journal: () => 'JOURNAL' });
    const second = await compaction.fold([...first!.tail, ...round(3)], { keepRecentRounds: 1, previous: first!.compaction, journal: () => 'JOURNAL' });
    expect(asked).toHaveLength(2);
    const wire = (text: string) => JSON.stringify(text).slice(1, -1);
    // Every part of both texts reaches the model, with the rounds and the earlier summary in their places.
    for (const [key, sent] of [['compaction.summary', asked[0]!], ['compaction.update', asked[1]!]] as const) {
      for (const part of prompts.text(key).split(/\{\w+\}/)) expect(sent).toContain(wire(part));
      expect(sent).not.toMatch(/\{(?:transcript|previous)\}/);
    }
    expect(asked[0]).toContain('results of round 1');
    expect(asked[1]).toContain('CONCLUSION-1');
    const notes = [first!, second!].map((folded) => JSON.stringify(folded.compaction.note));
    expect(notes[1]).toContain('CONCLUSION-2');
    expect(notes[1]).not.toContain('CONCLUSION-1');
    for (const text of [...notes, ...['compaction.summary', 'compaction.update', 'compaction.note'].map((key) => prompts.text(key))]) {
      expect(text).not.toMatch(/(?:read|open|ask for|show)\b[^.]*\bagain/i);
    }
    const journal = passJournalSummary({ queries: [], shows: [{ id: PAGE, exists: true, truncated: false, content: TEXT, sha256: digest(TEXT) }], evicted: new Set([PAGE]) });
    expect(journal).toContain(PAGE);
    expect(journal).not.toMatch(/(?:read|open|ask for|show)\b[^.]*\bagain/i);
  });

  test('a recipe text of the fold that names a placeholder twice, or not at all, is refused when the recipe loads', () => {
    const of = (text: string) => () => resolveReviewPrompts({ compaction: { summary: text } });
    expect(of('Sum up: {transcript}')).not.toThrow();
    expect(of('Sum up.')).toThrow('transcript');
    expect(of('{transcript} and {transcript}')).toThrow('transcript');
  });
});

describe('texts of an earlier version', () => {
  test('a recipe that still sets a retired prompt loads without it', () => {
    expect(RETIRED_REVIEW_PROMPT_KEYS.length).toBeGreaterThan(0);
    for (const key of RETIRED_REVIEW_PROMPT_KEYS) {
      expect([key, key in REVIEW_PROMPT_SPECS]).toEqual([key, false]);
      const resolved = resolveReviewPrompts({ ...nestedReviewPrompts({ [key]: 'An older text.' }), guidanceHeader: 'Guidance:' });
      expect([key, resolved?.guidanceHeader, resolved && key in resolved]).toEqual([key, 'Guidance:', false]);
    }
  });
});
