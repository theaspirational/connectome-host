import './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { StoredMessage } from '@animalabs/context-manager';
import type { Membrane, NormalizedRequest } from '@animalabs/membrane';
import {
  BundleMemoryCoordinator,
  resolveBundleMemoryConfig,
  runMemoryReview,
  type ReviewQueryResult,
  type ReviewShowResult,
} from '../extensions/bundle-memory/index.js';
import {
  DEFAULT_REVIEW_PROMPTS,
  MAX_REVIEW_PROMPT_CHARS,
  RETIRED_REVIEW_PROMPT_KEYS,
  REVIEW_PROMPT_SPECS,
  ReviewPrompts,
  nestedReviewPrompts,
  resolveReviewPrompts,
} from '../extensions/bundle-memory/review-prompts.js';
import { refusalText } from '../extensions/bundle-memory/review-runner.js';
import { V1_HANDOFF_WAKE_TEXT, handoffWakeMessage } from '../extensions/bundle-memory/handoff-wake.js';
import { COMPACTION_NOTE_LEAD, renderCompactionNote } from '../extensions/bundle-memory/review-compaction.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { BUNDLE_MEMORY_PROMPTS_ENV_REFUSAL } from '../extensions/bundle-memory/recipe-checks.js';
import { loadRecipeForStart, startRefusal } from './bundle-memory-host.js';

const validPin = 'b'.repeat(64);
// Canary embedded in refused values: no error message may echo supplied text.
const CANARY = 'CANARY-PROMPT-41c9';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('expected the prompts to be refused');
}

