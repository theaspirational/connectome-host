/**
 * v1IdleReview.fold: an Idle Review is two passes. Step 1 records the stretch (its timeline record and, if needed, core) and
 * is credited; step 2 tidies the notes by the Host's task list, with a plan and a write of its own. Real Host framework,
 * Chronicle, context manager and strategy; the model and the memory store (plain files) are scripted. All data is fictional.
 */
import { extensionRequestHooks } from './bundle-memory-host.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AgentFramework, HistoryModule, type Module, type ProcessEvent } from '@animalabs/agent-framework';
import { Membrane, type ContentBlock, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
import { withToolIsolation } from '../src/extensions.js';
import { buildFrameworkAgentConfig } from '../src/framework-agent-config.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import {
  hostMembraneRegistry, PRIVATE_COMPLETION_EVIDENCE, registerPrivateAttemptView, type DeclaresPrivateCompletionEvidence,
} from '../src/private-provider-attempt.js';
import { validateRecipe } from '../src/recipe.js';
import { BundleStore } from '../extensions/bundle-memory/bundle-store.js';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { BundleMemoryModule } from '../extensions/bundle-memory/module.js';
import { digest, OkfyWriteRefusedError, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import { BundleMemoryStrategy } from '../extensions/bundle-memory/strategy.js';
import { isIdleTimelinePage, timelineFoldState } from '../extensions/bundle-memory/timeline-file.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';
import { REVIEW_ACTOR, reviewWriteWire, type ReviewWriteOrigin } from '../extensions/bundle-memory/write-origin.js';

const AGENT = 'PilotAgent';
const REVIEW = '[Memory Review: private pass]';
const STEP_1 = 'This is step 1 of an Idle Review';
const STEP_2 = 'This is step 2 of an Idle Review';
const TOPIC = 'notes/meetings';
const RECORD = 'Decided: Ada moved the weekly meeting to Thursday.\nOpen: nothing.\nLast: Ada said thanks.';

type Reply = (request: ProviderRequest) => ContentBlock[] | Promise<ContentBlock[]>;
const text = (value: string): ContentBlock[] => [{ type: 'text', text: value }];
const json = (value: unknown): Reply => () => text(JSON.stringify(value));
const wire = (request: ProviderRequest) => JSON.stringify(request.messages);
/** About `tokens` tokens. */
const prose = (tokens: number) => {
  const unit = 'the harbor team keeps a steady weekly rhythm and writes it down ';
  return unit.repeat(Math.ceil((tokens * 2.9) / unit.length));
};

class Scripted implements ProviderAdapter, DeclaresPrivateCompletionEvidence {
  readonly name = 'scripted-two-steps';
  readonly reportsContentAlterations = true;
  readonly usageCacheConvention = 'cache-excluded' as const;
  readonly reviews: ProviderRequest[] = [];
  readonly ordinary: ProviderRequest[] = [];
  readonly replies: Reply[] = [];
  readonly answers: Reply[] = [];
  estimate: () => number = () => 10;
  [PRIVATE_COMPLETION_EVIDENCE](response: ProviderResponse) {
    return typeof response.providerStopReason === 'string' ? { protocol: 'anthropic-messages' as const, token: response.providerStopReason } : undefined;
  }
  supportsModel() { return true; }
  async complete(): Promise<ProviderResponse> { throw new Error('complete() is not used here'); }
  async stream(request: ProviderRequest, callbacks: Parameters<ProviderAdapter['stream']>[1],
    options?: Parameters<ProviderAdapter['stream']>[2]): Promise<ProviderResponse> {
    options?.onRequest?.(request);
    const review = wire(request).includes(REVIEW);
    const input = this.estimate();
    (review ? this.reviews : this.ordinary).push(request);
    const next = (review ? this.replies : this.answers).shift();
    if (review && !next) throw new Error('no scripted Review reply');
    const content = next ? await next(request) : text('Acknowledged.');
    for (const block of content) if (block.type === 'text') callbacks.onChunk?.(block.text);
    return { content, stopReason: 'end_turn', providerStopReason: 'end_turn', usage: { inputTokens: review ? 10 : input, outputTokens: 5 },
      model: request.model, rawRequest: request, raw: {} } as ProviderResponse;
  }
}

const dirs: string[] = [];
const frameworks: AgentFramework[] = [];
afterEach(async () => {
  while (frameworks.length) await frameworks.pop()!.stop();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const page = (title: string, body: string, front = '') => `---\ntype: Memory\ntitle: ${title}\ndescription: Synthetic.\n${front}---\n${body}\n`;
/** An open timeline record of an earlier stretch. */
const earlier = (day: number) => [`notes/timeline/2026-11/202611${String(day).padStart(2, '0')}t100000z-to-202611${String(day).padStart(2, '0')}t110000z-pressure-0123456789ab`,
  `---\ntype: timeline\ntitle: Day ${day}\nfolded: false\n---\nOn day ${day} a buoy was painted.\n`] as const;

async function start(clock: { now: number }, from?: string, seed: ReadonlyArray<readonly [string, string]> = [], native: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
  const dir = from ?? mkdtempSync(join(process.cwd(), 'tmp-two-steps-'));
  if (!from) dirs.push(dir);
  const bundlePath = join(dir, 'bundle');
  const put = (id: string, content: string) => {
    mkdirSync(dirname(join(bundlePath, id)), { recursive: true });
    writeFileSync(join(bundlePath, `${id}.md`), content);
  };
  const read = (id: string) => (existsSync(join(bundlePath, `${id}.md`)) ? readFileSync(join(bundlePath, `${id}.md`), 'utf8') : null);
  if (!from) {
    put('dna/10-fixture', 'Synthetic DNA.\n');
    put('core/standing', page('Standing context', 'Synthetic core: a fictional harbor team.'));
    put('meta/extraction-plan', '---\ntype: ExtractionPlan\ntypes: [Memory, timeline, facts]\n---\nSynthetic plan.\n');
    put(TOPIC, page('Meetings', 'The weekly meeting is on Monday.'));
    for (const [id, content] of seed) put(id, content);
    // With facts on, the start asks for a commit that declares their type.
    if (options.facts) for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-qm', 'seed']]) {
      execFileSync('git', ['-C', bundlePath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args]);
    }
  }
  const pages = (at = 'notes'): string[] => readdirSync(join(bundlePath, at), { withFileTypes: true }).flatMap((entry) =>
    (entry.isDirectory() ? pages(`${at}/${entry.name}`) : [`${at}/${entry.name}`.replace(/\.md$/, '')])).sort();
  const written: string[] = [];
  const refuse = { next: null as string | null };
  const memory: ReviewMemory = {
    async readNote() { return ''; },
    async query(query) { return { query, results: [{ id: TOPIC, type: 'Memory', title: 'Meetings', description: 'Synthetic', score: 1 }], omitted: [] }; },
    async show(id) {
      const content = read(id);
      return content === null ? { id, exists: false, truncated: false } : { id, exists: true, content, sha256: digest(content), truncated: false };
    },
    async list() {
      return { concepts: pages().map((id) => ({ id, title: /^title: (.*)$/m.exec(read(id)!)?.[1] ?? id, bytes: Buffer.byteLength(read(id)!) })) };
    },
    async write(id, content, base, _evidence, operationId) {
      if (refuse.next === id) { refuse.next = null; throw new OkfyWriteRefusedError(operationId!, 'synthetic refusal'); }
      const now = read(id);
      if (base !== (now === null ? 'absent' : digest(now))) throw new Error(`synthetic store: ${id} is not at its base`);
      put(id, content);
      written.push(id);
      return { commit: 'c'.repeat(40), sha256: digest(content) };
    },
    async close() {},
  };
  const config = { ...resolveBundleMemoryConfig({
    bundlePath, dnaSha256: readDnaManifest(bundlePath).sha256, readBeforeWrite: { enabled: true }, ...options,
    nativeReview: {
      enabled: true, reviewCeilingTokens: 100_000, v1Window: true, v1AutoStart: true, cacheTtlMs: 3_600_000, cacheTtlMarginMs: 900_000,
      v1EarlyStartPercent: 30, v1EarlyIdleMs: 30_000, v1Handoff: true, v1Snapshot: true, v1Timeline: true, v1TimelineFiles: true,
      v1IdleReview: { fold: true, maxPlanUpdates: 6, instructions: 'Keep one page per harbor topic.' }, v1PressureMaxAttempts: 2, ...native,
    },
  // The store here is a synthetic one, without Git.
  }), gitPublication: undefined, dnaSha256: readDnaManifest(bundlePath).sha256 };
  const coordinator = new BundleMemoryCoordinator(config);
  coordinator.provider = 'anthropic';
  const strategy = new BundleMemoryStrategy(coordinator, 'claude-haiku-5-5', () => clock.now);
  const adapter = new Scripted();
  const recipe = validateRecipe({ name: 'two-steps', agent: { name: AGENT, model: 'claude-haiku-5-5', provider: 'anthropic', systemPrompt: '', clock: false } });
  const membrane = new Membrane(new LoggingProviderAdapter(adapter, join(dir, 'calls.jsonl')), {
    ...extensionRequestHooks({ modules: [], strategies: new Map(), requestGuards: [(raw: unknown, normalized: unknown) => {
      const price = (strategy as unknown as { nativeRequestEstimator(r: unknown): number }).nativeRequestEstimator;
      adapter.estimate = () => price(normalized);
      coordinator.assertProviderPack(raw as never, normalized as never);
    }] } as never),
    assistantParticipant: AGENT, registry: hostMembraneRegistry(),
  });
  registerPrivateAttemptView(membrane);
  const module = new BundleMemoryModule(coordinator, async () => memory);
  const inbox: Module = {
    name: 'inbox', async start() {}, async stop() {}, getTools: () => [], async handleToolCall() { return { success: false, error: 'none' }; },
    async onProcess(event: ProcessEvent) {
      return event.type !== 'external-message' ? {} : {
        addMessages: [{ participant: 'User', content: [{ type: 'text', text: String((event as { content?: unknown }).content) }] }], requestInference: true };
    },
  };
  const outcomes: string[] = [];
  const record = coordinator.recordNativeReviewPass.bind(coordinator);
  coordinator.recordNativeReviewPass = ((code: string, ...rest: never[]) => { outcomes.push(code); return (record as (...a: unknown[]) => void)(code, ...rest); }) as never;
  const fw = await AgentFramework.create({
    storePath: join(dir, 'store'), membrane, maintenanceIntervalMs: 0, modules: [module, inbox, new HistoryModule()],
    errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false as const }) },
    agents: [withToolIsolation({ ...buildFrameworkAgentConfig(recipe, AGENT, 'claude-haiku-5-5', strategy), contextBudgetTokens: 87_500, maxTokens: 13_125 }, { denyToolsAtDispatch: [] })],
  });
  frameworks.push(fw);
  const own = fw as unknown as { openPrivateMainRound(...args: unknown[]): Promise<unknown> };
  const open = own.openPrivateMainRound.bind(fw);
  /** Openings from this one on are declined, as while the framework is busy. */
  const declineAfter = { left: Infinity };
  own.openPrivateMainRound = async (...args) => (declineAfter.left-- > 0 ? open(...args) : { ok: false, declined: 'synthetic: busy' });
  module.setFramework(fw);
  fw.start();
  const cm = fw.getAgent(AGENT)!.getContextManager();
  const push = (content: string) => fw.pushEvent({ type: 'external-message', source: 'fixture', content } as ProcessEvent);
  const until = async (holds: () => boolean, what: string) => {
    for (const end = Date.now() + 10_000; !holds();) {
      if (Date.now() > end) throw new Error(`timed out: ${what}`);
      await Bun.sleep(2);
    }
  };
  return {
    dir, fw, cm, strategy, coordinator, adapter, outcomes, written, refuse, declineAfter, read, put, pages, push, until,
    /** One ordinary turn, to its end. */
    say: async (content: string) => {
      const sent = adapter.ordinary.length;
      push(content);
      await until(() => adapter.ordinary.length > sent && cm.getAllMessages().at(-1)?.participant === AGENT && !coordinator.isTurnActiveOrParked(), 'the turn');
    },
    /** One maintenance tick after `ms` of quiet. */
    tick: async (ms = 31_000) => {
      clock.now += ms;
      await fw.maintenanceTick();
      await fw.runUntilIdle();
    },
    open: () => pages('notes/timeline').filter((id) => timelineFoldState(read(id)!) === 'unfolded'),
    /** The page of the last Idle Review. */
    record: () => strategy.getV1Timeline().at(-1)!.writes.map((write) => write.path).find(isIdleTimelinePage)!,
    stop: async () => { frameworks.splice(frameworks.indexOf(fw), 1); await fw.stop(); },
  };
}
type Host = Awaited<ReturnType<typeof start>>;

