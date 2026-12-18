// Native private Memory Review on the ordinary Anthropic Messages route.
// The real Host LoggingAnthropicAdapter (membrane's AnthropicAdapter and the
// Anthropic SDK) sends to a local Bun.serve fake Messages endpoint that
// answers with scripted SSE. Synthetic DNA, core, conversation, key and
// private Review client; no network beyond 127.0.0.1, no provider,
// credential file, gate, live agent or private history.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentFramework, HistoryModule, type Module, type ProcessEvent, type TraceEvent } from '@animalabs/agent-framework';
import { Membrane, type ContentBlock, type ProviderRequest, type YieldingStream } from '@animalabs/membrane';
import {
  BundleMemoryCoordinator,
  BundleMemoryModule,
  BundleMemoryStrategy,
  resolveBundleMemoryConfig,
  type ReviewQueryResult,
  type ReviewShowResult,
} from '../extensions/bundle-memory/index.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { consumePrivateRound } from '../extensions/bundle-memory/native-review.js';
import { ordinaryMemoryTools } from '../extensions/bundle-memory/notes-scope.js';
import { digest, type ReviewMemory } from '../extensions/bundle-memory/okfy.js';
import type { ProviderCallRecord } from '../src/call-ledger.js';
import { CredentialMonitor } from '../src/credential-state.js';
import { extensionRequestHooks, withToolIsolation } from '../src/extensions.js';
import { buildFrameworkAgentConfig, membraneCachingOverride } from '../src/framework-agent-config.js';
import { LoggingAnthropicAdapter } from '../src/logging-adapter.js';
import { supportsPrivateAttemptView } from '../src/private-attempt-view.js';
import {
  currentPrivateProviderAttempt,
  PrivateAttemptUnsupportedError,
  hostMembraneRegistry,
  registerPrivateAttemptView,
  runPrivateProviderAttempt,
} from '../src/private-provider-attempt.js';
import { recipeFormatter } from '../src/recipe-formatter.js';
import { validateRecipe } from '../src/recipe.js';

const AGENT = 'PilotAgent';
const SAMPLE_MEMORY_TOOLS = ['okfy_show', 'okfy_overview', 'okfy_query', 'okfy_write', 'okfy_propose', 'okfy_history'];
const SUFFIX_MARK = '[Memory Review: private pass]';
const PRIVATE_REPLY_MARK = 'private-lookup-reply-a41d';
const ECHO = 'SYNTHETIC-PRIVATE-ECHO-PLACEHOLDER';
const HAS_SHARED_ROUND = typeof (AgentFramework.prototype as unknown as { openPrivateMainRound?: unknown }).openPrivateMainRound === 'function';

type Json = Record<string, unknown>;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

// --- Scripted Messages SSE -------------------------------------------------

type Reply = (req?: Request) => Response | Promise<Response>;
type Block = { type: 'text'; text: string } | { type: 'thinking'; thinking: string; signature: string };

function sse(events: Json[]): Response {
  const body = events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'request-id': 'req_synthetic' } });
}
function messages(id: string, blocks: Block[], stopReason: string | null = 'end_turn'): Reply {
  return () => sse(messageEvents(id, blocks, stopReason));
}
function messageEvents(id: string, blocks: Block[], stopReason: string | null = 'end_turn'): Json[] {
  const events: Json[] = [{
    type: 'message_start',
    message: {
      id: `msg_${id}`, type: 'message', role: 'assistant', model: 'synthetic', content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }];
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
    } else {
      events.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: b.thinking } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: b.signature } });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push({
    type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null },
    ...(stopReason === 'refusal' ? { stop_details: { type: 'refusal', category: 'cyber' } } : {}),
    usage: { output_tokens: 7 },
  });
  events.push({ type: 'message_stop' });
  return events;
}
/** A scripted reply whose events `edit` rewrites (the events are fresh per call). */
function edited(id: string, blocks: Block[], edit: (events: Json[]) => void, stopReason: string | null = 'end_turn'): Reply {
  return () => {
    const events = messageEvents(id, blocks, stopReason);
    edit(events);
    return sse(events);
  };
}
/** Insert `more` events just before the message_delta. */
const beforeDelta = (more: Json[]) => (events: Json[]) => { events.splice(events.findIndex((e) => e.type === 'message_delta'), 0, ...more); };
const say = (id: string, t: string): Reply => messages(id, [{ type: 'text', text: t }]);
function httpError(status: number, type: string, headers: Record<string, string> = {}): Reply {
  return () => Response.json({ type: 'error', error: { type, message: `provider rejected: ${ECHO}` } }, { status, headers: { 'request-id': 'req_err', ...headers } });
}

// --- Fixture ---------------------------------------------------------------

function fakeReviewMemory() {
  const calls: Array<{ op: string; arg: string }> = [];
  const memory: ReviewMemory = {
    async readNote(note) { calls.push({ op: 'readNote', arg: note.id }); return ''; },
    async query(q): Promise<ReviewQueryResult> {
      calls.push({ op: 'query', arg: q });
      return { query: q, results: [{ id: 'notes/meetings', type: 'Memory', title: 'Meetings', description: 'Synthetic', score: 1 }], omitted: [] };
    },
    async show(id): Promise<ReviewShowResult> {
      calls.push({ op: 'show', arg: id });
      const content = `Synthetic note ${id}.`;
      return { id, exists: true, content, sha256: digest(content), truncated: false };
    },
    async write(id) { calls.push({ op: 'write', arg: id }); return { commit: 'c'.repeat(40), sha256: 'd'.repeat(64) }; },
    async close() {},
  };
  return { memory, calls };
}

interface Options {
  model?: string;
  formatter?: 'anthropic-xml';
  /** Observe the private provider error (credential monitor), as src/index.ts wires it. */
  credentials?: boolean;
  /** Diagnostic opt-in: nativeReview.signedThinkingWitness. */
  witness?: boolean;
  /** More nativeReview options (e.g. v1Window, v1HoldTimeoutMs). */
  nativeReview?: Record<string, unknown>;
  /** More readBeforeWrite options (e.g. maxRounds). */
  readBeforeWrite?: Record<string, unknown>;
}

async function harness(opts: Options = {}) {
  const model = opts.model ?? 'claude-sonnet-4-5';
  const dir = mkdtempSync(join(process.cwd(), 'tmp-native-review-anthropic-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const bundlePath = join(dir, 'bundle');
  for (const sub of ['dna', 'core', 'notes']) mkdirSync(join(bundlePath, sub), { recursive: true });
  writeFileSync(join(bundlePath, 'dna/10-fixture.md'), 'Synthetic native Review DNA.\n');
  writeFileSync(join(bundlePath, 'core/standing.md'),
    '---\ntype: Memory\ntitle: Standing context\ndescription: Synthetic core.\n---\nSynthetic core: a fictional test team.\n');
  const config = resolveBundleMemoryConfig({
    bundlePath,
    dnaSha256: readDnaManifest(bundlePath).sha256,
    autoReviewOnBlockedRollover: false,
    readBeforeWrite: { enabled: true, ...opts.readBeforeWrite },
    nativeReview: { enabled: true, startHeadroomTokens: 64_000, ...(opts.witness ? { signedThinkingWitness: true } : {}), ...opts.nativeReview },
  });
  const coordinator = new BundleMemoryCoordinator(config);
  const strategy = new BundleMemoryStrategy(coordinator, model);
  const review = fakeReviewMemory();
  const memoryModule = new BundleMemoryModule(coordinator, async () => review.memory);
  const recipe = validateRecipe({
    name: 'native-review-anthropic',
    agent: { name: AGENT, model, provider: 'anthropic', systemPrompt: '', clock: false, ...(opts.formatter ? { formatter: opts.formatter } : {}) },
  });

  // Local fake Messages endpoint.
  const captures: Array<{ path: string; headers: Record<string, string>; body: Json; bytes: string }> = [];
  const replies: Reply[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const bytes = await req.text();
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => { headers[k] = k === 'x-api-key' ? '<synthetic>' : v; });
      captures.push({ path: url.pathname, headers, body: JSON.parse(bytes) as Json, bytes });
      if (url.pathname !== '/v1/messages') return new Response('unexpected path', { status: 404 });
      const next = replies.shift();
      return next ? next(req) : Response.json({ type: 'error', error: { type: 'api_error', message: 'no scripted reply' } }, { status: 500 });
    },
  });
  cleanups.push(() => server.stop(true));

  const ledger: ProviderCallRecord[] = [];
  const logPath = join(dir, 'llm-calls.jsonl');
  const adapter = new LoggingAnthropicAdapter(
    {
      apiKey: 'synthetic-key',
      baseURL: server.url.toString().replace(/\/$/, ''),
      // Enabled, as the Host's default, so its lineage recording is exercised; the timer never fires here.
      cacheKeepalive: { enabled: true, checkIntervalMs: 3_600_000 },
    },
    logPath,
    undefined,
    (record) => ledger.push(record),
  );
  cleanups.push(() => adapter.cacheKeepalive?.stop());
  const credentialAlerts: Array<{ kind: string; message: string }> = [];
  const observedErrors: unknown[] = [];
  let monitor: CredentialMonitor | undefined;
  if (opts.credentials) {
    const m = new CredentialMonitor({
      source: { provider: 'synthetic', canRefresh: () => false },
      alert: (kind, message) => credentialAlerts.push({ kind, message }),
    });
    monitor = m;
    cleanups.push(() => m.dispose());
    adapter.onProviderError = (e: unknown) => { observedErrors.push(e); m.observeError(e); };
    adapter.onProviderSuccess = () => m.observeSuccess();
  }
  const formatter = recipeFormatter(recipe, 'anthropic', model);
  const membrane = new Membrane(adapter, {
    ...extensionRequestHooks({ modules: [], strategies: new Map(), requestGuards: [(raw) => coordinator.assertProviderPack(raw)] }),
    formatter,
    ...membraneCachingOverride(recipe, model),
    assistantParticipant: AGENT,
    registry: hostMembraneRegistry(),
  });
  // The Host's own registration decision (src/index.ts).
  const viewSupported = supportsPrivateAttemptView(adapter, formatter);
  if (viewSupported) registerPrivateAttemptView(membrane);

  const toolCalls: string[] = [];
  const memoryFixture: Module = {
    name: 'memory',
    async start() {},
    async stop() {},
    async onProcess() { return {}; },
    getTools: () => SAMPLE_MEMORY_TOOLS.map((name) => ({
      name,
      description: `Synthetic ${name} definition`,
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, query: { type: 'string' } } as Record<string, { type: string }> },
    })),
    async handleToolCall(call) { toolCalls.push(call.name); return { success: true, data: { result: 'synthetic note text' } }; },
  };
  const inbox: Module = {
    name: 'inbox',
    async start() {},
    async stop() {},
    async onProcess(event: ProcessEvent) {
      if (event.type !== 'external-message') return {};
      return {
        addMessages: [{ participant: 'User', content: [{ type: 'text', text: String((event as { content?: unknown }).content) }] }],
        requestInference: true,
      };
    },
    getTools: () => [],
    async handleToolCall() { return { success: false, error: 'inbox has no tools' }; },
  };
  const denyToolsAtDispatch = SAMPLE_MEMORY_TOOLS.filter((n) => !ordinaryMemoryTools.has(n)).map((n) => 'memory--' + n);
  const fw = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane,
    maintenanceIntervalMs: 0,
    modules: [memoryModule, inbox, memoryFixture, new HistoryModule()],
    agents: [withToolIsolation(
      { ...buildFrameworkAgentConfig(recipe, AGENT, model, strategy), contextBudgetTokens: 64_000 },
      { denyToolsAtDispatch },
    )],
  });
  cleanups.push(() => fw.stop());
  memoryModule.setFramework(fw);
  const notices: Array<{ kind: string; message: string; data?: Json }> = [];
  const allTraces: TraceEvent[] = [];
  fw.onTrace((ev) => { allTraces.push(ev); });
  const sink = fw.notifyOps.bind(fw);
  (fw as unknown as { notifyOps: typeof sink }).notifyOps = (kind, agentName, message, data) => {
    notices.push({ kind, message, ...(data ? { data } : {}) });
    sink(kind, agentName, message, data);
  };
  const cm = fw.getAgent(AGENT)!.getContextManager();
  fw.start();
  async function wake(content: string) {
    fw.pushEvent({ type: 'external-message', source: 'fixture', content } as ProcessEvent);
    await fw.runUntilIdle();
  }
  const log = () => { try { return readFileSync(logPath, 'utf8'); } catch { return ''; } };
  const logLines = () => log().trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Json);
  return {
    dir, fw, cm, strategy, review, adapter, captures, replies, ledger, notices, allTraces, toolCalls, viewSupported,
    credentialAlerts, observedErrors, monitor: () => monitor, wake, log, logLines,
  };
}
type H = Awaited<ReturnType<typeof harness>>;