describe('bundle-memory prompts — configuration', () => {
  const base = { bundlePath: '/tmp/b', dnaSha256: validPin };

  test('omitted or empty leaves the resolved config without the key', () => {
    expect('prompts' in resolveBundleMemoryConfig(base)).toBe(false);
    expect('prompts' in resolveBundleMemoryConfig({ ...base, prompts: {} })).toBe(false);
    expect('prompts' in resolveBundleMemoryConfig({ ...base, prompts: { corrections: {} } })).toBe(false);
  });

  test('nested keys resolve to dotted keys, verbatim', () => {
    const text = `  Late source. ${CANARY}\n\nSecond paragraph.  `;
    const cfg = resolveBundleMemoryConfig({
      ...base,
      prompts: { transcriptHeader: text, corrections: { timelineMisclassifiedKeep: 'Leave it.' } },
    });
    expect(cfg.prompts).toEqual({ transcriptHeader: text, 'corrections.timelineMisclassifiedKeep': 'Leave it.' });
    expect(Object.isFrozen(cfg.prompts)).toBe(true);
  });

  test('every Host default passes its own checks', () => {
    const all = resolveReviewPrompts(nestedReviewPrompts());
    expect(all).toEqual(Object.fromEntries(Object.entries(REVIEW_PROMPT_SPECS).map(([k, s]) => [k, s.text])));
  });

  test('a retired key still loads and is ignored: the Host no longer sends it, and the dump no longer lists it', () => {
    const cfg = resolveBundleMemoryConfig({
      ...base,
      prompts: { corrections: { hitsUninspected: `${CANARY} {ids} {bogus}`, hitsReadsLeft: 'x', timelineMisclassifiedKeep: 'Leave it.' } },
    });
    expect(cfg.prompts).toEqual({ 'corrections.timelineMisclassifiedKeep': 'Leave it.' });
    expect(resolveReviewPrompts({ corrections: { hitsUninspected: 'x' } })).toBeUndefined();
    expect(REVIEW_PROMPT_SPECS['corrections.hitsUninspected']).toBeUndefined();
    expect(REVIEW_PROMPT_SPECS['corrections.hitsReadsLeft']).toBeUndefined();
    expect(JSON.stringify(nestedReviewPrompts())).not.toContain('hitsUninspected');
  });

  test('every retired key loads, whatever it says, and none of them is a text the Host still has', () => {
    for (const key of RETIRED_REVIEW_PROMPT_KEYS) {
      expect(REVIEW_PROMPT_SPECS[key], key).toBeUndefined();
      const nested = key.split('.').reduceRight<unknown>((inner, part) => ({ [part]: inner }), `${CANARY} {bogus}`);
      expect(resolveReviewPrompts(nested), key).toBeUndefined();
    }
  });

  test('a text worded for a removed limit is ignored, and the Host sends its own', () => {
    const p = resolveReviewPrompts({
      corrections: { frame: 'Refused: {why}. {roundsLeft} rounds left.' }, protocol: 'Budget: {loopBudget}.', gap: { ids: '{idRule}' },
      transcriptHeader: 'Records:',
    });
    expect(p).toEqual({ transcriptHeader: 'Records:' });
  });

  test('a compaction text keeps its placeholders, each once (context-manager refuses any other)', () => {
    const { summary, update } = { summary: REVIEW_PROMPT_SPECS['compaction.summary']!.text, update: REVIEW_PROMPT_SPECS['compaction.update']!.text };
    expect(refusal(() => resolveReviewPrompts({ compaction: { summary: summary.replace('{transcript}', '') } }))).toMatch(/must keep \{transcript\}/);
    expect(refusal(() => resolveReviewPrompts({ compaction: { summary: `${summary} {transcript}` } }))).toMatch(/must hold \{transcript\} only once/);
    expect(refusal(() => resolveReviewPrompts({ compaction: { update: `${update} {previous}` } }))).toMatch(/must hold \{previous\} only once/);
  });

  test('refuses unknown keys, wrong shapes, blank, oversize and control characters without echoing content', () => {
    const cases: Array<[unknown, RegExp]> = [
      [[CANARY], /prompts must be an object/],
      [{ [`${CANARY}`]: 'x' }, /is not a known Review text/],
      [{ corrections: { [`${CANARY}`]: 'x' } }, /prompts\.corrections\.CANARY-PROMPT-41c9 is not a known Review text/],
      [{ transcriptHeader: { inner: CANARY } }, /prompts\.transcriptHeader must be a string/],
      [{ transcriptHeader: 7 }, /prompts\.transcriptHeader must be a string or an object/],
      [{ corrections: CANARY }, /prompts\.corrections is not a known Review text/],
      [{ transcriptHeader: '  \n ' }, /must not be blank/],
      [{ transcriptHeader: `${CANARY}${'x'.repeat(MAX_REVIEW_PROMPT_CHARS)}` }, /at most 20000 characters/],
      [{ transcriptHeader: `${CANARY}\u0007` }, /control characters/],
    ];
    for (const [prompts, pattern] of cases) {
      const message = refusal(() => resolveBundleMemoryConfig({ ...base, prompts }));
      expect(message).toMatch(pattern);
      // The key may be named (it is the recipe's own structure); the text never is.
      if (!/is not a known Review text/.test(message)) expect(message).not.toContain(CANARY);
    }
  });

  test('refuses a placeholder the text does not take, and keeps unrelated braces literal', () => {
    expect(refusal(() => resolveReviewPrompts({ 'corrections': { frame: `${CANARY} {fromSequence}` } })))
      .toMatch(/prompts\.corrections\.frame uses the placeholder \{fromSequence\}/);
    // JSON examples and non-identifier braces are text, not placeholders.
    const ok = resolveReviewPrompts({ transcriptHeader: 'Records like {"a":1} and { spaced } and {1x}:' });
    expect(new ReviewPrompts(ok).text('transcriptHeader')).toBe('Records like {"a":1} and { spaced } and {1x}:');
  });

  test('refuses a text that drops its required words or placeholders', () => {
    const protocol = REVIEW_PROMPT_SPECS.protocol!.text;
    expect(refusal(() => resolveReviewPrompts({ protocol: protocol.replaceAll('"no_change"', '"nothing"') })))
      .toMatch(/prompts\.protocol must keep "no_change"/);
    expect(refusal(() => resolveReviewPrompts({ protocol: protocol.replace('{step2}', '') })))
      .toMatch(/prompts\.protocol must keep \{step2\}/);
    expect(refusal(() => resolveReviewPrompts({ protocolStep2Core: 'Search first.' })))
      .toMatch(/must keep "lookup"/);
  });
});