/** Step 1: nothing for core, and a record that leaves something for the notes, or not. */
const recorded = (more: Record<string, unknown> = { idle_work: true }) =>
  json({ action: 'no_change', summary: 'The meeting day', candidates: [], handoff: RECORD, ...more });
/** Step 2: read the topic page and the records, then carry them into it and fold them. */
const look = (...ids: string[]) => json({ action: 'lookup', candidates: ['meeting day'], queries: [{ text: 'meeting' }], shows: [TOPIC, ...ids] });
const carry = (h: Host, ids: () => string[], day = 'Thursday'): Reply => () => text(JSON.stringify({
  action: 'plan', summary: 'Folded the meeting day', candidates: ['meeting day'],
  updates: [{ path: TOPIC, mode: 'update', baseSha256: digest(h.read(TOPIC)!),
    content: page('Meetings', [`The weekly meeting is on ${day}.`, '', ...ids().map((id) => `Source: [Record](/${id}.md)`)].join('\n')) }],
  folded: ids(),
}));
const tidying = (h: Host, ids: () => string[] = () => [h.record()]): Reply[] =>
  [(request) => look(...ids())(request), carry(h, ids)];
const steps = (h: Host) => h.adapter.reviews.map((request) => (wire(request).includes(STEP_1) ? 1 : wire(request).includes(STEP_2) ? 2 : 0));