/** The Codex fixture's synthetic snapshot: own reply, a stored literal [Continue], equal text from distinct ids. */
async function snapshot(opts: Options = {}, firstReply: Reply = say('r1', 'Noted: Thursdays.')) {
  const h = await harness(opts);
  h.replies.push(firstReply);
  await h.wake('We meet on Thursdays.');
  h.cm.addMessage('User', text('[Continue]'));
  h.cm.addMessage('User', text('alpha beta'));
  h.cm.addMessage('Other', text('alpha beta'));
  h.replies.push(say('r2', 'Got it.'));
  await h.wake('Also: the archive moves to Friday.');
  return h;
}
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const lookup = JSON.stringify({ action: 'lookup', summary: PRIVATE_REPLY_MARK, candidates: ['thursdays'], queries: [{ text: 'meetings' }], shows: ['notes/meetings'] });
const noChange = JSON.stringify({ action: 'no_change', summary: 'covered already', candidates: ['thursdays'] });
const directNoChange = JSON.stringify({ action: 'no_change', summary: 'nothing durable', candidates: [] });
const without = (body: Json, ...keys: string[]) => Object.fromEntries(Object.entries(body).filter(([k]) => !keys.includes(k)));
const isReview = (c: { bytes: string }) => c.bytes.includes(SUFFIX_MARK);
const nativeNotices = (h: H) => h.notices.filter((n) => n.kind.startsWith('bundle-native'));
/** The wire messages without cache markers (their placement follows the request's end). */
const unmarked = (m: unknown) => JSON.parse(JSON.stringify(m, (k, v) => (k === 'cache_control' ? undefined : v))) as Json[];

describe('Anthropic private-attempt view: which Host paths are supported', () => {
  test('the ordinary Messages route (native formatter) is supported; the XML formatter is not', () => {
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'synthetic-key', cacheKeepalive: { enabled: false } }, '/dev/null');
    const native = validateRecipe({ name: 'n', agent: { name: AGENT, model: 'claude-sonnet-4-5', provider: 'anthropic', systemPrompt: '' } });
    const xml = validateRecipe({ name: 'x', agent: { name: AGENT, model: 'claude-sonnet-4-5', provider: 'anthropic', systemPrompt: '', formatter: 'anthropic-xml' } });
    expect(supportsPrivateAttemptView(adapter, recipeFormatter(native, 'anthropic', 'claude-sonnet-4-5'))).toBe(true);
    expect(supportsPrivateAttemptView(adapter, recipeFormatter(xml, 'anthropic', 'claude-sonnet-4-5'))).toBe(false);
    expect(supportsPrivateAttemptView({}, recipeFormatter(native, 'anthropic', 'claude-sonnet-4-5'))).toBe(false);
  });

  test('the adapter refuses, before sending, a private complete() and a private stream that is not native Messages', async () => {
    let sent = 0;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { sent++; return say('x', 'ok')(); } });
    cleanups.push(() => server.stop(true));
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'synthetic-key', baseURL: server.url.toString().replace(/\/$/, ''), cacheKeepalive: { enabled: false } }, '/dev/null');
    const request = { model: 'claude-sonnet-4-5', maxTokens: 16, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as unknown as ProviderRequest;
    const xmlContext = { requestContext: { formatterName: 'anthropic-xml', toolMode: 'xml' as const, toolsDeclared: false, requiresAssistantPrefill: true } };
    const run = (fn: () => Promise<unknown>) => runPrivateProviderAttempt('unit', async (attempt) => {
      const outcome = await fn().then(() => 'sent', (e: unknown) => e);
      return { outcome, attempt: { ...attempt } };
    });
    const complete = await run(() => adapter.complete(request));
    const xmlStream = await run(() => adapter.stream(request, { onChunk() {} }, xmlContext));
    const noContext = await run(() => adapter.stream(request, { onChunk() {} }));
    for (const r of [complete, xmlStream, noContext]) {
      expect(r.outcome).toBeInstanceOf(PrivateAttemptUnsupportedError);
      expect(r.attempt).toMatchObject({ honored: 0, refused: 1 });
    }
    expect(sent).toBe(0);
  });

  test('a private attempt never becomes a cache-keepalive lineage; an ordinary request still does', () => {
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'synthetic-key', cacheKeepalive: { enabled: true, checkIntervalMs: 3_600_000 } }, '/dev/null');
    cleanups.push(() => adapter.cacheKeepalive?.stop());
    const wire = (marker: string) => ({
      model: 'claude-sonnet-4-5', max_tokens: 16, system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: marker }] }],
    });
    void runPrivateProviderAttempt('unit', async () => { adapter.cacheKeepalive!.record(wire(SUFFIX_MARK), undefined, 'stream'); });
    expect(adapter.cacheKeepalive!.getStatus()).toEqual([]);
    adapter.cacheKeepalive!.record(wire('ordinary'), undefined, 'stream');
    const [ordinary] = adapter.cacheKeepalive!.getStatus();
    expect(ordinary).toBeDefined();
    // The same lineage key: a private record would have replaced the ordinary snapshot.
    void runPrivateProviderAttempt('unit', async () => { adapter.cacheKeepalive!.record(wire(SUFFIX_MARK), undefined, 'stream'); });
    const lineages = (adapter.cacheKeepalive as unknown as { lineages: Map<string, { wire: unknown }> }).lineages;
    expect([...lineages.keys()]).toEqual([ordinary!.key]);
    expect(JSON.stringify(lineages.get(ordinary!.key)!.wire)).not.toContain(SUFFIX_MARK);
  });
});