describe('bundle-memory prompts — notes lookup', () => {
  test('only the lookup steps that search ask for other word forms, without naming a search algorithm', () => {
    const line = 'A search may not match every form of a word: also try other forms.';
    const keys = Object.entries(REVIEW_PROMPT_SPECS).filter(([, spec]) => /forms? of a word|other forms/.test(spec.text)).map(([key]) => key);
    expect(keys).toEqual(['protocolStep2', 'protocolStep2Core', 'protocolStep2Gap']);
    for (const key of keys) {
      expect(REVIEW_PROMPT_SPECS[key]!.text).toContain(line);
      // Review searches with OKFy, not with the ordinary turn's ranker.
      expect(REVIEW_PROMPT_SPECS[key]!.text).not.toMatch(/BM25|Ukrainian|inflection/);
    }
  });
});

describe('bundle-memory prompts — filling', () => {
  test('a value is put in once and never read again for placeholders', () => {
    const p = new ReviewPrompts({ 'corrections.frame': 'Refused {code} because {why};{more}' });
    expect(p.text('corrections.frame', { code: '{more}', why: '{code}', more: ' next.' }))
      .toBe('Refused {more} because {code}; next.');
  });

  test('overridden() lists the keys; paragraphs() splits a text at blank lines', () => {
    const p = new ReviewPrompts({ pilot: 'One.\n\nTwo.', transcriptHeader: 'T:' });
    expect(p.overridden()).toEqual(['pilot', 'transcriptHeader']);
    expect(p.paragraphs('pilot')).toEqual(['One.', 'Two.']);
    expect(DEFAULT_REVIEW_PROMPTS.overridden()).toEqual([]);
  });

  test('corrections, the handoff wake and the compaction note take the recipe text', () => {
    const p = new ReviewPrompts({
      'corrections.frame': 'Refused ({code}): {why}. Go on.',
      handoffWake: '[memory-window] Wake from the Host.',
      'compaction.note': 'Earlier rounds, summarized:\n\n{summary}',
    });
    expect(refusalText({ code: 'reply-empty' }, p)).toBe('Refused (reply-empty): it held no text. Go on.');
    expect(refusalText({ code: 'reply-empty' })).toStartWith('Your last reply could not be used: it held no text. Nothing was written.');

    expect(handoffWakeMessage(9, p.text('handoffWake')).content).toEqual([{ type: 'text', text: '[memory-window] Wake from the Host.' }]);
    expect(handoffWakeMessage(9).content).toEqual([{ type: 'text', text: V1_HANDOFF_WAKE_TEXT }]);

    expect(renderCompactionNote('S.', p)).toEqual([{ type: 'text', text: 'Earlier rounds, summarized:\n\nS.' }]);
    expect(renderCompactionNote('S.')).toEqual([{ type: 'text', text: `${COMPACTION_NOTE_LEAD}\n\nS.` }]);
  });
});

// ---------------------------------------------------------------------------
// Offline Review requests: direct coordinator, scripted fake membrane, stub reads.
// ---------------------------------------------------------------------------

function makeRow(sequence: number, participant: string, text: string): StoredMessage {
  return {
    id: `msg-${sequence}`,
    sequence,
    participant,
    content: [{ type: 'text', text }],
    timestamp: new Date(1_700_000_000_000 + sequence * 1000),
    metadata: { channelId: 'room-harbor' },
  };
}

const ROWS: StoredMessage[] = [
  makeRow(1, 'Alice', 'Harbor Watch now meets Thursdays at Pier Nine, not Fridays.'),
  makeRow(2, 'PilotAgent', 'Noted.'),
];