async function conversation(seed: ReadonlyArray<readonly [string, string]> = [], native: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
  const clock = { now: 1_000_000 };
  const h = await start(clock, undefined, seed, native, options);
  await h.say(`ONE: ${prose(31_000)}`);
  return { h, clock };
}

describe('an Idle Review in two steps', () => {
  test('step 1 records and is credited; step 2 carries that record into notes and folds it, over the same conversation', async () => {
    const { h } = await conversation();
    h.adapter.replies.push(recorded(), ...tidying(h));
    await h.tick();
    expect(steps(h)).toEqual([1, 2, 2]);
    const [first, second] = h.adapter.reviews.map(wire);
    // The recipe's guidance for tidying, the task list and the folds are step 2's; the record is step 1's.
    for (const said of ['Keep one page per harbor topic.', 'This idle pass also folds the timeline', 'Host task list']) {
      expect(first).not.toContain(said);
      expect(second).toContain(said);
    }
    expect(first).toContain('The host saves it as a timeline record');
    expect(second).not.toContain('The host saves it as a timeline record');
    expect(second).toContain(`The record of the last stretch you reviewed is ${h.record()}.`);
    // The conversation before the private message is the one step 1 was sent, so the provider's cache of it holds.
    const [a, b] = h.adapter.reviews;
    expect(b!.messages.slice(0, -1)).toEqual(a!.messages.slice(0, -1));
    expect([b!.system, b!.tools]).toEqual([a!.system, a!.tools]);
    // Two plans: the record first; then the topic page, and the fold of the record last.
    expect(h.written).toEqual([h.record(), TOPIC, h.record()]);
    expect(h.open()).toEqual([]);
    expect(h.read(TOPIC)).toContain('on Thursday');
    // Credited once, with one record and one timeline entry of the stretch.
    expect(h.outcomes).toEqual(['credited']);
    expect(h.pages('notes/timeline')).toHaveLength(1);
    expect(h.strategy.getV1Timeline()).toHaveLength(1);
    expect(h.strategy.getReviewedThroughSequence()).toBe(h.cm.getAllMessages().at(-1)!.sequence);
    expect(h.strategy.getState().reviewWriteJournal ?? null).toBeNull();
    // Nothing is owed any more, and the next window opens with the record of step 1.
    await h.tick();
    expect(h.adapter.reviews).toHaveLength(3);
    await h.say('TWO: what is next?');
    expect(wire(h.adapter.ordinary.at(-1)!)).toContain('Ada moved the weekly meeting to Thursday');
    expect(wire(h.adapter.ordinary.at(-1)!)).not.toContain('ONE: ');
  }, 60_000);

  test('carryReasoning: in either step a reply goes back with its reasoning to the next round of that step, and to no other pass', async () => {
    const { h } = await conversation([], { carryReasoning: true });
    const thinking = (name: string, reply: Reply): Reply => async (request) =>
      [{ type: 'thinking', thinking: '', signature: `SIGNED-${name}` } as ContentBlock, ...await reply(request)];
    const [second, last] = tidying(h);
    h.adapter.replies.push(thinking('A', () => text('no decision')), thinking('B', recorded()), thinking('C', second!), thinking('D', last!));
    await h.tick();
    expect(steps(h)).toEqual([1, 1, 2, 2]);
    expect(h.written).toEqual([h.record(), TOPIC, h.record()]);
    expect(h.adapter.reviews.map((request) => [...wire(request).matchAll(/SIGNED-(\w)/g)].map((m) => m[1]).join(''))).toEqual(['', 'A', '', 'C']);
    await h.say('TWO: what is next?');
    expect(h.adapter.ordinary.map(wire).join()).not.toContain('SIGNED-');
  }, 60_000);

  test('step 1 changes core only: a plan for notes is answered with why; a core page needs no search', async () => {
    const { h } = await conversation();
    const core = page('Standing context', 'Synthetic core: a fictional harbor team. Never move the red buoy.');
    h.adapter.replies.push(
      json({ action: 'plan', summary: 's', candidates: ['rule'], updates: [{ path: TOPIC, mode: 'update', patch: [{ old: 'Monday', new: 'Thursday' }] }] }),
      json({ action: 'plan', summary: 'A rule on the buoy', candidates: ['rule'], handoff: RECORD, idle_work: false, updates: [
        { path: 'core/standing', mode: 'update', patch: [{ old: 'a fictional harbor team.', new: 'a fictional harbor team. Never move the red buoy.' }] }] }));
    await h.tick();
    expect(steps(h)).toEqual([1, 1]);
    expect(wire(h.adapter.reviews[1]!)).toContain(`the plan writes ${TOPIC}, and this step writes pages under core/ only`);
    expect(h.read('core/standing')).toBe(core);
    // Its answer that the record leaves nothing for notes is kept: the record is folded, and there is no step 2.
    expect(h.written).toEqual(['core/standing', h.record()]);
    expect(h.open()).toEqual([]);
    expect(h.outcomes).toEqual(['credited']);
  }, 60_000);

  test('what step 2 writes names the rows it follows, so a gap recorded before or after it can still be retried', async () => {
    const { h } = await conversation();
    const origins: Array<ReviewWriteOrigin | undefined> = [];
    const inner = h.strategy as unknown as { saveReviewWriteJournal(journal: { origin?: ReviewWriteOrigin } | null): void };
    const save = inner.saveReviewWriteJournal.bind(h.strategy);
    inner.saveReviewWriteJournal = (journal) => { if (journal) origins.push(journal.origin); save(journal); };
    h.adapter.replies.push(recorded(), ...tidying(h));
    await h.tick();
    expect(steps(h)).toEqual([1, 2, 2]);
    const through = h.strategy.getReviewedThroughSequence();
    const [first, last] = [origins[0]!, origins.at(-1)!];
    expect(last).toEqual({ trigger: first.trigger, fromSequence: through, throughSequence: through });

    // The history as OKFy writes it from those records, and a gap after the stretch whose first Gap Review failed.
    const bundle = join(h.dir, 'bundle');
    const git = (at: number, ...args: string[]) => execFileSync('git', ['-C', bundle, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', ...args], {
      env: { PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_COMMITTER_DATE: `@${at} +0000`, GIT_AUTHOR_DATE: `@${at} +0000` } });
    const commit = (at: number, origin: ReviewWriteOrigin) => {
      const { label, span } = reviewWriteWire(origin) as { label: string; span?: number[] };
      h.put(TOPIC, page('Meetings', `Version ${at}.`));
      git(at, 'add', '-A');
      git(at, 'commit', '-qm', `memory(${label}): write: ${TOPIC}`, '-m',
        `Okfy-Operation: op-${at}\nOkfy-Actor: ${REVIEW_ACTOR}${span ? `\nOkfy-Span: ${span.join('-')}` : ''}`);
    };
    git(1_000, 'init', '-q', '-b', 'main');
    commit(1_000, first);
    commit(1_100, last);
    const store = new BundleStore({ bundlePath: bundle, dnaSha256: readDnaManifest(bundle).sha256 });
    const gap = () => store.gapHistory(3, through + 1, through + 4, 2_000_000, through + 20);
    expect(gap()).toBe('clean');
    commit(3_000, last);
    expect(gap()).toBe('clean');
  }, 60_000);

  test('nothing to tidy: step 2 sends no request; a record without an answer about notes stays open for it', async () => {
    const { h } = await conversation();
    h.adapter.replies.push(recorded({ idle_work: false }));
    await h.tick();
    await h.tick();
    expect(steps(h)).toEqual([1]);
    expect(h.open()).toEqual([]);

    await h.say(`TWO: ${prose(31_000)}`);
    h.adapter.replies.push(recorded({}), json({ action: 'no_change', summary: 'The page says it already.', candidates: [] }));
    await h.tick();
    expect(steps(h)).toEqual([1, 1, 2]);
    // The model decides that nothing is to be carried: the record is not folded for the sake of a shorter queue.
    expect(h.open()).toEqual([h.record()]);
    expect(h.strategy.getState().pendingGeneration).not.toBeNull();
    await h.tick();
    expect(h.adapter.reviews).toHaveLength(3);
  }, 60_000);

  test('without v1Handoff step 1 is asked for the record all the same, and the next window does not open with it', async () => {
    const { h } = await conversation([], { v1Handoff: false });
    h.adapter.replies.push(recorded(), ...tidying(h));
    await h.tick();
    expect(steps(h)).toEqual([1, 2, 2]);
    expect(h.read(h.record())).toContain('Ada moved the weekly meeting to Thursday');
    await h.say('TWO: what is next?');
    const next = wire(h.adapter.ordinary.at(-1)!);
    expect(next).not.toContain('ONE: ');
    expect(next).not.toContain('Ada moved the weekly meeting to Thursday');
  }, 60_000);

  test('five open records, ten Idle Reviews: never more than five are open after one', async () => {
    const { h } = await conversation([1, 2, 3, 4, 5].map(earlier));
    for (let n = 0; n < 10; n++) {
      h.adapter.replies.push(recorded(), ...tidying(h));
      await h.tick();
      expect(h.open()).toHaveLength(5);
      expect(h.outcomes).toHaveLength(n + 1);
      await h.say(`NEXT-${n}: ${prose(31_000)}`);
    }
  }, 120_000);

  test('step 2 fails: what step 1 stored stays, the record stays open, and it is tried again after a pause, then left to the next Idle Review', async () => {
    const { h } = await conversation();
    const reviewed = () => h.strategy.getReviewedThroughSequence();
    h.adapter.replies.push(recorded(), (r) => look(h.record())(r), carry(h, () => [h.record()]));
    h.refuse.next = TOPIC;
    await h.tick();
    expect(steps(h)).toEqual([1, 2, 2]);
    expect(h.written).toEqual([h.record()]);
    expect(h.open()).toEqual([h.record()]);
    expect(h.outcomes).toEqual(['credited']);
    const at = reviewed();
    expect(at).toBe(h.cm.getAllMessages().at(-1)!.sequence);
    expect([h.coordinator.hasUnreconciledWrite(), h.strategy.getState().reviewWriteJournal ?? null]).toEqual([false, null]);
    // The agent goes on in its next window.
    await h.say('TWO: go on');
    expect(wire(h.adapter.ordinary.at(-1)!)).not.toContain('ONE: ');
    // Not before the pause; then once more, and this time it is refused again (two tries here).
    await h.tick(1_000);
    expect(h.adapter.reviews).toHaveLength(3);
    h.adapter.replies.push(json({ action: 'nonsense' }), json({ action: 'nonsense' }), json({ action: 'nonsense' }));
    await h.tick(61_000);
    expect(steps(h).slice(3).every((step) => step === 2)).toBe(true);
    h.adapter.replies.length = 0;
    const spent = h.adapter.reviews.length;
    await h.tick(3_600_000);
    expect(steps(h).slice(spent).filter((step) => step === 2)).toEqual([]);
    // Nothing of the stretch is reviewed or recorded a second time.
    expect(h.pages('notes/timeline').filter((id) => id === h.record())).toHaveLength(1);
    expect(reviewed()).toBeGreaterThanOrEqual(at);
  }, 60_000);

  test('a message between the steps: its turn runs first, in the next window, and step 2 follows', async () => {
    const { h } = await conversation();
    // The turn is alive when step 1 is credited, and ends after it.
    let answer!: () => void;
    const held = new Promise<void>((done) => { answer = done; });
    h.adapter.answers.push(async () => { await held; return text('It is noted.'); });
    h.adapter.replies.push(async (request) => {
      h.push('BETWEEN: is the pier open?');
      await h.until(() => h.adapter.ordinary.length === 2, 'the turn beside step 1');
      return recorded()(request);
    });
    const tick = h.tick();
    await h.until(() => h.outcomes.length === 1, 'the credit of step 1');
    answer();
    await tick;
    expect([steps(h), h.outcomes]).toEqual([[1], ['credited']]);
    await h.until(() => !h.coordinator.isTurnActiveOrParked(), 'the end of the turn');
    await h.say('AFTER: and the ferry?');
    expect(wire(h.adapter.ordinary.at(-1)!)).not.toContain('ONE: ');
    h.adapter.replies.push(...tidying(h));
    await h.tick(1_000);
    expect(steps(h)).toEqual([1, 2, 2]);
    expect(h.open()).toEqual([]);
    // Step 2 is told so: the conversation it sees holds messages no Review has read.
    const two = wire(h.adapter.reviews[1]!);
    expect(two).toContain('AFTER: and the ferry?');
    expect(two).toContain('what came after that is reviewed later');
    // The messages stay unreviewed: step 2 credits none of them.
    expect(h.strategy.getReviewedThroughSequence()).toBeLessThan(h.cm.getAllMessages().find((m) => JSON.stringify(m.content).includes('BETWEEN'))!.sequence);
    expect(h.strategy.getV1Timeline()).toHaveLength(1);
  }, 60_000);

  test('a restart between the steps: step 2 is done by the next process without a message, and once only', async () => {
    const { h, clock } = await conversation();
    h.adapter.replies.push(recorded());
    h.declineAfter.left = 1;
    await h.tick();
    expect([steps(h), h.outcomes, h.open()]).toEqual([[1], ['credited'], [h.record()]]);
    const at = h.strategy.getReviewedThroughSequence();
    await h.stop();

    const again = await start(clock, h.dir);
    again.adapter.replies.push(...tidying(again));
    await again.tick(1_000);
    expect(steps(again)).toEqual([2, 2]);
    expect(again.open()).toEqual([]);
    expect(again.read(TOPIC)).toContain('on Thursday');
    expect(again.strategy.getReviewedThroughSequence()).toBe(at);
    expect(again.strategy.getV1Timeline()).toHaveLength(1);
    await again.stop();

    const third = await start(clock, h.dir);
    await third.tick(1_000);
    expect(third.adapter.reviews).toEqual([]);
    // The window of step 1 still opens its next one.
    await third.say('TWO: go on');
    expect(wire(third.adapter.ordinary.at(-1)!)).not.toContain('ONE: ');
    expect(wire(third.adapter.ordinary.at(-1)!)).toContain('Ada moved the weekly meeting to Thursday');
  }, 60_000);

  test('step 2 that found nothing to change and left the record open is not paid again after a restart; the next Idle Review\'s is done', async () => {
    const { h, clock } = await conversation();
    h.adapter.replies.push(recorded(), json({ action: 'no_change', summary: 'Nothing to change yet.', candidates: [] }));
    await h.tick();
    const record = h.record();
    expect([steps(h), h.outcomes, h.open()]).toEqual([[1, 2], ['credited'], [record]]);
    await h.stop();

    const again = await start(clock, h.dir);
    for (let i = 0; i < 3; i++) await again.tick(1_000);
    expect(again.adapter.reviews).toEqual([]);
    expect(again.open()).toEqual([record]);
    await again.say(`NEXT: ${prose(31_000)}`);
    again.adapter.replies.push(recorded(), json({ action: 'no_change', summary: 'Nothing to change yet.', candidates: [] }));
    await again.tick();
    expect(steps(again)).toEqual([1, 2]);
    await again.stop();
  }, 60_000);

  test('step 2 that used up its tries is not paid again after a restart either; the next Idle Review\'s is done', async () => {
    const { h, clock } = await conversation();
    const nonsense = Array.from({ length: 12 }, () => json({ action: 'nonsense' }));
    h.adapter.replies.push(recorded(), ...nonsense);
    await h.tick();
    await h.tick(61_000);
    const [record, sent] = [h.record(), h.adapter.reviews.length];
    expect(sent).toBeGreaterThan(2);
    await h.tick(3_600_000);
    expect(h.adapter.reviews).toHaveLength(sent);
    expect(h.open()).toEqual([record]);
    await h.stop();

    const again = await start(clock, h.dir);
    for (let i = 0; i < 3; i++) await again.tick(61_000);
    expect(again.adapter.reviews).toEqual([]);
    await again.say(`NEXT: ${prose(31_000)}`);
    again.adapter.replies.push(recorded(), json({ action: 'no_change', summary: 'Nothing to change yet.', candidates: [] }));
    await again.tick();
    expect(steps(again)).toEqual([1, 2]);
    await again.stop();
  }, 60_000);

  // With v1SnapshotBeside the framework admits a round beside a turn; without it a round waits for the turn's end.
  for (const [label, native] of [['', {}], [' (v1SnapshotBeside)', { v1SnapshotBeside: true }]] as const) {
    test(`a message during step 2: the turn runs beside it on the window as it is, and the next window opens after it${label}`, async () => {
      const { h } = await conversation([], native);
      h.adapter.replies.push(recorded(), async (request) => {
        await h.say('BESIDE: is the pier open?');
        return look(h.record())(request);
      }, carry(h, () => [h.record()]));
      await h.tick();
      expect(steps(h)).toEqual([1, 2, 2]);
      expect(wire(h.adapter.ordinary.at(-1)!)).toContain('ONE: ');
      expect(h.open()).toEqual([]);
      await h.say('AFTER: and the ferry?');
      const next = wire(h.adapter.ordinary.at(-1)!);
      expect(next).not.toContain('ONE: ');
      expect(next).toContain('BESIDE: ');
    }, 60_000);

    test(`the window fills during step 2: it ends without a write, the waiting turn runs in the next window, and step 2 is done later${label}`, async () => {
      const { h } = await conversation([], native);
      let ended = false;
      h.adapter.replies.push(recorded(), async (request) => {
        h.push(`FULL: ${prose(45_000)}`);
        // The answer comes only after the turn that did not wait for it.
        await h.until(() => h.adapter.ordinary.length === 2, 'the held turn');
        ended = true;
        return look(h.record())(request);
      });
      const tick = h.tick();
      await h.until(() => ended, 'the turn');
      await tick;
      await h.until(() => !h.coordinator.isTurnActiveOrParked() && h.cm.getAllMessages().at(-1)?.participant === AGENT, 'the reply');
      const full = wire(h.adapter.ordinary[1]!);
      expect(full).toContain('FULL: ');
      expect(full).not.toContain('ONE: ');
      expect(h.written).toEqual([h.record()]);
      expect(h.strategy.getV1Timeline().map((entry) => entry.kind)).toEqual(['credited']);
      expect(h.open()).toEqual([h.record()]);
      h.adapter.replies.push(...tidying(h));
      await h.tick(61_000);
      expect(steps(h).slice(0, 4)).toEqual([1, 2, 2, 2]);
      expect(h.open()).toEqual([]);
    }, 60_000);
  }
});