describe.if(HAS_SHARED_ROUND)('native Review on the shared main round (stock Anthropic Messages adapter, local SSE fixture)', () => {
  test('ordinary control vs private lookup -> show -> no_change: same settings/system/tools/headers/prefix; private sinks head-only; proven no_change credited, no write', async () => {
    // Control fork: one more ordinary wake on an identical snapshot.
    const control = await snapshot();
    expect(control.viewSupported).toBe(true);
    control.replies.push(say('c1', 'Sure.'));
    await control.wake('Ordinary control turn.');
    const ordinary = control.captures.at(-1)!;
    expect(control.captures).toHaveLength(3);

    const pass = await snapshot();
    const rowsBefore = structuredClone(pass.cm.getAllMessages());
    const ledgerBefore = pass.ledger.length;
    const tracesBefore = pass.allTraces.length;
    const keepalive = (pass.adapter.cacheKeepalive as unknown as { lineages: Map<string, { wire: unknown }> }).lineages;
    const lineagesBefore = [...keepalive.entries()].map(([k, l]) => [k, l.wire]);
    pass.replies.push(say('rv1', lookup), say('rv2', noChange));
    await pass.fw.maintenanceTick();
    expect(pass.captures).toHaveLength(4);
    const [rv1, rv2] = pass.captures.slice(-2);
    expect(isReview(rv1!) && isReview(rv2!)).toBe(true);

    // Same Messages endpoint, headers (beta set, version, key) and body fields but messages.
    expect(rv1!.path).toBe(ordinary.path);
    const stable = (hd: Record<string, string>) => without(hd, 'host', 'content-length', 'x-stainless-retry-count', 'x-stainless-timeout');
    expect(stable(rv1!.headers)).toEqual(stable(ordinary.headers));
    expect(Object.keys(rv1!.body)).toEqual(Object.keys(ordinary.body));
    expect(without(rv1!.body, 'messages')).toEqual(without(ordinary.body, 'messages'));
    expect(without(rv2!.body, 'messages')).toEqual(without(rv1!.body, 'messages'));
    expect(rv1!.body.stream).toBe(true);

    // Ordinary prefix through the agent's own last reply, then one user turn
    // (AF's request-only [Continue] cue and the one opening suffix; the
    // control has its new user message there).
    const mO = unmarked(ordinary.body.messages);
    const m1 = unmarked(rv1!.body.messages);
    const m2 = unmarked(rv2!.body.messages);
    expect(m1.length).toBe(mO.length);
    expect(m1.slice(0, -1)).toEqual(mO.slice(0, -1));
    expect(JSON.stringify(m1.at(-1))).toContain(SUFFIX_MARK);
    expect(JSON.stringify(m1.slice(0, -1))).not.toContain(SUFFIX_MARK);
    // Round 2: round 1 unchanged, then only the private dialogue.
    expect(m2.slice(0, m1.length)).toEqual(m1);
    expect(m2.slice(m1.length).map((m) => m.role)).toEqual(['assistant', 'user']);
    expect(JSON.stringify(m2.at(-2))).toContain(PRIVATE_REPLY_MARK);
    expect(JSON.stringify(m2.at(-1))).toContain('notes/meetings');
    expect(JSON.stringify(m1).split('alpha beta').length - 1).toBe(2);

    // Effects: reads only through the private client; proven no_change
    // credited through the span's end; nothing stored, written, dispatched.
    expect(pass.review.calls.map((c) => c.op)).toEqual(['query', 'show']);
    expect(pass.strategy.getReviewedThroughSequence()).toBe(rowsBefore.at(-1)!.sequence);
    expect(pass.strategy.getState().pendingGeneration).toBeNull();
    expect(pass.cm.getAllMessages()).toEqual(rowsBefore);
    expect(pass.toolCalls).toEqual([]);
    expect(nativeNotices(pass)).toEqual([]);

    // Sinks: no trace; head-only provider log rows; no ledger record; the
    // keepalive lineage still holds the ordinary request.
    const passTraces = pass.allTraces.slice(tracesBefore);
    expect(passTraces.map((t) => t.type)).toEqual([]);
    const log = pass.log();
    for (const secret of [PRIVATE_REPLY_MARK, SUFFIX_MARK, 'covered already', 'Synthetic note notes/meetings', 'msg_rv1', 'msg_rv2']) {
      expect(log).not.toContain(secret);
      expect(JSON.stringify(passTraces)).not.toContain(secret);
    }
    const lines = pass.logLines();
    expect(lines.map((l) => l.private === true)).toEqual([false, false, true, true]);
    for (const l of lines.slice(2)) expect(Object.keys(l).sort()).toEqual(['durationMs', 'kind', 'private', 'timestamp', 'type']);
    expect(pass.ledger.length).toBe(ledgerBefore);
    expect([...keepalive.entries()].map(([k, l]) => [k, l.wire])).toEqual(lineagesBefore);

    // The next ordinary wake works and carries nothing private.
    pass.replies.push(say('o3', 'Sure.'));
    await pass.wake('Ordinary control turn.');
    const after = pass.captures.at(-1)!;
    expect(after.bytes).not.toContain(SUFFIX_MARK);
    expect(after.bytes).not.toContain(PRIVATE_REPLY_MARK);
    expect(unmarked(after.body.messages)).toEqual(mO);
    expect(without(after.body, 'messages')).toEqual(without(ordinary.body, 'messages'));
    expect(pass.ledger.length).toBe(ledgerBefore + 1);
  }, 60_000);

  test('refusal: a refused private round (even one whose text reads as no_change) credits nothing and stores nothing', async () => {
    const h = await snapshot();
    const rows = structuredClone(h.cm.getAllMessages());
    for (let i = 0; i < 4; i++) h.replies.push(messages(`rf${i}`, [{ type: 'text', text: directNoChange }], 'refusal'));
    await h.fw.maintenanceTick();
    const sent = h.captures.filter(isReview).length;
    expect(sent).toBeGreaterThanOrEqual(1);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(h.cm.getAllMessages()).toEqual(rows);
    expect(h.review.calls).toEqual([]);
    expect(h.log()).not.toContain(SUFFIX_MARK);
    expect(h.logLines().slice(2).every((l) => l.private === true)).toBe(true);
    // A refusal on this path reaches no off-path refusal alert or ledger row.
    expect(h.ledger.length).toBe(2);
    expect(h.allTraces.some((t) => JSON.stringify(t).includes('refusal-offpath'))).toBe(false);
    h.replies.splice(0);
    h.replies.push(say('o3', 'Sure.'));
    await h.wake('Next ordinary turn.');
    expect(isReview(h.captures.at(-1)!)).toBe(false);
  }, 60_000);

  test('failure: an auth rejection quoting private text reaches the credential monitor with fixed text; nothing credited or logged', async () => {
    const h = await snapshot({ credentials: true });
    const rows = structuredClone(h.cm.getAllMessages());
    h.replies.push(httpError(401, 'authentication_error'));
    const printed: string[] = [];
    const saved = { error: console.error, warn: console.warn, log: console.log };
    const capture = (...args: unknown[]) => { printed.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' ')); };
    console.error = capture; console.warn = capture; console.log = capture;
    try {
      await h.fw.maintenanceTick();
    } finally {
      Object.assign(console, saved);
    }
    expect(h.captures.filter(isReview)).toHaveLength(1);
    expect(h.monitor()!.snapshot().kind).toBe('auth-rejected');
    expect(h.credentialAlerts.map((a) => a.kind)).toEqual(['auth-rejected']);
    expect(h.observedErrors).toHaveLength(1);
    expect(h.observedErrors[0]).toMatchObject({ name: 'MembraneError', type: 'auth', httpStatus: 401 });
    const sinks = JSON.stringify({
      notices: h.notices, traces: h.allTraces, alerts: h.credentialAlerts, credential: h.monitor()!.snapshot(), printed, log: h.log(),
      observed: h.observedErrors.map((e) => ({ ...(e as Json), message: (e as Error).message, stack: (e as Error).stack })),
    });
    expect(sinks).not.toContain(ECHO);
    expect(sinks).not.toContain(SUFFIX_MARK);
    expect(h.logLines().at(-1)).toEqual(expect.objectContaining({ type: 'error', private: true }));
    expect(Object.keys(h.logLines().at(-1)!).sort()).toEqual(['durationMs', 'kind', 'private', 'timestamp', 'type']);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(h.cm.getAllMessages()).toEqual(rows);
  }, 60_000);

  test('withheld: a stored reply carrying signed thinking is never credited (the span ends before it); the pass never replays its own reasoning', async () => {
    // A thinking model's ordinary reply: signed thinking plus text, stored as the agent's row.
    const h = await snapshot({ model: 'claude-opus-5-5' }, messages('r1', [
      { type: 'thinking', thinking: 'synthetic-visible-reasoning', signature: 'c3ludGhldGljLXNpZw==' },
      { type: 'text', text: 'Noted: Thursdays.' },
    ]));
    const rows = h.cm.getAllMessages();
    const own = rows.find((r) => r.participant === AGENT && r.content.some((b) => b.type === 'thinking'));
    expect(own).toBeDefined();
    // The resident's Review answer also carries thinking; only its text is read.
    h.replies.push(messages('rv1', [
      { type: 'thinking', thinking: 'synthetic-review-reasoning', signature: 'c2lnLXJldmlldw==' },
      { type: 'text', text: lookup },
    ]), say('rv2', noChange));
    await h.fw.maintenanceTick();
    const [rv1, rv2] = h.captures.filter(isReview);
    expect(rv1 && rv2).toBeDefined();
    // The ordinary thinking settings and stored signed thinking are sent as an
    // ordinary round sends them, but for the display: on a model whose ordinary
    // rounds ask for progress notes ('updates'), a private round keeps the
    // adaptive display 'omitted' (signed carriers, no reasoning text). Binding,
    // type and every other setting are the ordinary round's. The Review reply's
    // own thinking is not sent back.
    const ordinaryThinking = h.captures[1]!.body.thinking as Json;
    expect(ordinaryThinking).toEqual({ type: 'adaptive', display: 'updates', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
    for (const rv of [rv1!, rv2!]) {
      expect(rv.body.thinking).toEqual({ ...ordinaryThinking, display: 'omitted' });
      expect(without(rv.body, 'messages', 'thinking')).toEqual(without(h.captures[1]!.body, 'messages', 'thinking'));
      // The stored signed thinking goes verbatim, text and signature.
      expect(rv.bytes).toContain('synthetic-visible-reasoning');
      expect(rv.bytes).toContain('c3ludGhldGljLXNpZw==');
    }
    expect(rv2!.bytes).not.toContain('synthetic-review-reasoning');
    expect(rv2!.bytes).not.toContain('c2lnLXJldmlldw==');
    // Review's projection admits no stored `thinking` block, so the eligible
    // span ends before the agent's thinking row: the proven no_change credits
    // only the row before it, and a later pass cannot pass that row.
    const before = rows.filter((r) => r.sequence < own!.sequence).at(-1)!;
    expect(h.strategy.getReviewedThroughSequence()).toBe(before.sequence);
    expect(nativeNotices(h)).toEqual([]);
    expect(h.log()).not.toContain('synthetic-review-reasoning');
    // The wire witness is a diagnostic opt-in: by default no witness is made at all.
    expect(h.strategy.getLastNativeSignedThinkingWitness()).toBeNull();
    const sentBefore = h.captures.length;
    h.replies.push(say('rv3', directNoChange));
    await h.fw.maintenanceTick();
    expect(h.strategy.getReviewedThroughSequence()).toBe(before.sequence);
    expect(h.captures.length).toBe(sentBefore);
  }, 60_000);

  // The normal Haiku shape (recipes/pilots/bundle-memory/haiku-native-zulip-recipe.sample.json:
  // claude-haiku-5-5, native formatter, no reasoning setting). With no thinking
  // config the Host still sends adaptive 'omitted' thinking to carry the binding
  // control, and Haiku asks for no progress notes, so here an ordinary round and
  // a private round send the very same settings, thinking included.
  const HAIKU = 'claude-haiku-5-5';
  const HAIKU_THINKING = { type: 'adaptive', display: 'omitted', block_binding: { prefix_mismatch_behavior: 'drop_block' } };
  const stableHeaders = (hd: Record<string, string>) => without(hd, 'host', 'content-length', 'x-stainless-retry-count', 'x-stainless-timeout');

  test('normal Haiku shape: ordinary turns, then private lookup -> show -> no_change on identical settings (thinking included); credited through the span, nothing written or stored', async () => {
    const control = await snapshot({ model: HAIKU });
    control.replies.push(say('c1', 'Sure.'));
    await control.wake('Ordinary control turn.');
    const ordinary = control.captures.at(-1)!;
    expect(ordinary.body.model).toBe(HAIKU);
    expect(ordinary.body.thinking).toEqual(HAIKU_THINKING);

    const h = await snapshot({ model: HAIKU });
    expect(h.viewSupported).toBe(true);
    const rows = structuredClone(h.cm.getAllMessages());
    // Positive control for the next test: no stored row carries thinking here.
    expect(rows.some((r) => r.content.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking'))).toBe(false);
    const ledgerBefore = h.ledger.length;
    h.replies.push(say('rv1', lookup), say('rv2', noChange));
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    const reviews = h.captures.filter(isReview);
    expect(reviews).toHaveLength(2);
    expect(h.captures).toHaveLength(4);
    for (const rv of reviews) {
      expect(rv.path).toBe(ordinary.path);
      expect(stableHeaders(rv.headers)).toEqual(stableHeaders(ordinary.headers));
      expect(Object.keys(rv.body)).toEqual(Object.keys(ordinary.body));
      expect(without(rv.body, 'messages')).toEqual(without(ordinary.body, 'messages'));
      expect(rv.body.thinking).toEqual(HAIKU_THINKING);
    }
    // The ordinary prefix, then the one private turn; round 2 adds only the private dialogue.
    const mO = unmarked(ordinary.body.messages);
    const m1 = unmarked(reviews[0]!.body.messages);
    const m2 = unmarked(reviews[1]!.body.messages);
    expect(m1.slice(0, -1)).toEqual(mO.slice(0, -1));
    expect(JSON.stringify(m1.at(-1))).toContain(SUFFIX_MARK);
    expect(m2.slice(0, m1.length)).toEqual(m1);
    expect(m2.slice(m1.length).map((m) => m.role)).toEqual(['assistant', 'user']);

    // Credit is the proven no_change over the whole span: read privately, nothing written, stored or dispatched.
    expect(h.review.calls.map((c) => c.op)).toEqual(['query', 'show']);
    expect(h.strategy.getReviewedThroughSequence()).toBe(rows.at(-1)!.sequence);
    expect(h.strategy.getState().pendingGeneration).toBeNull();
    expect(h.cm.getAllMessages()).toEqual(rows);
    expect(h.toolCalls).toEqual([]);
    expect(nativeNotices(h)).toEqual([]);
    expect(h.strategy.getLastNativeSignedThinkingWitness()).toBeNull();
    expect(printed).toBe('');
    expect(h.ledger.length).toBe(ledgerBefore);
    const lines = h.logLines();
    expect(lines.map((l) => l.private === true)).toEqual([false, false, true, true]);
    for (const l of lines.slice(2)) {
      expect(l).toEqual({ type: 'call', kind: 'stream', private: true, timestamp: expect.any(String), durationMs: expect.any(Number) });
    }
    for (const secret of [PRIVATE_REPLY_MARK, SUFFIX_MARK, 'covered already', 'msg_rv1', 'msg_rv2']) expect(h.log()).not.toContain(secret);

    // The next ordinary turn is the control's, with nothing private.
    h.replies.push(say('o3', 'Sure.'));
    await h.wake('Ordinary control turn.');
    const after = h.captures.at(-1)!;
    expect(isReview(after)).toBe(false);
    expect(after.bytes).not.toContain(PRIVATE_REPLY_MARK);
    expect(unmarked(after.body.messages)).toEqual(mO);
    expect(without(after.body, 'messages')).toEqual(without(ordinary.body, 'messages'));
    // A later tick has nothing left to review but the new exchange; no replay of the credited span.
    expect(h.strategy.getReviewedThroughSequence()).toBe(rows.at(-1)!.sequence);
  }, 60_000);

  test('normal Haiku shape, negative: the same path over a stored signed carrier sends it verbatim and credits nothing at or past its row; a matching end_turn no_change is not memory of it', async () => {
    const SIG = 'c3ludGhldGljLWhhaWt1LWNhcnJpZXI=';
    // What Haiku returns under display 'omitted': an empty-text signed carrier, then the reply.
    const h = await snapshot({ model: HAIKU }, messages('r1', [
      { type: 'thinking', thinking: '', signature: SIG },
      { type: 'text', text: 'Noted: Thursdays.' },
    ]));
    const rows = structuredClone(h.cm.getAllMessages());
    const own = rows.find((r) => r.participant === AGENT && r.content.some((b) => b.type === 'thinking'))!;
    // Stored as received: not stripped, not filled in.
    expect(own.content.find((b) => b.type === 'thinking')).toMatchObject({ thinking: '', signature: SIG });
    const before = rows.filter((r) => r.sequence < own.sequence).at(-1)!;
    const ordinary = h.captures[1]!;
    expect(ordinary.body.thinking).toEqual(HAIKU_THINKING);
    expect(ordinary.bytes).toContain(SIG);

    // The Review answer is whole, end_turn and a valid direct no_change, with its own carrier.
    h.replies.push(messages('rv1', [
      { type: 'thinking', thinking: '', signature: 'c2lnLWhhaWt1LXJldmlldw==' },
      { type: 'text', text: directNoChange },
    ]));
    await h.fw.maintenanceTick();
    const reviews = h.captures.filter(isReview);
    expect(reviews).toHaveLength(1);
    const rv = reviews[0]!;
    expect(without(rv.body, 'messages')).toEqual(without(ordinary.body, 'messages'));
    expect(stableHeaders(rv.headers)).toEqual(stableHeaders(ordinary.headers));
    // The carrier is on the wire exactly as stored, in the ordinary prefix.
    const sent = unmarked(rv.body.messages);
    const carriers = sent.flatMap((m) => (Array.isArray(m.content) ? m.content as Json[] : [])).filter((b) => b.type === 'thinking');
    expect(carriers).toEqual([{ type: 'thinking', thinking: '', signature: SIG }]);
    // That ordinary request (the second wake's) is a whole prefix of the private one.
    const mO = unmarked(ordinary.body.messages);
    expect(sent.length).toBeGreaterThan(mO.length);
    expect(sent.slice(0, mO.length)).toEqual(mO);
    expect(JSON.stringify(sent.at(-1))).toContain(SUFFIX_MARK);

    // Fail closed: the span ends before the carrier's row, whatever the terminal said.
    expect(h.strategy.getReviewedThroughSequence()).toBe(before.sequence);
    expect(before.sequence).toBeLessThan(own.sequence);
    expect(h.strategy.getReviewedThroughSequence()).toBeLessThan(rows.at(-1)!.sequence);
    expect(h.strategy.getState().pendingGeneration).toBeNull();
    expect(h.review.calls).toEqual([]);
    expect(h.cm.getAllMessages()).toEqual(rows);
    expect(nativeNotices(h)).toEqual([]);
    expect(h.strategy.getLastNativeSignedThinkingWitness()).toBeNull();
    expect(h.logLines().at(-1)).toEqual({ type: 'call', kind: 'stream', private: true, timestamp: expect.any(String), durationMs: expect.any(Number) });
    expect(h.log().split('\n').filter((l) => l.includes('"private":true')).join('')).not.toContain(SIG);

    // No later pass gets past the row, and none is sent for it.
    const sentBefore = h.captures.length;
    h.replies.push(say('rv2', directNoChange));
    await h.fw.maintenanceTick();
    expect(h.strategy.getReviewedThroughSequence()).toBe(before.sequence);
    expect(h.captures.length).toBe(sentBefore);
  }, 60_000);

  // Empty-display signed carrier: a synthetic placeholder signature, never decoded.
  const CARRIER_SIG = 'c3ludGhldGljLWNhcnJpZXItcGxhY2Vob2xkZXI=';
  async function carrierPass(model: string, review: (h: H) => Reply[]) {
    const h = await snapshot({ model, witness: true }, messages('r1', [
      { type: 'thinking', thinking: '', signature: CARRIER_SIG },
      { type: 'text', text: 'Noted: Thursdays.' },
    ]));
    const rows = h.cm.getAllMessages();
    const own = rows.find((r) => r.participant === AGENT && r.content.some((b) => b.type === 'thinking'))!;
    expect(own.content.find((b) => b.type === 'thinking')).toMatchObject({ thinking: '', signature: CARRIER_SIG });
    const before = rows.filter((r) => r.sequence < own.sequence).at(-1)!;
    h.replies.push(...review(h));
    // The ordinary rounds' own log rows are ordinary logging, unchanged; only what the pass adds is checked.
    const ordinaryLog = h.log().length;
    await h.fw.maintenanceTick();
    const privateLog = () => h.log().slice(ordinaryLog);
    return { h, own, before, privateLog };
  }
  /** Where the stored carrier sits in the request the fake endpoint just received. */
  const carrierPath = (h: H) => {
    const sent = h.captures.at(-1)!.body.messages as Array<{ content: Array<{ type?: string; signature?: string }> | string }>;
    for (let m = 0; m < sent.length; m++) {
      const content = sent[m]!.content;
      if (!Array.isArray(content)) continue;
      const b = content.findIndex((x) => x.type === 'thinking' && x.signature === CARRIER_SIG);
      if (b >= 0) return `messages.${m}.content.${b}`;
    }
    throw new Error('carrier not on the wire');
  };

  test('witness (default-held): an exact empty-display signed carrier in every round\'s serialized request is witnessed; the frontier and credit are unchanged; nothing of it is logged', async () => {
    const { h, own, before, privateLog } = await carrierPass('claude-opus-5-5', () => [say('rv1', lookup), say('rv2', noChange)]);
    const reviews = h.captures.filter(isReview);
    expect(reviews).toHaveLength(2);
    for (const rv of reviews) {
      // The serialized body handed to transport carried the control and the carrier verbatim.
      expect((rv.body.thinking as Json).block_binding).toEqual({ prefix_mismatch_behavior: 'drop_block' });
      expect(rv.bytes).toContain(CARRIER_SIG);
    }
    expect(h.strategy.getLastNativeSignedThinkingWitness()).toEqual({ credit: 'held', rounds: 2, occurrences: 1, witnessed: 1 });
    // Default-held: the span still ends before the carrier's row, as on FIX7.
    expect(h.strategy.getReviewedThroughSequence()).toBe(before.sequence);
    expect(before.sequence).toBeLessThan(own.sequence);
    // Local evidence only: no notice, and neither the log nor the evidence holds the carrier.
    expect(nativeNotices(h)).toEqual([]);
    expect(privateLog()).not.toContain(CARRIER_SIG);
    expect(privateLog().trim().split('\n').map((l) => Object.keys(JSON.parse(l) as Json).sort()))
      .toEqual([0, 1].map(() => ['durationMs', 'kind', 'private', 'timestamp', 'type']));
    expect(JSON.stringify(h.strategy.getLastNativeSignedThinkingWitness())).not.toContain(CARRIER_SIG);
  }, 60_000);

  test('witness held: a model whose request carries no binding control (Mythos family)', async () => {
    const { h, before } = await carrierPass('claude-mythos-5-1', () => [say('rv1', directNoChange)]);
    const [rv1] = h.captures.filter(isReview);
    expect(rv1).toBeDefined();
    expect((rv1!.body.thinking as Json | undefined)?.block_binding).toBeUndefined();
    expect(h.strategy.getLastNativeSignedThinkingWitness()).toMatchObject({ credit: 'held', witnessed: 0, firstHeld: { code: 'binding-control-absent' } });
    expect(h.strategy.getReviewedThroughSequence()).toBe(before.sequence);
  }, 60_000);

  test('witness held: a round that reported the carrier dropped, though a later round carried it cleanly', async () => {
    const dropped = (h: H): Reply => () => {
      const events = messageEvents('rv1', [{ type: 'text', text: lookup }]);
      (events[0]!.message as Json).input_transformations = [{ type: 'thinking_dropped', path: carrierPath(h), reason: 'prefix_mismatch' }];
      return sse(events);
    };
    const { h, before, privateLog } = await carrierPass('claude-opus-5-5', (h) => [dropped(h), say('rv2', noChange)]);
    expect(h.strategy.getReviewedThroughSequence()).toBeLessThanOrEqual(before.sequence);
    const w = h.strategy.getLastNativeSignedThinkingWitness();
    expect(w).toMatchObject({ credit: 'held', witnessed: 0 });
    expect(w!.firstHeld!.code).toBe('altered');
    expect(privateLog()).not.toContain(CARRIER_SIG);
  }, 60_000);

  test('the XML formatter route is not registered: the pass declines before anything is sent', async () => {
    const h = await harness({ formatter: 'anthropic-xml' });
    expect(h.viewSupported).toBe(false);
    h.replies.push(say('r1', 'Noted.'));
    await h.wake('We meet on Thursdays.');
    await h.fw.maintenanceTick();
    expect(h.strategy.getLastNativeAssessment()).toMatchObject({ due: false, reason: 'private-view-unsupported' });
    expect(h.captures).toHaveLength(1);
    expect(h.captures.some(isReview)).toBe(false);
  }, 30_000);
});

/** Everything printed through the console while `fn` runs (methods replaced before `fn`, restored after). */
async function printedDuring(fn: () => Promise<void>): Promise<string> {
  const printed: string[] = [];
  const methods = ['debug', 'log', 'info', 'warn', 'error', 'trace', 'dir'] as const;
  const saved = Object.fromEntries(methods.map((m) => [m, console[m]]));
  const capture = (...args: unknown[]) => {
    printed.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  for (const m of methods) (console as unknown as Record<string, unknown>)[m] = capture;
  try {
    await fn();
  } finally {
    Object.assign(console, saved);
  }
  return printed.join('\n');
}
const SERVER_BLOCK_ID = 'srvtoolu_synthetic_private_id_7c1e';
const serverToolBlock = (partialJson: string, id = SERVER_BLOCK_ID, index = 1) => beforeDelta([
  { type: 'content_block_start', index, content_block: { type: 'server_tool_use', id, name: 'web_search', input: {} } },
  { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: partialJson } },
  { type: 'content_block_stop', index },
]);
const startTransformations = (listed: unknown) => (events: Json[]) => {
  (events[0]!.message as Json).input_transformations = listed;
};
/** A raw SSE body from events plus `tail` text appended after them. */
function rawSse(events: Json[], tail = ''): Response {
  const body = events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('') + tail;
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'request-id': 'req_synthetic' } });
}
const CONSOLE_METHODS = ['debug', 'log', 'info', 'warn', 'error', 'trace', 'dir'] as const;
const consoleIdentity = () => CONSOLE_METHODS.map((m) => console[m]);