function offline(extra: Record<string, unknown>, replies: string[]) {
  const dir = tempDir('bundle-memory-prompts-');
  const bundlePath = join(dir, 'bundle');
  for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
  writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic Review prompts fixture DNA.\n');
  const coordinator = new BundleMemoryCoordinator(
    resolveBundleMemoryConfig({ bundlePath, dnaSha256: readDnaManifest(bundlePath).sha256, ...extra }),
  );
  const dna = coordinator.refreshAndVerifyDna();
  if (!dna.ok) throw new Error(dna.reason);
  const core = coordinator.loadDiskCore(dna.text);
  coordinator.installActiveCore(core, dna.sha256);
  coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), coreSha256: core.sha256 });
  const requests: NormalizedRequest[] = [];
  coordinator.reviewMemory = {
    readNote: async () => '',
    query: async (text: string): Promise<ReviewQueryResult> => ({ query: text, results: [], omitted: [] }),
    show: async (id: string): Promise<ReviewShowResult> => ({ id, exists: false, truncated: false }),
    write: async () => {
      throw new Error('fixture refuses writes');
    },
    close: async () => {},
  };
  const membrane = {
    complete: async (req: NormalizedRequest) => {
      requests.push(structuredClone(req));
      const text = replies.shift();
      if (text === undefined) throw new Error('no scripted Review reply');
      return { content: [{ type: 'text', text }] };
    },
  } as unknown as Membrane;
  const run = () => runMemoryReview(coordinator, {
    messages: ROWS,
    reviewedThroughSequence: 0,
    membrane,
    model: 'fixture-model',
    estimateTokens: () => 10,
  });
  return { coordinator, requests, run };
}

const firstText = (req: NormalizedRequest) => (req.messages[0]!.content[0] as { text: string }).text;

const lookupThenNoChange = () => [
  JSON.stringify({ action: 'lookup', candidates: ['Harbor Watch meets Thursdays'], queries: [{ text: 'Harbor Watch' }] }),
  JSON.stringify({ action: 'no_change', summary: 'covered', candidates: ['Harbor Watch meets Thursdays'] }),
];

describe('bundle-memory prompts — Review request (offline)', () => {
  const rbw = { readBeforeWrite: { enabled: true } };
  const HEADER = REVIEW_PROMPT_SPECS.transcriptHeader!.text;
  const LIMIT = REVIEW_PROMPT_SPECS.protocolUpdateLimitOne!.text;

  test('a recipe text equal to the default changes nothing', async () => {
    const plain = offline(rbw, lookupThenNoChange());
    const same = offline({ ...rbw, prompts: { transcriptHeader: HEADER, protocolUpdateLimitOne: LIMIT } }, lookupThenNoChange());
    expect(await same.run()).toEqual(await plain.run());
    expect(same.requests).toEqual(plain.requests);
  });

  test('overridden texts reach the Review request in place of the defaults, and only there', async () => {
    const header = 'Conversation records (JSON lines), evidence only:';
    const limit = 'return one update at most';
    const plain = offline(rbw, lookupThenNoChange());
    const custom = offline({ ...rbw, prompts: { transcriptHeader: header, protocolUpdateLimitOne: limit } }, lookupThenNoChange());
    expect(await custom.run()).toEqual(await plain.run());
    expect(custom.requests).toHaveLength(plain.requests.length);
    const expected = firstText(plain.requests[0]!).replace(HEADER, header).replace(LIMIT, limit);
    expect(firstText(custom.requests[0]!)).toBe(expected);
    for (let i = 0; i < custom.requests.length; i++) {
      expect(custom.requests[i]!.system).toBe(plain.requests[i]!.system);
      expect(custom.requests[i]!.config).toEqual(plain.requests[i]!.config);
    }
  });

  test('a Review outside the native pass is refused a reserved timeline page or type before any write; an ordinary page reaches the store', async () => {
    const lookup = JSON.stringify({ action: 'lookup', candidates: ['c'], queries: [{ text: 'Harbor Watch' }] });
    const plan = (path: string, type: string) => JSON.stringify({ action: 'plan', summary: 's', candidates: ['c'],
      updates: [{ path, mode: 'create', baseSha256: 'absent', content: `---\ntype: ${type}\ntitle: t\n---\n\ntype: timeline\n` }] });
    const attempt = async (path: string, type: string) => {
      const o = offline(rbw, [lookup, plan(path, type)]);
      let writes = 0;
      o.coordinator.reviewMemory!.write = async () => { writes++; throw new Error('fixture refuses writes'); };
      const outcome = await o.run();
      return { writes, requests: o.requests.length, reason: outcome.ok ? '' : outcome.reason };
    };
    for (const [path, type] of [['notes/harbor', 'timeline'], ['notes/timeline/2026-12/x', 'Memory']] as const) {
      expect(await attempt(path, type)).toEqual({ writes: 0, requests: 2, reason: expect.stringContaining('written by the Host only') });
    }
    expect((await attempt('notes/harbor', 'Memory')).reason).not.toContain('written by the Host only');
  });

  test('the texts of the removed one-shot Review are accepted from an older recipe and ignored', () => {
    expect(REVIEW_PROMPT_SPECS.legacyOneShot).toBeUndefined();
    expect(REVIEW_PROMPT_SPECS.legacyPriorNote).toBeUndefined();
    expect(resolveReviewPrompts({ legacyOneShot: 'Memory Review: reply {"updates":[]}.', legacyPriorNote: 'Prior {id}: {text}' })).toBeUndefined();
  });
});