describe('facts', () => {
  const FACTS = 'notes/facts/weekly-meeting';
  const facts = (title: string, body: string, front = '') => page(title, body, front).replace('type: Memory', 'type: facts');
  const table = (...rows: string[]) => `| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n${rows.join('\n')}`;
  const MONDAY = '| weekly meeting | day | Monday | 2026-09-01 | | said Ada |';
  const seed = [[FACTS, facts('weekly meeting', table(MONDAY))], ['notes/facts/buoy', facts('buoy', table('| buoy | color | red | last spring | | seen |'))]] as const;
  const fact = (value: string, from: string, more: object = {}) => ({ subject: 'weekly meeting', property: 'day', value, from, basis: 'said Ada', ...more });
  /** Step 2 that folds the record, with facts beside its plan. */
  const folding = (h: Host, facts: unknown[]): Reply => async (request) => text(JSON.stringify({ ...JSON.parse((await carry(h, () => [h.record()])(request) as Array<{ text: string }>)[0]!.text), facts }));

  test('step 1 gives the rows of its stretch; step 2 finds them there, is told what is not settled or no row, and settles it', async () => {
    const { h } = await conversation([...seed, ['notes/facts/pier', facts('pier', table('| pier | state | open | 2026-10-01 | | said Ada |', '| pier | state | shut | 2026-10-01 | | seen |'))]], {}, { facts: true, gitPublication: true });
    h.adapter.replies.push(recorded({ idle_work: true, facts: [fact('Thursday', '2026-12-10')] }), (request) => look(h.record())(request),
      folding(h, [fact('Thursday', '2026-12-10'), { subject: 'pier', property: 'state', value: 'open', from: '2026-10-01', basis: 'said Ada', remove: true },
        { subject: 'buoy', property: 'color', value: 'red', from: '≤2026-06-01', basis: 'seen' }]));
    await h.tick();
    expect(steps(h)).toEqual([1, 2, 2]);
    const [first, second, answered] = h.adapter.reviews.map(wire);
    for (const said of [first, second]) for (const part of ['Facts: values that change', 'Subjects: pier, weekly meeting. Properties: ']) expect(said).toContain(part);
    const tidy = ['pier | state: open from 2026-10-01 (said Ada) or shut from 2026-10-01 (seen)', '| buoy | color | red | last spring | | seen | (its from'];
    for (const part of tidy) {
      expect(first).not.toContain(part);
      expect(second).toContain(part);
    }
    expect(answered).toContain('weekly meeting | day | Thursday since 2026-12-10');
    const now = h.read(FACTS)!;
    expect(now.match(/\| Thursday \|/g)).toHaveLength(1);
    expect(h.read('notes/facts/pier')).not.toContain('| open |');
    expect(h.read('notes/facts/buoy')).toContain('| buoy | color | red | ≤2026-06-01 |  | seen |');
    expect(h.open()).toEqual([]);
    expect(h.written.indexOf(FACTS)).toBeLessThan(h.written.indexOf(h.record()));
  }, 60_000);

  test('a page of facts is on no task list, however large or old', async () => {
    const rows = Array.from({ length: 120 }, (_, i) => `| S${i} | day | value ${i} ${'x'.repeat(40)} | 2026-09-01 | | said Ada |`);
    const { h } = await conversation([[FACTS, facts('weekly meeting', table(...rows), 'expires: 2020-01-01\n')]], { maxNoteBytes: 4096 }, { facts: true, gitPublication: true });
    h.adapter.replies.push(recorded(), ...tidying(h));
    await h.tick();
    expect(steps(h)).toEqual([1, 2, 2]);
    expect(wire(h.adapter.reviews[1]!)).not.toContain(`- ${FACTS}`);
  }, 60_000);

  test('off, nothing is asked, said or checked', async () => {
    const { h } = await conversation(seed);
    h.adapter.replies.push(recorded({ idle_work: true, facts: [fact('Thursday', '2026-12-10')] }), (request) => look(FACTS, h.record())(request), folding(h, [fact('Thursday', 'soon')]));
    await h.tick();
    expect(steps(h)).toEqual([1, 2, 2]);
    expect(h.adapter.reviews.map(wire).join()).not.toContain('Facts: values');
    expect(h.read(FACTS)).toBe(seed[0]![1]);
  }, 60_000);

  test('it needs the step that writes the rows', async () => {
    await expect(conversation([], { v1IdleReview: { fold: false } }, { facts: true, gitPublication: true })).rejects.toThrow('facts requires nativeReview.v1IdleReview.fold');
    await expect(conversation([], {}, { facts: 'yes' })).rejects.toThrow('facts must be true or false');
  });
});