describe.if(HAS_SHARED_ROUND)('native Review on Anthropic: only a reply read whole to a genuine message_stop counts; private diagnostics never emitted (real adapter, local SSE)', () => {
  /** One maintenance pass whose (first) private reply is `reply`; what it credited, read and printed. */
  async function pass(reply: Reply, opts: Options = {}) {
    const h = await snapshot(opts);
    const rows = structuredClone(h.cm.getAllMessages());
    const sentBefore = h.captures.length;
    h.replies.push(reply);
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    return { h, rows, printed, reviewSends: h.captures.slice(sentBefore).filter(isReview).length };
  }
  /**
   * Nothing credited, stored or read, after exactly one private send. The
   * private row is head-only: an error when the reader failed the call, a
   * call when the stream was whole but its answer is not one (a known stop
   * other than end_turn).
   */
  function nothingUsed(r: Awaited<ReturnType<typeof pass>>, row: 'call' | 'error' = 'error', fieldSite?: string) {
    expect(r.reviewSends).toBe(1);
    expect(r.h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(r.h.cm.getAllMessages()).toEqual(r.rows);
    expect(r.h.review.calls).toEqual([]);
    // Head fields only. A read the gate failed at a known source site adds
    // that site's fixed code (never event data); no other row carries one.
    const last = r.h.logLines().at(-1)!;
    expect(last).toEqual({
      type: row, kind: 'stream', private: true, timestamp: expect.any(String), durationMs: expect.any(Number),
      ...(fieldSite ? { gateViolation: 'unaccounted-field', gateFailureSite: fieldSite } : {}),
    });
    expect(r.h.log()).not.toContain(SUFFIX_MARK);
  }

  for (const stop of ['pause_turn', 'max_tokens', 'stop_sequence', 'synthetic_unmapped_stop_4b2d', 'completed', null]) {
    test(`terminal finality: a parseable no_change under stop_reason ${String(stop)} is not an answer; nothing credited or stored`, async () => {
      const r = await pass(messages('edge', [{ type: 'text', text: directNoChange }], stop));
      // A stop membrane maps is read whole and refused by the consumer; any other fails the read.
      nothingUsed(r, stop === 'pause_turn' || stop === 'max_tokens' || stop === 'stop_sequence' ? 'call' : 'error');
      // An unmapped token, or the Responses status `completed` on Messages,
      // fails the read before membrane maps (and warns about) it.
      if (stop !== null) expect(r.printed).not.toContain(stop);
      expect(r.printed).not.toContain('[membrane');
    }, 60_000);
  }

  for (const [label, edit] of [
    ['EOF after message_delta, no message_stop', (ev: Json[]) => { ev.pop(); }],
    ['a late SSE error in place of message_stop', null],
    ['a late SSE error after message_stop', null],
    ['an event after message_stop', (ev: Json[]) => { ev.push({ type: 'message_stop' }); }],
    ['a second message_delta', (ev: Json[]) => { ev.splice(-1, 0, { ...ev.at(-2)! }); }],
    ['an EOF in the middle of an event', null],
  ] as const) {
    test(`completion: ${label} is not an answer`, async () => {
      const LATE = 'synthetic-late-error-text-5d1b';
      const reply: Reply = () => {
        const events = messageEvents('late', [{ type: 'text', text: directNoChange }]);
        if (label === 'a late SSE error in place of message_stop') {
          events.pop();
          return rawSse(events, `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: LATE } })}\n\n`);
        }
        if (label === 'a late SSE error after message_stop') {
          return rawSse(events, `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: LATE } })}\n\n`);
        }
        if (label === 'an EOF in the middle of an event') return rawSse(events.slice(0, -1), 'event: message_stop\ndata: {"type":"message_st');
        edit!(events);
        return rawSse(events);
      };
      const r = await pass(reply);
      nothingUsed(r);
      expect(r.printed).not.toContain(LATE);
    }, 60_000);
  }

  test('completion: a lookup whose stream has no message_stop buys no read or follow-up round', async () => {
    const r = await pass(edited('lk', [{ type: 'text', text: lookup }], (ev) => { ev.pop(); }));
    nothingUsed(r);
  }, 60_000);

  test('terminal finality: a lookup under pause_turn buys no follow-up read or round', async () => {
    const r = await pass(messages('edge', [{ type: 'text', text: lookup }], 'pause_turn'));
    nothingUsed(r, 'call');
  }, 60_000);

  test('success control: the same no_change read whole under end_turn is credited; the private path printed nothing and left the console as it was', async () => {
    const before = consoleIdentity();
    const h = await snapshot();
    const rows = structuredClone(h.cm.getAllMessages());
    h.replies.push(say('ok', directNoChange));
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    expect(h.strategy.getReviewedThroughSequence()).toBe(rows.at(-1)!.sequence);
    expect(printed).toBe('');
    // No process-wide console instrumentation is installed.
    expect(consoleIdentity()).toEqual(before);
  }, 60_000);

  for (const [label, listed] of [
    ['an unknown kind, placed', [{ type: 'synthetic_unknown_transform', path: 'messages.0.content.0', reason: 'fixture' }]],
    ['an entry without a kind', [{ path: 'messages.0.content.0' }]],
    ['a report that is not a list', { type: 'thinking_dropped' }],
    ['a known kind, placed (control)', [{ type: 'thinking_dropped', path: 'messages.0.content.0', reason: 'fixture' }]],
  ] as const) {
    test(`input transformations: ${label} buys no credit`, async () => {
      const { h } = await pass(edited('tf', [{ type: 'text', text: directNoChange }], startTransformations(listed)));
      expect(h.strategy.getReviewedThroughSequence()).toBe(0);
      expect(h.review.calls).toEqual([]);
    }, 60_000);
  }

  test('input transformations: a known kind at a message occurrence the round cannot place buys no lookup, decision or credit', async () => {
    const r = await pass(edited('tfu', [{ type: 'text', text: lookup }], startTransformations([
      { type: 'thinking_dropped', path: 'messages.999.content.0', reason: 'prefix_binding_mismatch' },
    ])));
    nothingUsed(r, 'call');
  }, 60_000);

  test('input transformations: a start entry an empty message_delta replacement discards buys no lookup, decision or credit', async () => {
    const r = await pass(edited('tfr', [{ type: 'text', text: lookup }], (events) => {
      (events[0]!.message as Json).input_transformations = [{ type: 'thinking_dropped', path: 'messages.999.content.0', reason: 'prefix_binding_mismatch' }];
      events.find((e) => e.type === 'message_delta')!.input_transformations = [];
    }));
    nothingUsed(r, 'call');
  }, 60_000);

  test('input transformations: an unknown kind in a message_delta replacement buys no credit', async () => {
    const { h } = await pass(edited('tfd', [{ type: 'text', text: directNoChange }], (events) => {
      events.find((e) => e.type === 'message_delta')!.input_transformations = [{ type: 'synthetic_unknown_transform', path: 'messages.0.content.0' }];
    }));
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
  }, 60_000);

  for (const [label, partial] of [['well-formed', '{"query":"synthetic"}'], ['malformed', '[]']] as const) {
    test(`reply shape: a valid no_change plus a ${label} server_tool_use block is not an answer; nothing about it is printed`, async () => {
      const r = await pass(edited('st', [{ type: 'text', text: directNoChange }], serverToolBlock(partial)));
      nothingUsed(r);
      expect(r.printed).not.toContain(SERVER_BLOCK_ID);
      expect(r.printed).not.toContain('[membrane');
    }, 60_000);
  }

  test('block order: a server_tool_use start out of order (index 4 after block 0) is not an answer; no block-order warning', async () => {
    const r = await pass(edited('oo', [{ type: 'text', text: directNoChange }], beforeDelta([
      { type: 'content_block_start', index: 4, content_block: { type: 'server_tool_use', id: SERVER_BLOCK_ID, name: 'search', input: {} } },
    ])));
    nothingUsed(r);
    expect(r.printed).not.toContain('[membrane');
    expect(r.printed).not.toContain(SERVER_BLOCK_ID);
  }, 60_000);

  for (const [label, more] of [
    ['an unknown block type `message` beside the decision (membrane would carry it opaquely)', [
      { type: 'content_block_start', index: 1, content_block: { type: 'message', extra: 'synthetic' } },
      { type: 'content_block_stop', index: 1 },
    ]],
    ['a text delta at the wrong index', [{ type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'x' } }]],
    ['a citations delta', [
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'citations_delta', citation: { type: 'char_location' } } },
      { type: 'content_block_stop', index: 1 },
    ]],
    ['a text block with initial text', [
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'synthetic-initial' } },
      { type: 'content_block_stop', index: 1 },
    ]],
  ] as const) {
    test(`block grammar: ${label} is not an answer`, async () => {
      const r = await pass(edited('bg', [{ type: 'text', text: directNoChange }], beforeDelta(more as unknown as Json[])));
      // Initial block text is the one case here the reader fails at a named field site.
      nothingUsed(r, 'error', label === 'a text block with initial text' ? 'text.initial-text' : undefined);
      expect(r.h.log()).not.toContain('synthetic-initial');
      expect(r.printed).not.toContain('synthetic-initial');
      expect(r.printed).not.toContain('[membrane');
    }, 60_000);
  }

  // A client tool call is never a Review answer, and membrane prints its
  // provider-chosen name and id (end_turn tool_use anomaly; tool input that
  // does not parse). The reader refuses it at its block start. The pass
  // answers that refusal with its one corrective round (nothing of the
  // refused reply in it); here that round's whole no_change credits.
  for (const [label, stop, partial] of [
    ['a well-formed client tool_use under end_turn', 'end_turn', '{}'],
    ['a client tool_use under tool_use whose input does not parse', 'tool_use', '{"unterminated'],
  ] as const) {
    test(`client tool output: ${label} fails the read before membrane sees it; its name, id and the message metadata are not printed, noticed or sent again; one corrective round`, async () => {
      const NAME = 'synthetic_review_only_tool_54';
      const ID = 'toolu_synthetic_review_only_id_77';
      const h = await snapshot();
      const sentBefore = h.captures.length;
      const rowsBefore = h.logLines().length;
      h.replies.push(edited('review_id_92', [{ type: 'text', text: directNoChange }], beforeDelta([
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: ID, name: NAME, input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: partial } },
        { type: 'content_block_stop', index: 1 },
      ]), stop), say('fix', directNoChange));
      const printed = await printedDuring(() => h.fw.maintenanceTick());
      const sends = h.captures.slice(sentBefore).filter(isReview);
      expect(sends).toHaveLength(2);
      expect(sends[1]!.bytes).toContain('Your last reply could not be used: it called a native tool');
      // The refused call's private row is head-only (no gate site: it is no field fault).
      const privateRows = h.logLines().slice(rowsBefore).filter((l) => l.private === true);
      expect(privateRows.map((l) => l.type)).toEqual(['error', 'call']);
      expect(privateRows[0]).toEqual({ type: 'error', kind: 'stream', private: true, timestamp: expect.any(String), durationMs: expect.any(Number) });
      expect(h.log()).not.toContain(SUFFIX_MARK);
      for (const s of [NAME, ID, 'msg_review_id_92', '[membrane']) {
        expect(printed).not.toContain(s);
        expect(JSON.stringify(h.notices)).not.toContain(s);
        expect(h.log()).not.toContain(s);
        expect(sends[1]!.bytes).not.toContain(s);
      }
      expect(printed).not.toContain('req_synthetic');
      expect(h.toolCalls).toEqual([]);
      expect(h.review.calls).toEqual([]);
      expect(h.strategy.getReviewedThroughSequence()).toBe(h.cm.getAllMessages().at(-1)!.sequence);
    }, 60_000);
  }

  test('input transformations: a whole lookup with an unknown kind buys no read and no follow-up round', async () => {
    const r = await pass(edited('unknown', [{ type: 'text', text: lookup }], startTransformations([{ type: 'synthetic_unknown_kind', path: 'messages.0' }])));
    r.h.replies.push(say('next', noChange));
    // nothingUsed: one private send, no query/show, nothing credited or stored.
    nothingUsed(r, 'call');
  }, 60_000);

  test('provider metadata: an unpriced served model a private reply names is not printed, and the next ordinary call with that key still warns', async () => {
    const MARKER = `review-only-served-model-${crypto.randomUUID().slice(0, 8)}`;
    const reply = (t: string) => edited('ok', [{ type: 'text', text: t }], (ev) => { (ev[0]!.message as Json).model = MARKER; });
    const h = await snapshot({ model: 'fixture-unlisted-model' });
    const rows = structuredClone(h.cm.getAllMessages());
    h.replies.push(reply(directNoChange));
    const privatePrinted = await printedDuring(() => h.fw.maintenanceTick());
    expect(privatePrinted).toBe('');
    // Normal success: the private no_change is credited.
    expect(h.strategy.getReviewedThroughSequence()).toBe(rows.at(-1)!.sequence);
    h.replies.push(reply('ordinary reply'));
    const ordinaryPrinted = await printedDuring(() => h.wake('An ordinary turn.'));
    expect(ordinaryPrinted).toContain(`[membrane:cost] no pricing for model "${MARKER}"`);
  }, 60_000);

  test('SSE: an unparseable private event fails the round before the SDK reads it; its raw data is not printed', async () => {
    const RAW = 'synthetic-private-sse-fragment-3f8a';
    const reply: Reply = () => new Response(
      messageEvents('bad', [{ type: 'text', text: directNoChange }]).map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('')
        .replace('event: message_delta', `event: content_block_delta\ndata: {"${RAW}"\n\nevent: message_delta`),
      { headers: { 'content-type': 'text/event-stream', 'request-id': 'req_synthetic' } },
    );
    const r = await pass(reply);
    nothingUsed(r);
    expect(r.printed).not.toContain(RAW);
    expect(r.printed).not.toContain('Could not parse');
  }, 60_000);

  test('SSE: an event name the SDK would silently drop is unaccounted; the round fails', async () => {
    const r = await pass(edited('un', [{ type: 'text', text: directNoChange }], beforeDelta([{ type: 'synthetic_unlisted_event' }])));
    nothingUsed(r);
  }, 60_000);

  test('ordinary control: an ordinary turn keeps membrane\'s early terminal (no message_stop needed) and its diagnostics', async () => {
    const h = await harness();
    h.replies.push(edited('ord', [{ type: 'text', text: 'Noted, ordinary.' }], (ev) => {
      serverToolBlock('[]', 'srvtoolu_ordinary_visible_9a0f')(ev);
      ev.pop();
    }, 'synthetic_ordinary_unmapped_e51c'));
    const printed = await printedDuring(() => h.wake('Ordinary turn.'));
    expect(printed).toContain('srvtoolu_ordinary_visible_9a0f');
    expect(printed).toContain('synthetic_ordinary_unmapped_e51c');
    expect(JSON.stringify(h.cm.getAllMessages().at(-1)!.content)).toContain('Noted, ordinary.');
  }, 60_000);

  test('same-key ordinary warnings: a token and a block type first seen privately still warn on the next ordinary turn', async () => {
    const h = await snapshot();
    const token = 'synthetic_same_reason_f7a2';
    const blockType = 'synthetic_same_block_type_c3d9';
    h.replies.push(messages('p1', [{ type: 'text', text: directNoChange }], token));
    const privateUnmapped = await printedDuring(() => h.fw.maintenanceTick());
    expect(privateUnmapped).not.toContain(token);
    h.replies.push(edited('o1', [{ type: 'text', text: 'ordinary' }], () => {}, token));
    const ordinaryUnmapped = await printedDuring(() => h.wake('Ordinary turn one.'));
    expect(ordinaryUnmapped).toContain(token);

    // An unconvertible block type, first privately (a later maintenance tick), then ordinarily.
    const h2 = await snapshot();
    const odd = [
      { type: 'content_block_start', index: 1, content_block: { type: blockType } },
      { type: 'content_block_stop', index: 1 },
    ];
    h2.replies.push(edited('p2', [{ type: 'text', text: directNoChange }], beforeDelta(odd)));
    const privateBlock = await printedDuring(() => h2.fw.maintenanceTick());
    expect(privateBlock).not.toContain(blockType);
    expect(h2.strategy.getReviewedThroughSequence()).toBe(0);
    h2.replies.push(edited('o2', [{ type: 'text', text: 'ordinary' }], beforeDelta(odd)));
    const ordinaryBlock = await printedDuring(() => h2.wake('Ordinary turn two.'));
    expect(ordinaryBlock).toContain(blockType);
  }, 90_000);

  test('concurrency: while a private request is held at the endpoint, an ordinary turn on another agent prints its own diagnostics; the private one prints nothing', async () => {
    const p = await snapshot();
    const o = await harness();
    let reached!: () => void; let release!: () => void;
    const atEndpoint = new Promise<void>((r) => { reached = r; });
    const released = new Promise<void>((r) => { release = r; });
    const pri = 'srvtoolu_private_overlap_21aa', pub = 'srvtoolu_ordinary_overlap_77bc';
    p.replies.push((async () => { reached(); await released; return edited('p', [{ type: 'text', text: directNoChange }], serverToolBlock('[]', pri))(); }) as unknown as Reply);
    o.replies.push(edited('o', [{ type: 'text', text: 'ordinary' }], serverToolBlock('[]', pub)));
    const printed = await printedDuring(async () => {
      const busy = p.fw.maintenanceTick();
      await atEndpoint;
      try { await o.wake('Concurrent ordinary turn.'); } finally { release(); await busy; }
    });
    expect(printed).toContain(pub);
    expect(printed).not.toContain(pri);
    expect(p.strategy.getReviewedThroughSequence()).toBe(0);
  }, 90_000);

  for (const level of ['debug', 'info']) {
    test(`SDK request logging (ANTHROPIC_LOG=${level}): the private request runs with a silent SDK logger; ordinary calls keep their SDK log lines`, async () => {
      const savedLevel = process.env.ANTHROPIC_LOG;
      // Test-only: the level the SDK reads when membrane constructs the client.
      process.env.ANTHROPIC_LOG = level;
      // The SDK binds its logger to the console methods it first sees: capture from before the client exists.
      const sdkLines: string[] = [];
      const saved = { debug: console.debug, info: console.info };
      console.debug = (...args: unknown[]) => { sdkLines.push(JSON.stringify(args)); };
      console.info = (...args: unknown[]) => { sdkLines.push(JSON.stringify(args)); };
      try {
        const h = await snapshot({ credentials: true });
        const ordinaryLines = sdkLines.length;
        expect(ordinaryLines).toBeGreaterThan(0);
        expect(sdkLines.join('\n')).toContain('/v1/messages');
        const rows = h.cm.getAllMessages();
        h.replies.push(say('dbg', directNoChange));
        await h.fw.maintenanceTick();
        expect(h.captures.filter(isReview)).toHaveLength(1);
        expect(h.strategy.getReviewedThroughSequence()).toBe(rows.at(-1)!.sequence);
        // No SDK line during the private request.
        expect(sdkLines.length).toBe(ordinaryLines);
        expect(sdkLines.join('\n')).not.toContain(SUFFIX_MARK);
        expect(h.credentialAlerts).toEqual([]);
        // The next ordinary turn still logs at the configured level.
        h.replies.push(say('o3', 'Sure.'));
        await h.wake('Ordinary turn.');
        expect(sdkLines.length).toBeGreaterThan(ordinaryLines);
      } finally {
        Object.assign(console, saved);
        if (savedLevel === undefined) delete process.env.ANTHROPIC_LOG;
        else process.env.ANTHROPIC_LOG = savedLevel;
      }
    }, 60_000);
  }
});