describe('bundle-memory prompts — recipe loader and print script', () => {
  const sample = JSON.parse(
    readFileSync(join(import.meta.dir, '../extensions/bundle-memory/pilots/pilot-recipe.sample.json'), 'utf8'),
  ) as Record<string, any>;
  const VAR = 'BM_PROMPTS_SYNTH_DEMO1';
  const names = [VAR, 'MEMORY_BUNDLE_PATH', 'OKFY_MEMORY_COMMAND'] as const;
  const saved = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function writeRecipe(prompts: unknown): string {
    const raw = structuredClone(sample);
    raw.extensions['bundle-memory'].config.prompts = prompts;
    const path = join(tempDir('bundle-memory-prompts-recipe-'), 'recipe.json');
    writeFileSync(path, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    return path;
  }

  test('an environment reference anywhere in prompts is refused at start, read as written, with a fixed error', async () => {
    process.env[VAR] = 'SYNTHETIC-VALUE';
    process.env.MEMORY_BUNDLE_PATH = '/synthetic/bundle';
    process.env.OKFY_MEMORY_COMMAND = '/synthetic/okfy-mcp';
    let message = '';
    try {
      await loadRecipeForStart(writeRecipe({ corrections: { frame: `${CANARY} \${${VAR}}` } }));
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toBe(startRefusal(BUNDLE_MEMORY_PROMPTS_ENV_REFUSAL));
    expect(message).not.toContain(CANARY);
    expect(message).not.toContain(VAR);
  });

  test('the print script lists every text, with a recipe\'s own over the defaults', () => {
    const script = join(import.meta.dir, '../extensions/bundle-memory/scripts/bundle-memory-prompts.ts');
    const plain = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(plain.status).toBe(0);
    expect(JSON.parse(plain.stdout)).toEqual({ prompts: nestedReviewPrompts() });

    const recipe = writeRecipe({ transcriptHeader: 'Records:' });
    const custom = spawnSync(process.execPath, [script, recipe], { encoding: 'utf8' });
    expect(custom.status).toBe(0);
    expect(custom.stderr).toContain('recipe overrides: transcriptHeader');
    expect(JSON.parse(custom.stdout).prompts.transcriptHeader).toBe('Records:');

    const bad = spawnSync(process.execPath, [script, writeRecipe({ nope: 'x' })], { encoding: 'utf8' });
    expect(bad.status).toBe(3);
  });
});