describe('private Messages gate on one adapter: ordinary and private streams side by side', () => {
  test('an ordinary stream concurrent with a held private stream keeps its early terminal and diagnostics; the private one is credited only after message_stop', async () => {
    let hold!: () => void;
    const held = new Promise<void>((r) => { hold = r; });
    let privateReached!: () => void;
    const reached = new Promise<void>((r) => { privateReached = r; });
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        const body = await req.text();
        if (body.includes('private-marker')) {
          privateReached();
          // The events up to message_delta now, message_stop only after release.
          const events = messageEvents('pv', [{ type: 'text', text: 'private answer' }]);
          const stop = events.pop()!;
          const enc = new TextEncoder();
          return new Response(new ReadableStream({
            async start(c) {
              c.enqueue(enc.encode(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('')));
              await held;
              c.enqueue(enc.encode(`event: message_stop\ndata: ${JSON.stringify(stop)}\n\n`));
              c.close();
            },
          }), { headers: { 'content-type': 'text/event-stream' } });
        }
        const events = messageEvents('ov', [{ type: 'text', text: 'ordinary answer' }]);
        serverToolBlock('[]', 'srvtoolu_concurrent_ordinary_5a5a')(events);
        events.pop();
        return rawSse(events);
      },
    });
    cleanups.push(() => server.stop(true));
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'synthetic-key', baseURL: server.url.toString().replace(/\/$/, ''), cacheKeepalive: { enabled: false } }, '/dev/null');
    const req = (t: string) => ({ model: 'claude-sonnet-4-5', maxTokens: 16, messages: [{ role: 'user', content: [{ type: 'text', text: t }] }] } as unknown as ProviderRequest);
    const native = { requestContext: { formatterName: 'native', toolMode: 'native' as const, toolsDeclared: false, requiresAssistantPrefill: false } };
    const printed = await printedDuring(async () => {
      let privateSettled = false;
      const priv = runPrivateProviderAttempt('unit', async (attempt) => {
        const response = await adapter.stream(req('private-marker'), { onChunk() {} }, native);
        privateSettled = true;
        return { response, completion: attempt.completion };
      });
      await reached;
      // Ordinary, concurrently on the same adapter: early terminal at message_delta, its warnings printed.
      const ordinary = await adapter.stream(req('ordinary'), { onChunk() {} }, native);
      expect(JSON.stringify(ordinary.content)).toContain('ordinary answer');
      expect(privateSettled).toBe(false);
      hold();
      const done = await priv;
      expect(done.completion).toEqual({ protocol: 'anthropic-messages', token: 'end_turn' });
      expect(JSON.stringify(done.response.content)).toContain('private answer');
    });
    // The ordinary stream's own adapter warning, printed while the private one was pending on the same adapter.
    expect(printed).toContain('srvtoolu_concurrent_ordinary_5a5a');
  }, 30_000);

  test('the seam missing: a private stream is refused before sending; ordinary streams are unaffected', async () => {
    let sent = 0;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { sent++; return say('x', 'ok')(); } });
    cleanups.push(() => server.stop(true));
    const adapter = new LoggingAnthropicAdapter({ apiKey: 'synthetic-key', baseURL: server.url.toString().replace(/\/$/, ''), cacheKeepalive: { enabled: false } }, '/dev/null');
    // As if a membrane upgrade had removed the pinned per-request session seam.
    (adapter as unknown as { privateReaderSeam: boolean }).privateReaderSeam = false;
    expect(supportsPrivateAttemptView(adapter, recipeFormatter(validateRecipe({ name: 'n', agent: { name: AGENT, model: 'claude-sonnet-4-5', provider: 'anthropic', systemPrompt: '' } }), 'anthropic', 'claude-sonnet-4-5'))).toBe(false);
    const request = { model: 'claude-sonnet-4-5', maxTokens: 16, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as unknown as ProviderRequest;
    const native = { requestContext: { formatterName: 'native', toolMode: 'native' as const, toolsDeclared: false, requiresAssistantPrefill: false } };
    const outcome = await runPrivateProviderAttempt('unit', () => adapter.stream(request, { onChunk() {} }, native).then(() => 'sent', (e: unknown) => e));
    expect(outcome).toBeInstanceOf(PrivateAttemptUnsupportedError);
    expect(sent).toBe(0);
    await adapter.stream(request, { onChunk() {} }, native);
    expect(sent).toBe(1);
  });
});

describe('private consumer: the provider\'s thinking-binding report counts against fidelity', () => {
  type Evidence = { protocol: 'anthropic-messages' | 'openai-responses'; token: string };
  /**
   * A minimal yielding stream that reaches a supporting wrapper (honored)
   * and reports one round. `completion` is what the wrapper's reader proved
   * (default: Anthropic Messages, the provider's token); null: no proof.
   */
  function stream(thinking: unknown, stopReason = 'end_turn', opts: {
    providerReason?: string | null; content?: unknown[]; unaccounted?: boolean; completion?: Evidence | null;
    /** What the wrapper recorded as the provider's report (default: the round report's entries); null: not recorded. */
    reported?: Array<{ type: string; path: string }> | null;
    /** The round yields no usage report. */
    noReport?: boolean;
  } = {}) {
    const t = thinking as { dropped?: Array<{ path?: string }>; mismatchAllowed?: Array<{ path?: string }> } | undefined;
    const reported = opts.reported === undefined
      ? [
        ...(t?.dropped ?? []).map((e) => ({ type: 'thinking_dropped', path: e.path ?? '' })),
        ...(t?.mismatchAllowed ?? []).map((e) => ({ type: 'thinking_mismatch_allowed', path: e.path ?? '' })),
      ]
      : opts.reported ?? undefined;
    const providerReason = opts.providerReason === undefined ? stopReason : opts.providerReason;
    const completion = opts.completion === undefined
      ? (providerReason !== null ? { protocol: 'anthropic-messages' as const, token: providerReason } : undefined)
      : opts.completion ?? undefined;
    return {
      cancel() {},
      async *[Symbol.asyncIterator]() {
        const attempt = currentPrivateProviderAttempt()!;
        attempt.honored++;
        attempt.completion = completion;
        if (opts.unaccounted) attempt.unaccountedInput++;
        attempt.reportedInput = reported;
        if (!opts.noReport) yield { type: 'usage', usage: {}, round: { index: 0, stopReason, usage: {}, altered: { messages: [2], injected: [] }, fidelity: 'established', ...(thinking ? { thinking } : {}) } };
        yield {
          type: 'complete',
          response: {
            content: opts.content ?? text(directNoChange), stopReason,
            details: { stop: { reason: stopReason, ...(providerReason !== null ? { providerReason } : {}) } },
          },
        };
      },
    } as unknown as YieldingStream;
  }
  const responses = { protocol: 'openai-responses', token: 'completed' } as const;
  test('no report: membrane\'s account stands; a placed drop alters its message; an unplaced one is not used at all', async () => {
    expect(await consumePrivateRound(stream(undefined), 'unit')).toMatchObject({ fidelity: { established: true, altered: [2] } });
    expect(await consumePrivateRound(stream({ dropped: [{ reason: 'prefix_binding_mismatch', path: '', message: 5 }], mismatchAllowed: [] }), 'unit'))
      .toMatchObject({ fidelity: { established: true, altered: [2, 5] } });
    // A known kind the round report could not place: no decision, lookup or credit.
    await expect(consumePrivateRound(stream({ dropped: [], mismatchAllowed: [{ reason: 'model_binding_mismatch', path: '' }] }), 'unit'))
      .rejects.toThrow(/cannot place; its response is not used/);
    await expect(consumePrivateRound(stream({ dropped: [{ reason: 'prefix_binding_mismatch', path: '' }], mismatchAllowed: [] }), 'unit'))
      .rejects.toThrow(/cannot place; its response is not used/);
    await expect(consumePrivateRound(stream(undefined, 'refusal'), 'unit')).rejects.toThrow('refused');
  });
  test('provider-reported transformations must be reconciled with the standing round report before any decision', async () => {
    const drop = { type: 'thinking_dropped', path: 'messages.0.content.0' };
    const placed = { dropped: [{ reason: 'prefix_binding_mismatch', path: drop.path, message: 0 }], mismatchAllowed: [] };
    // Control: reported and placed agree.
    expect(await consumePrivateRound(stream(placed), 'unit')).toMatchObject({ kind: 'response' });
    // Reported, but the round yields no report: nothing places it.
    await expect(consumePrivateRound(stream(undefined, 'end_turn', { reported: [drop], noReport: true }), 'unit')).rejects.toThrow(/not reconciled/);
    // Reported, but the report has no thinking section, or places another entry.
    await expect(consumePrivateRound(stream(undefined, 'end_turn', { reported: [drop] }), 'unit')).rejects.toThrow(/not reconciled/);
    await expect(consumePrivateRound(stream(placed, 'end_turn', { reported: [{ ...drop, path: 'messages.1.content.0' }] }), 'unit')).rejects.toThrow(/not reconciled/);
    await expect(consumePrivateRound(stream(placed, 'end_turn', { reported: [drop, drop] }), 'unit')).rejects.toThrow(/not reconciled/);
    // The report places entries the wrapper never recorded as reported.
    await expect(consumePrivateRound(stream(placed, 'end_turn', { reported: [] }), 'unit')).rejects.toThrow(/not reconciled/);
    // No supporting wrapper recorded the report at all.
    await expect(consumePrivateRound(stream(undefined, 'end_turn', { reported: null }), 'unit')).rejects.toThrow(/not reconciled/);
    // Nothing reported and no report: nothing to reconcile.
    expect(await consumePrivateRound(stream(undefined, 'end_turn', { noReport: true }), 'unit')).toMatchObject({ kind: 'response' });
  });
  test('an input transformation its wrapper could not account for: the reply is not used at all (no decision, lookup or credit)', async () => {
    await expect(consumePrivateRound(stream(undefined, 'end_turn', { unaccounted: true }), 'unit')).rejects.toThrow(/cannot account for; its response is not used/);
    // Control: the same round, accounted for, is used.
    expect(await consumePrivateRound(stream(undefined, 'end_turn'), 'unit')).toMatchObject({ kind: 'response' });
  });
  test('only the producing protocol\'s own end of turn, proved by the wrapper\'s reader, is final', async () => {
    // No reader proof (the stream was not read whole), whatever membrane normalized.
    await expect(consumePrivateRound(stream(undefined, 'end_turn', { completion: null }), 'unit')).rejects.toThrow('end of turn');
    for (const providerReason of [null, 'synthetic_unmapped', 'pause_turn', 'max_tokens']) {
      await expect(consumePrivateRound(stream(undefined, 'end_turn', { providerReason }), 'unit')).rejects.toThrow('end of turn');
    }
    for (const stop of ['pause_turn', 'max_tokens', 'stop_sequence']) {
      await expect(consumePrivateRound(stream(undefined, stop), 'unit')).rejects.toThrow('end of turn');
    }
    // A Responses status on Messages, a Messages token on Responses, or a
    // proof that disagrees with membrane's providerReason: not final.
    await expect(consumePrivateRound(stream(undefined, 'end_turn', { providerReason: 'completed' }), 'unit')).rejects.toThrow('end of turn');
    await expect(consumePrivateRound(stream(undefined, 'end_turn', { completion: { protocol: 'openai-responses', token: 'end_turn' } }), 'unit')).rejects.toThrow('end of turn');
    await expect(consumePrivateRound(stream(undefined, 'end_turn', { completion: responses }), 'unit')).rejects.toThrow('end of turn');
    await expect(consumePrivateRound(stream(undefined, 'end_turn', { completion: { protocol: 'synthetic' as never, token: 'end_turn' } }), 'unit')).rejects.toThrow('end of turn');
    // OpenAI Responses names a finished turn `completed`, with its own proof.
    expect(await consumePrivateRound(stream(undefined, 'end_turn', { providerReason: 'completed', completion: responses }), 'unit')).toMatchObject({ kind: 'response' });
  });
  test('reply shape: text, own reasoning and a client tool call pass; a carrier foreign to the protocol, any other block, or one whose input did not parse, throws', async () => {
    const plainBlocks = [
      { type: 'thinking', thinking: 'x', signature: 's' }, { type: 'redacted_thinking', data: 'd' },
      { type: 'text', text: directNoChange }, { type: 'tool_use', id: 't', name: 'n', input: {}, unparseableInput: '[' },
    ];
    expect(await consumePrivateRound(stream(undefined, 'end_turn', { content: plainBlocks }), 'unit')).toMatchObject({ kind: 'response' });
    // OpenAI Responses blocks keep the output item they came from.
    const carried = [...plainBlocks, { type: 'text', text: '', rawItem: { type: 'message' } }, { type: 'redacted_thinking', data: 'd', rawItem: { type: 'reasoning' } }];
    expect(await consumePrivateRound(stream(undefined, 'end_turn', { providerReason: 'completed', completion: responses, content: carried }), 'unit'))
      .toMatchObject({ kind: 'response' });
    // On Messages no block carries a rawItem: membrane's carrier for an unknown block type (`message`) is not text.
    for (const carrier of [{ type: 'text', text: '', rawItem: { type: 'message' } }, { type: 'thinking', thinking: 'x', rawItem: { type: 'reasoning' } }]) {
      await expect(consumePrivateRound(stream(undefined, 'end_turn', { content: [...text(directNoChange), carrier] }), 'unit')).rejects.toThrow('block other than');
    }
    for (const extra of [
      { type: 'server_tool_use', id: 'srv', name: 'web_search', input: {} },
      { type: 'web_search_tool_result', tool_use_id: 'srv', content: [] },
      { type: 'image', source: { type: 'base64', data: '', mediaType: 'image/png' } },
      { type: 'thinking', thinking: 'x', signature: 's', unparseableInput: '[]' },
      { type: 'text' },
      // Membrane's carrier for an Anthropic server block, or another provider item.
      { type: 'text', text: '', rawItem: { type: 'server_tool_use', id: 'srv', name: 'web_search', input: {} } },
      { type: 'text', text: '', rawItem: { type: 'web_search_call' } },
      { type: 'thinking', thinking: 'x', rawItem: { type: 'message' } },
      null,
    ]) {
      await expect(consumePrivateRound(stream(undefined, 'end_turn', { providerReason: 'completed', completion: responses, content: [...text(directNoChange), extra] }), 'unit')).rejects.toThrow('block other than');
      await expect(consumePrivateRound(stream(undefined, 'end_turn', { content: [...text(directNoChange), extra] }), 'unit')).rejects.toThrow('block other than');
    }
  });
});

// --- Who ended a private round's stream ---------
//
// Each witness streams a private round event by event from the local fixture
// and records, at the server, whether the Host cancelled the body (the
// downlink a gate would see end as a client abort) and how many text deltas
// it had sent. The Host's own outcome line must name the fixed cause it
// decided, and never call a close the Host made a provider failure.

/** What the fixture's server saw of one streamed private reply. */
interface WireSeen {
  deltasSent: number;
  /** The Host cancelled the body (or aborted the request) before the server ended it. */
  clientClosed: boolean;
  /** The server ended the body itself (whole, or cut). */
  serverEnded: boolean;
}

const sseEvent = (e: Json) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`;

/**
 * A reply that sends message_start, an open text block and `deltas` text
 * deltas, then runs `then` (more events, a cut, or a stall), recording a
 * client close at the server.
 */
function streamedReply(
  seen: WireSeen,
  deltas: number,
  then: (send: (e: Json) => void, end: (cut?: boolean) => void) => void | Promise<void>,
): Reply {
  return (req) => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let done = false;
    const send = (e: Json) => { if (!done) controller.enqueue(encoder.encode(sseEvent(e))); };
    const end = (cut = false) => {
      if (done) return;
      done = true;
      seen.serverEnded = true;
      if (cut) controller.error(new Error('synthetic server-side cut'));
      else controller.close();
    };
    req?.signal.addEventListener('abort', () => { if (!done) seen.clientClosed = true; done = true; });
    const body = new ReadableStream<Uint8Array>({
      start(c) { controller = c; },
      cancel() { if (!done) seen.clientClosed = true; done = true; },
    });
    queueMicrotask(async () => {
      const head = messageEvents('stream', [{ type: 'text', text: '' }]).slice(0, 2);
      for (const e of head) send(e);
      for (let i = 0; i < deltas; i++) {
        send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `tok${i} ` } });
        seen.deltasSent++;
        await new Promise((r) => setTimeout(r, 5));
      }
      await then(send, end);
      // A closed client is seen only on a write: keep writing SSE comment
      // lines (no event; the private reader skips them, even after
      // message_stop) until the client closes or the body was ended.
      while (!done) {
        try { controller.enqueue(encoder.encode(': keepalive\n\n')); } catch { if (!done) seen.clientClosed = true; done = true; }
        await new Promise((r) => setTimeout(r, 20));
      }
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream', 'request-id': 'req_synthetic' } });
  };
}

/** The rest of a whole end_turn text reply after streamedReply's deltas. */
function finish(send: (e: Json) => void, text: string): void {
  send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  send({ type: 'content_block_stop', index: 0 });
  send({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } });
  send({ type: 'message_stop' });
}

const freshSeen = (): WireSeen => ({ deltasSent: 0, clientClosed: false, serverEnded: false });
/** The Host's fixed native pass lines (failed or withdrawn) out of what a pass printed. */
const passLines = (printed: string) => printed.split('\n').filter((l) => l.includes('[bundle-memory] native review pass'));
async function waitFor(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe.if(HAS_SHARED_ROUND)('private round end provenance: who closed the stream (real adapter, local SSE)', () => {
  test('Host reader close after an end_turn lookup round: round 2 is cut by the Host after a few deltas; the line names the reader violation, not a provider failure', async () => {
    const h = await snapshot();
    const rows = structuredClone(h.cm.getAllMessages());
    const seen = freshSeen();
    h.replies.push(say('rv1', lookup), streamedReply(seen, 8, async (send) => {
      // A delta the private reader does not account for: it fails the call
      // and cancels the body. The server then waits; it never ends the body.
      send({ type: 'content_block_delta', index: 0, delta: { type: 'citations_delta', citation: { type: 'char_location' } } });
    }));
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    await waitFor(() => seen.clientClosed, 'the Host to close the downlink');
    expect(seen).toEqual({ deltasSent: 8, clientClosed: true, serverEnded: false });
    expect(passLines(printed)).toEqual([
      '[bundle-memory] native review pass failed: round-failed detail=reader-unsupported-delta round=2 pass=1 cause=reader-unsupported-delta',
    ]);
    expect(printed).not.toContain('provider-unknown');
    // Nothing credited, stored or written; the read before it was the only effect.
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(h.cm.getAllMessages()).toEqual(rows);
    expect(h.review.calls.map((c) => c.op)).toEqual(['query', 'show']);
    expect(h.notices.find((n) => n.kind === 'bundle-native-review-pass-failed')?.data).toEqual({
      code: 'round-failed', category: 'reply-unusable', detail: 'reader-unsupported-delta',
    });
    // Ordinary default control: the next ordinary turn on the same adapter is unaffected.
    h.replies.push(say('o1', 'Ordinary reply after the failed private round.'));
    await h.wake('An ordinary question afterwards.');
    expect(JSON.stringify(h.cm.getAllMessages().at(-1)!.content)).toContain('Ordinary reply after the failed private round.');
  }, 60_000);

  // A native tool call the private reader refuses at its block start (its
  // typed client-tool-call code; nothing of the block reaches the SDK or
  // membrane) is answered like one membrane cancelled: the pass's one
  // corrective round, while a round is left. Nothing of it executes.
  const TOOL_ID = 'toolu_synthetic_private_id_91c4';
  const TOOL_NAME = 'memory--okfy_write';
  const TOOL_INPUT_MARK = 'TOOL-ARG-CANARY-5e2b';
  /** Text deltas, then a client tool_use block start: what the reader refuses. */
  const toolCallReply = (seen: WireSeen, deltas = 7, before?: Promise<void>): Reply => streamedReply(seen, deltas, async (send) => {
    await before;
    send({ type: 'content_block_stop', index: 0 });
    send({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: TOOL_ID, name: TOOL_NAME, input: { id: 'notes/x', body: TOOL_INPUT_MARK } } });
    send({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ body: TOOL_INPUT_MARK }) } });
  });
  /** Every native pass's code and stage (the ordinal checked, not kept). */
  const passStages = (h: H) => {
    const coordinator = (h.strategy as unknown as { coordinator: { recordNativeReviewPass: (code: string, pressure?: boolean, stage?: Json) => void } }).coordinator;
    const stages: Array<{ code: string; stage: Json }> = [];
    const record = coordinator.recordNativeReviewPass.bind(coordinator);
    coordinator.recordNativeReviewPass = (code, pressure, stage) => {
      const { pass, ...named } = stage ?? {};
      expect(pass).toBeGreaterThan(0);
      stages.push({ code, stage: named });
      record(code, pressure, stage);
    };
    return stages;
  };
  const reviewRounds = (h: H) => h.captures.filter(isReview);
  const lastTurnTexts = (c: { body: Json }) => {
    const last = (c.body.messages as Array<{ content: unknown }>).at(-1)!.content;
    return (Array.isArray(last) ? last : [{ type: 'text', text: last }]).map((b: { text?: unknown }) => String(b.text ?? ''));
  };
  const leaksNothingOfTheTool = (s: string) => {
    expect(s).not.toContain(TOOL_ID);
    expect(s).not.toContain(TOOL_INPUT_MARK);
  };

  test('a native tool call after private lookups, a round left: refused at its block start (the Host closes the downlink), nothing dispatched; the one corrective round\'s valid no_change credits', async () => {
    const h = await snapshot();
    const stages = passStages(h);
    const seen = freshSeen();
    h.replies.push(say('rv1', lookup), toolCallReply(seen), say('rv3', noChange));
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    await waitFor(() => seen.clientClosed, 'the Host to close the downlink');
    expect(seen).toEqual({ deltasSent: 7, clientClosed: true, serverEnded: false });
    expect(stages).toEqual([{ code: 'credited', stage: { correction: 'tool-call-refused' } }]);
    expect(passLines(printed)).toEqual([]);
    expect(h.strategy.getReviewedThroughSequence()).toBe(h.cm.getAllMessages().at(-1)!.sequence);
    // No effect of the refused call: no tool ran, no read or write past the lookup's own.
    expect(h.toolCalls).toEqual([]);
    expect(h.review.calls.map((c) => c.op)).toEqual(['query', 'show']);
    // Three private rounds, no retry of the refused one: the third is the
    // corrective round, with the Host's fixed refusal joined to its own last
    // message (the lookup results) and nothing of the refused reply.
    const [, round2, round3, ...more] = reviewRounds(h);
    expect(more).toEqual([]);
    expect((round3!.body.messages as unknown[]).length).toBe((round2!.body.messages as unknown[]).length);
    expect(lastTurnTexts(round3!).at(-1)).toStartWith('Your last reply could not be used: it called a native tool;');
    expect(round3!.bytes).not.toContain('tok0 ');
    leaksNothingOfTheTool(round3!.bytes);
    leaksNothingOfTheTool(printed);
    expect(printed).not.toContain(TOOL_NAME);
    leaksNothingOfTheTool(h.log());
    leaksNothingOfTheTool(JSON.stringify([h.notices, h.allTraces]));
    // Ordinary control: the next ordinary turn on the same adapter is unaffected.
    h.replies.push(say('o1', 'Ordinary reply after the corrected pass.'));
    await h.wake('An ordinary question afterwards.');
    expect(h.captures.at(-1)!.bytes).not.toContain(SUFFIX_MARK);
    expect(JSON.stringify(h.cm.getAllMessages().at(-1)!.content)).toContain('Ordinary reply after the corrected pass.');
  }, 60_000);

  test('the corrective round answers with a native tool call again: the pass ends (round-failed, reader-client-tool-call) with its one correction spent; nothing credited, no fourth round', async () => {
    const h = await snapshot();
    const rows = structuredClone(h.cm.getAllMessages());
    const stages = passStages(h);
    const seen2 = freshSeen();
    const seen3 = freshSeen();
    h.replies.push(say('rv1', lookup), toolCallReply(seen2), toolCallReply(seen3, 3));
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    await waitFor(() => seen2.clientClosed && seen3.clientClosed, 'the Host to close both downlinks');
    expect(passLines(printed)).toEqual([
      '[bundle-memory] native review pass failed: round-failed detail=reader-client-tool-call round=3 pass=1 cause=reader-client-tool-call correction=tool-call-refused',
    ]);
    expect(stages).toEqual([{ code: 'round-failed', stage: { detail: 'reader-client-tool-call', round: 3, cause: 'reader-client-tool-call', correction: 'tool-call-refused' } }]);
    expect(reviewRounds(h)).toHaveLength(3);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(h.cm.getAllMessages()).toEqual(rows);
    expect(h.toolCalls).toEqual([]);
    expect(h.review.calls.map((c) => c.op)).toEqual(['query', 'show']);
    leaksNothingOfTheTool(printed);
    expect(printed).not.toContain(TOOL_NAME);
  }, 60_000);

  test('no round left (maxRounds 2): a native tool call in the last round ends the pass as before (round-failed, reader-client-tool-call); no corrective round is sent', async () => {
    const h = await snapshot({ readBeforeWrite: { maxRounds: 2 } });
    const stages = passStages(h);
    const seen = freshSeen();
    h.replies.push(say('rv1', lookup), toolCallReply(seen));
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    await waitFor(() => seen.clientClosed, 'the Host to close the downlink');
    expect(seen).toEqual({ deltasSent: 7, clientClosed: true, serverEnded: false });
    expect(passLines(printed)).toEqual([
      '[bundle-memory] native review pass failed: round-failed detail=reader-client-tool-call round=2 pass=1 cause=reader-client-tool-call',
    ]);
    expect(stages).toEqual([{ code: 'round-failed', stage: { detail: 'reader-client-tool-call', round: 2, cause: 'reader-client-tool-call' } }]);
    expect(reviewRounds(h)).toHaveLength(2);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(h.toolCalls).toEqual([]);
    expect(h.review.calls.map((c) => c.op)).toEqual(['query', 'show']);
    leaksNothingOfTheTool(printed);
    expect(printed).not.toContain(TOOL_NAME);
    expect(printed).not.toContain('okfy_write');
  }, 60_000);

  test('a reader failure other than a tool call (the read deadline) is not corrected: the pass ends at that round, no further round is sent', async () => {
    const h = await snapshot();
    (h.adapter as unknown as { privateReadLimits: Json }).privateReadLimits = { overallMs: 1_500 };
    const stages = passStages(h);
    const seen = freshSeen();
    // Round 2 streams a few deltas and then stalls past the deadline.
    h.replies.push(say('rv1', lookup), streamedReply(seen, 3, () => {}), say('rv3', noChange));
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    await waitFor(() => seen.clientClosed, 'the deadline to close the downlink');
    expect(passLines(printed)).toEqual([
      '[bundle-memory] native review pass failed: round-failed detail=reader-read-deadline round=2 pass=1 cause=reader-read-deadline',
    ]);
    expect(stages.map((s) => s.code)).toEqual(['round-failed']);
    expect(stages[0]!.stage).not.toHaveProperty('correction');
    expect(reviewRounds(h)).toHaveLength(2);
    expect(h.replies).toHaveLength(1); // rv3 was never asked for
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
  }, 60_000);

  test('ordinary work stored while the refused round streamed: the corrective round is never sent; the pass withdraws, and the reassessed pass credits', async () => {
    const h = await snapshot();
    const stages = passStages(h);
    const seen = freshSeen();
    let resume!: () => void;
    const latch = new Promise<void>((r) => { resume = r; });
    h.replies.push(say('rv1', lookup), toolCallReply(seen, 3, latch));
    const tick = printedDuring(() => h.fw.maintenanceTick());
    await waitFor(() => seen.deltasSent === 3, 'the private round to stream');
    h.replies.push(say('o1', 'Ordinary reply beside the private round.'));
    await h.wake('An ordinary question while Review streams.');
    // The reassessed pass after the withdrawal (one whole private round).
    h.replies.push(say('rv4', directNoChange));
    resume();
    const printed = await tick;
    await waitFor(() => seen.clientClosed, 'the Host to close the downlink');
    expect(stages.map((s) => s.code)).toEqual(['withdrawn', 'credited']);
    expect(passLines(printed).every((l) => l.includes('withdrawn'))).toBe(true);
    // No request ever carried the Host's refusal: the next round's own checks stopped it.
    for (const c of reviewRounds(h)) expect(c.bytes).not.toContain('Your last reply could not be used');
    expect(reviewRounds(h)).toHaveLength(3);
    expect(h.toolCalls).toEqual([]);
    expect(h.review.calls.map((c) => c.op)).toEqual(['query', 'show']);
    expect(h.strategy.getReviewedThroughSequence()).toBeGreaterThan(0);
  }, 60_000);

  test('server-side cut after a few deltas: the Host did not close it; the cause is not a reader or Host cause, and the stage keeps membrane\'s own class', async () => {
    const h = await snapshot();
    const seen = freshSeen();
    h.replies.push(say('rv1', lookup), streamedReply(seen, 7, (_send, end) => { end(true); }));
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    expect(seen.clientClosed).toBe(false);
    expect(seen.serverEnded).toBe(true);
    const [line, ...more] = passLines(printed);
    expect(more).toEqual([]);
    const fields = Object.fromEntries(line!.split(' ').filter((f) => f.includes('=')).map((f) => f.split('=') as [string, string]));
    expect(line).toContain('native review pass failed: round-failed ');
    expect(fields).toMatchObject({ round: '2', pass: '1' });
    // Membrane's classification (or none): never one the Host decided.
    expect(fields.cause).toMatch(/^(?:unattributed|classified-[a-z-]+)$/);
    expect(fields.detail).toMatch(/^provider-/);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
  }, 60_000);

  test('a stream the provider ends whole is a completed answer, not a cancellation: no cause and credited (control)', async () => {
    const h = await snapshot();
    const seen = freshSeen();
    h.replies.push(say('rv1', lookup), streamedReply(seen, 8, (send, end) => { finish(send, noChange); end(); }));
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    expect(seen).toEqual({ deltasSent: 8, clientClosed: false, serverEnded: true });
    expect(passLines(printed)).toEqual([]);
    expect(h.strategy.getReviewedThroughSequence()).toBeGreaterThan(0);
  }, 60_000);

  test('ordinary priority without a hold does not cut a private stream in flight: an ordinary turn runs beside it, the round completes uncut, the pass withdraws before credit, and the reassessed pass credits', async () => {
    const h = await snapshot();
    const rows = h.cm.getAllMessages().length;
    const coordinator = (h.strategy as unknown as { coordinator: { recordNativeReviewPass: (code: string, ...rest: unknown[]) => void } }).coordinator;
    const codes: string[] = [];
    const record = coordinator.recordNativeReviewPass.bind(coordinator);
    coordinator.recordNativeReviewPass = (code, ...rest) => { codes.push(code); record(code, ...rest); };
    const seen = freshSeen();
    let resume!: () => void;
    const latch = new Promise<void>((r) => { resume = r; });
    h.replies.push(streamedReply(seen, 3, async (send, end) => { await latch; finish(send, directNoChange); end(); }));
    const tick = printedDuring(() => h.fw.maintenanceTick());
    await waitFor(() => seen.deltasSent === 3, 'the private round to stream');
    h.replies.push(say('o1', 'Ordinary reply beside the private round.'));
    await h.wake('An ordinary question while Review streams.');
    // The reassessed pass after the withdrawal (one whole private round).
    h.replies.push(say('rv2', directNoChange));
    resume();
    const printed = await tick;
    expect(seen).toEqual({ deltasSent: 3, clientClosed: false, serverEnded: true });
    expect(h.cm.getAllMessages().length).toBe(rows + 2);
    expect(h.captures.map(isReview).slice(-3)).toEqual([true, false, true]);
    expect(codes).toEqual(['withdrawn', 'credited']);
    expect(passLines(printed)).toEqual([]);
    expect(h.strategy.getReviewedThroughSequence()).toBeGreaterThan(0);
  }, 60_000);
});

describe.if(HAS_SHARED_ROUND)('private round end provenance under a v1 hold: cancellation is a withdrawal, never a provider failure', () => {
  const v1 = (timeoutMs?: number): Options => ({ nativeReview: { v1Window: true, ...(timeoutMs ? { v1HoldTimeoutMs: timeoutMs } : {}) } });

  test('the hold times out mid-stream: the Host cuts the downlink; the pass is withdrawn, named stream-cancelled with its round, and credits nothing', async () => {
    const h = await snapshot(v1(400));
    const seen = freshSeen();
    h.replies.push(streamedReply(seen, 8, () => {}));
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    await waitFor(() => seen.clientClosed, 'the hold\'s end to close the downlink');
    expect(seen).toEqual({ deltasSent: 8, clientClosed: true, serverEnded: false });
    expect(passLines(printed)).toEqual([
      '[bundle-memory] native review pass withdrawn: detail=aborted round=1 pass=1 cause=stream-cancelled',
    ]);
    expect(printed).not.toContain('provider-');
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
    expect(nativeNotices(h).filter((n) => n.kind === 'bundle-native-review-pass-failed')).toEqual([]);
  }, 60_000);

  test('race: the provider sent message_stop but the body had not ended when the hold ran out: a cancellation, not a completed answer; nothing credited', async () => {
    const h = await snapshot(v1(400));
    const seen = freshSeen();
    h.replies.push(streamedReply(seen, 2, async (send) => {
      // The body stays open past the hold's end (inside the reader's drain bound).
      finish(send, directNoChange);
    }));
    const printed = await printedDuring(() => h.fw.maintenanceTick());
    await waitFor(() => seen.clientClosed, 'the hold\'s end to close the downlink');
    expect(seen.clientClosed).toBe(true);
    expect(passLines(printed)).toEqual([
      '[bundle-memory] native review pass withdrawn: detail=aborted round=1 pass=1 cause=stream-cancelled',
    ]);
    expect(h.strategy.getReviewedThroughSequence()).toBe(0);
  }, 60_000);

  test('repeated assessment while a held round streams neither releases nor cancels it: one provider call, no client close, credited', async () => {
    const h = await snapshot(v1());
    const seen = freshSeen();
    let resume!: () => void;
    const latch = new Promise<void>((r) => { resume = r; });
    h.replies.push(streamedReply(seen, 3, async (send, end) => { await latch; finish(send, directNoChange); end(); }));
    const sendsBefore = h.captures.length;
    const tick = printedDuring(() => h.fw.maintenanceTick());
    await waitFor(() => seen.deltasSent === 3, 'the held round to stream');
    const ctx = (h.strategy as unknown as { lastStrategyCtx: Parameters<typeof h.strategy.assessNativeReview>[0] }).lastStrategyCtx;
    for (let i = 0; i < 3; i++) expect(await h.strategy.assessNativeReview(ctx)).toEqual({ due: false });
    resume();
    const printed = await tick;
    expect(seen).toEqual({ deltasSent: 3, clientClosed: false, serverEnded: true });
    expect(h.captures.length - sendsBefore).toBe(1);
    expect(passLines(printed)).toEqual([]);
    expect(h.strategy.getReviewedThroughSequence()).toBeGreaterThan(0);
  }, 60_000);
});
