/**
 * nativeReview.carryReasoning: the model's own reasoning goes on from round to round of one private Review. The real
 * framework, Chronicle and strategy; on both protocols the stock adapters write the requests, to a local server that answers
 * with scripted replies. What is checked is what was sent. No provider, credentials or network beyond 127.0.0.1.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { OpenAIResponsesAPIAdapter, type ContentBlock } from '@animalabs/membrane';
import { LoggingAnthropicAdapter } from '../src/logging-adapter.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/index.js';
import { replyWithReasoning, withoutReasoning } from '../extensions/bundle-memory/native-review.js';
import { digest } from '../extensions/bundle-memory/okfy.js';
import { clockedHost, closeHosts, gapFrom, prose, provenBundle, until, type V1Host, type V1HostOptions } from './fixtures/v1-host.js';

type Json = Record<string, any>;
type Protocol = 'anthropic' | 'openai-responses';
const PROTOCOLS: Protocol[] = ['anthropic', 'openai-responses'];
/** In every reasoning block of a Review's reply, whatever part of it: nothing the Host keeps or shows may hold it. */
const MARK = 'R3ASON1NG';
const SUFFIX_MARK = '[Memory Review: private pass]';

const servers: Array<{ stop(force?: boolean): unknown }> = [];
afterEach(async () => {
  await closeHosts();
  while (servers.length) servers.pop()!.stop(true);
});

const RECORD = 'Decided: the meeting is on Thursday.\nOpen: nothing.\nLast: thanks.';
/** One scripted reply. `reasoning`: the name of its reasoning, none without it. */
interface Say { text: string; reasoning?: string; cut?: boolean; refused?: string; input?: number; transformed?: (body: Json) => Json[] }
const lookup = (query: string, reasoning?: string): Say =>
  ({ text: JSON.stringify({ action: 'lookup', summary: `look for ${query}`, candidates: [query], queries: [{ text: query }], shows: ['notes/meetings'] }), ...(reasoning ? { reasoning } : {}) });
const done = (reasoning?: string): Say =>
  ({ text: JSON.stringify({ action: 'no_change', summary: 'covered already', candidates: [], handoff: RECORD }), ...(reasoning ? { reasoning } : {}) });
const NOTE = 'notes/meetings';
const update = (reasoning?: string): Say => ({ text: JSON.stringify({ action: 'plan', summary: 'one fact', candidates: ['meetings'], handoff: RECORD,
  updates: [{ path: NOTE, mode: 'update', baseSha256: digest(`Synthetic note ${NOTE}.`), content: 'The meeting moved to Thursday.' }] }), ...(reasoning ? { reasoning } : {}) });
const invalid = (reasoning?: string): Say => ({ text: 'no decision here', ...(reasoning ? { reasoning } : {}) });

/** The reasoning and text of a reply as each provider writes them, and as they must stand in the next request. */
function blocksOf(protocol: Protocol, say: Say): Json[] {
  const name = say.reasoning;
  if (protocol === 'anthropic') return [
    ...(name ? [{ type: 'thinking', thinking: '', signature: `c2ln${MARK}${name}==` }, { type: 'redacted_thinking', data: `cmVk${MARK}${name}==` }] : []),
    { type: 'text', text: say.text },
  ];
  return [
    ...(name ? [{ type: 'reasoning', id: `rs_${name}`, summary: [{ type: 'summary_text', text: `${MARK} summary ${name}` }], encrypted_content: `Z0FB${MARK}${name}==` }] : []),
    { type: 'message', id: `msg_${digest(say.text).slice(0, 8)}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: say.text, annotations: [] }] },
  ];
}
const events = (list: Json[]) => new Response(list.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });

function answer(protocol: Protocol, say: Say, body: Json): Response {
  if (say.refused) return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: `${say.refused} ${MARK}` } }, { status: 400 });
  const blocks = blocksOf(protocol, say);
  if (protocol === 'anthropic') {
    const usage = { input_tokens: say.input ?? 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 3, output_tokens: 7 };
    const head = { id: 'msg_x', type: 'message', role: 'assistant', model: body.model, stop_sequence: null };
    const stop_reason = say.cut ? 'max_tokens' : 'end_turn';
    if (!body.stream) return Response.json({ ...head, content: blocks, stop_reason, usage });
    const transformed = say.transformed?.(body);
    return events([
      { type: 'message_start', message: { ...head, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 }, ...(transformed ? { input_transformations: transformed } : {}) } },
      ...blocks.flatMap((block, index) => [
        { type: 'content_block_start', index, content_block: block.type === 'text' ? { type: 'text', text: '' } : block.type === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : block },
        ...(block.type === 'text' ? [{ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } }]
          : block.type === 'thinking' ? [{ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } }] : []),
        { type: 'content_block_stop', index },
      ]),
      { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 7 } }, { type: 'message_stop' },
    ]);
  }
  const usage = { input_tokens: say.input ?? 120, output_tokens: 7, input_tokens_details: { cached_tokens: 100 } };
  const status = say.cut ? { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } : { status: 'completed' };
  if (!body.stream) return Response.json({ id: 'resp', model: body.model, output: blocks, usage, ...status });
  return events([
    ...blocks.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: say.cut ? 'response.incomplete' : 'response.completed', response: { id: 'resp', model: body.model, output: [], usage, ...status } },
  ]);
}

/** The Host over the stock adapter of `protocol`, and every request as it left. */
async function wired(protocol: Protocol, carry: boolean | undefined, more: V1HostOptions = {}, codex = false) {
  const sent: Array<{ kind: 'stream' | 'review' | 'late'; body: Json; bytes: string }> = [];
  const says: Say[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const bytes = await req.text();
    const body = JSON.parse(bytes) as Json;
    const kind = bytes.includes(SUFFIX_MARK) ? 'review' : body.stream ? 'stream' : 'late';
    sent.push({ kind, body, bytes });
    // An ordinary call reports about what its request weighs, so that the automatic starts see it.
    if (kind === 'stream') return answer(protocol, { text: 'Acknowledged.', input: Math.round(bytes.length / 2.9) }, body);
    const next = says.shift();
    return next ? answer(protocol, next, body) : Response.json({ error: { type: 'api_error', message: 'no scripted reply' } }, { status: 400 });
  } });
  servers.push(server);
  const baseURL = server.url.toString().replace(/\/$/, '');
  const { h, clock } = await clockedHost({
    ...more,
    nativeReview: { v1EarlyStartPercent: undefined, v1EarlyIdleMs: undefined, v1Snapshot: undefined, cacheTtlMs: undefined, cacheTtlMarginMs: undefined,
      reviewCeilingTokens: 400_000, ...(carry === undefined ? {} : { carryReasoning: carry }), ...more.nativeReview },
    wire: {
      provider: codex ? 'openai-codex' : protocol, model: protocol === 'anthropic' ? 'claude-opus-5-5' : 'gpt-5.4',
      adapter: (log) => protocol === 'anthropic' ? new LoggingAnthropicAdapter({ apiKey: 'synthetic', baseURL }, log)
        : new LoggingProviderAdapter(new OpenAIResponsesAPIAdapter(codex
          ? { mode: 'subscription', credentials: () => ({ token: 'synthetic' }), baseURL } : { apiKey: 'synthetic', baseURL }), log),
      requests: (kind) => sent.filter((one) => one.kind === kind).map(({ body }) => ({ messages: body.messages ?? body.input })),
    },
  });
  return { h, clock, says, of: (kind: 'review' | 'late') => sent.filter((one) => one.kind === kind) };
}
/** The messages of a request in order, without cache markers. */
const items = (one: { body: Json }): Json[] =>
  JSON.parse(JSON.stringify(one.body.messages ?? one.body.input, (k, v) => (k === 'cache_control' ? undefined : v)));
/** What of `request` is the reply of `say`, as it must be sent back with its reasoning. */
const replyIn = (protocol: Protocol, say: Say): Json[] =>
  protocol === 'anthropic' ? [{ role: 'assistant', content: blocksOf(protocol, say) }] : blocksOf(protocol, say);
const plainIn = (protocol: Protocol, say: Say): Json[] => protocol === 'anthropic'
  ? [{ role: 'assistant', content: [{ type: 'text', text: say.text }] }]
  : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: say.text }] }];

/** Everything said on the console while `run` runs. */
async function printed(run: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const kept = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const key of ['log', 'warn', 'error', 'info'] as const) console[key] = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { await run(); } finally { Object.assign(console, kept); }
  return lines.join('\n');
}
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : [path];
});
/** Every place a Host keeps or shows something: its directory (Chronicle store, provider log, bundle), rows, state, timeline, notices, traces. */
function nowhere(h: V1Host, said: string, except: (path: string) => boolean = () => false): void {
  const inner = h.strategy as unknown as { state: unknown };
  const sinks: Record<string, string> = {
    console: said, rows: JSON.stringify(h.cm.getAllMessages()), state: JSON.stringify([inner.state, h.state()]), timeline: JSON.stringify(h.strategy.getV1Timeline()),
    notices: JSON.stringify(h.notices), traces: JSON.stringify(h.traces), writes: JSON.stringify(h.review.writes), assessment: JSON.stringify(h.strategy.getLastNativeAssessment()),
  };
  for (const [name, held] of Object.entries(sinks)) expect(held.includes(MARK), name).toBe(false);
  for (const path of files(h.dir)) if (!except(path)) expect(readFileSync(path).includes(MARK), path).toBe(false);
}

describe('config', () => {
  const resolve = (nativeReview: Json) => resolveBundleMemoryConfig({ bundlePath: '/nowhere', dnaSha256: 'a'.repeat(64), readBeforeWrite: { enabled: true },
    nativeReview: { enabled: true, ...nativeReview } }).nativeReview;
  test('a boolean, off by default', () => {
    expect(resolve({})).not.toHaveProperty('carryReasoning');
    expect(resolve({ carryReasoning: false })).toEqual(resolve({}));
    expect(resolve({ carryReasoning: true })).toEqual({ ...resolve({}), carryReasoning: true });
    for (const bad of ['yes', 1, null]) expect(() => resolve({ carryReasoning: bad })).toThrow('nativeReview.carryReasoning must be a boolean');
  });
});

describe('what of a reply can go back', () => {
  const signed = { type: 'thinking', thinking: '', signature: 's' } as ContentBlock;
  const said = { type: 'text', text: ' said \n' } as ContentBlock;
  test('its blocks as they are, or its text alone where some reasoning could not be sent back', () => {
    const redacted = { type: 'redacted_thinking', data: 'd' } as unknown as ContentBlock;
    expect(replyWithReasoning([signed, redacted, said])).toEqual([signed, redacted, said]);
    for (const content of [
      [said], [signed], [said, signed], [{ type: 'thinking', thinking: 'unsigned' }, said], [signed, { type: 'thinking', thinking: 'unsigned' }, said],
      [{ type: 'thinking', thinking: 't', rawItem: { type: 'reasoning', id: 'rs_1', summary: [] } }, said],
    ] as ContentBlock[][]) expect(replyWithReasoning(content)).toBeNull();
    expect(withoutReasoning({ participant: 'A', content: [signed, said] })).toEqual({ participant: 'A', content: [{ type: 'text', text: 'said' }] });
    const plain = { participant: 'A', content: [said] };
    expect(withoutReasoning(plain)).toBe(plain);
  });
});

for (const protocol of PROTOCOLS) describe(`${protocol}: the requests of a Review`, () => {
  const talk = async (h: V1Host) => { await h.turn('We meet on Mondays.'); await h.turn('Now on Thursdays.'); };

  test('each reply goes back with its reasoning, unchanged and in its place; a request only adds to the one before it; a correction and a write go on as before; nothing of it is kept or shown', async () => {
    const { h, says, of } = await wired(protocol, true);
    await talk(h);
    const script = [lookup('meetings', 'one'), invalid('two'), lookup('thursday'), update('four')];
    says.push(...script);
    let outcome: unknown;
    const said = await printed(async () => { outcome = await h.strategy.triggerMemoryReview(); });
    expect(outcome).toMatchObject({ ok: true, confirmedWrites: { notesUpdated: 1 } });
    const rounds = of('review').map(items);
    expect(rounds).toHaveLength(4);
    for (const [i, say] of script.slice(0, 3).entries()) {
      const [before, after] = [rounds[i]!, rounds[i + 1]!];
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.slice(before.length, -1)).toEqual(say.reasoning ? replyIn(protocol, say) : plainIn(protocol, say));
      expect(after.at(-1)!.role).toBe('user');
    }
    // Beside the messages, every round of the pass is the same request.
    const rest = of('review').map(({ body: { messages: _m, input: _i, ...other } }) => other);
    for (const other of rest) expect(other).toEqual(rest[0]!);
    if (protocol === 'openai-responses') expect(rest[0]).toMatchObject({ store: false, include: ['reasoning.encrypted_content'] });
    expect(said).toMatch(/ \[rounds=4 input=\d+ cached=400 cache-written=\d+ output=28 corrections=1 folds=0 reasoning-rounds=3 seconds=\d+\]/);
    nowhere(h, said);
    // The next ordinary turn and the next Review know nothing of it.
    await h.turn('Thanks.');
    says.push(done());
    expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: true });
    expect(of('review')).toHaveLength(5);
    expect(of('review').at(-1)!.bytes).not.toContain(MARK);
    expect(JSON.stringify(h.requests('stream'))).not.toContain(MARK);
  }, 60_000);

  test('off, or on with a model that returns no reasoning: the same bytes, each reply as its text alone', async () => {
    const run = async (carry: boolean | undefined, reasoning: boolean) => {
      const { h, says, of } = await wired(protocol, carry);
      await talk(h);
      const script = [lookup('meetings', reasoning ? 'one' : undefined), invalid(reasoning ? 'two' : undefined), done(reasoning ? 'three' : undefined)];
      says.push(...script);
      expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: true });
      const rounds = of('review');
      expect(items(rounds[1]!).slice(items(rounds[0]!).length, -1)).toEqual(plainIn(protocol, script[0]!));
      return rounds.map((one) => one.bytes);
    };
    const absent = await run(undefined, true);
    expect(absent).toHaveLength(3);
    expect(absent.join()).not.toContain(MARK);
    expect(await run(false, true)).toEqual(absent);
    expect(await run(true, false)).toEqual(absent);
  }, 60_000);

  test('the provider refuses the request that holds reasoning: it is sent once more without any, the Review carries none from there on, and the words of the refusal go nowhere', async () => {
    const { h, says, of } = await wired(protocol, true);
    await talk(h);
    says.push(lookup('meetings', 'one'), { text: '', refused: 'the encrypted content could not be verified:' }, lookup('thursday', 'two'), done('three'));
    let outcome: unknown;
    const said = await printed(async () => { outcome = await h.strategy.triggerMemoryReview(); });
    expect(outcome).toMatchObject({ ok: true });
    const [first, refused, again, last] = of('review');
    expect(of('review')).toHaveLength(4);
    expect(refused!.bytes).toContain(MARK);
    for (const one of [again!, last!]) expect(one.bytes).not.toContain(MARK);
    expect(items(again!).slice(items(first!).length, -1)).toEqual(plainIn(protocol, lookup('meetings')));
    expect(items(again!).at(-1)).toEqual(items(refused!).at(-1)!);
    expect(items(last!).slice(0, items(again!).length)).toEqual(items(again!));
    expect(said).toContain('the provider refused the request with the reasoning of earlier rounds');
    expect(h.notices.map((n) => n.kind)).toEqual([]);
    nowhere(h, said);
    // Without the option such a refusal ends the pass, as before.
    const off = await wired(protocol, false);
    await talk(off.h);
    off.says.push(lookup('meetings', 'one'), { text: '', refused: 'no' });
    expect(await off.h.strategy.triggerMemoryReview()).toMatchObject({ ok: false, nativeFailureCode: 'round-failed' });
    expect(off.of('review')).toHaveLength(2);
  }, 60_000);

  /** A window whose Reviews all failed, with a Gap Review to come. */
  async function gap(carry: boolean | undefined) {
    const w = await wired(protocol, carry, { nativeReview: { v1GapReview: true, v1GapReviewCeilingTokens: 90_000, v1CarryTurnsPercent: undefined } });
    for (let i = 1; i <= 5; i++) await w.h.turn(`T${i}: ${prose(4_000)}`);
    await gapFrom(w.h, w.clock, 'WAKE: ' + prose(55_000));
    provenBundle(w.h, w.h.strategy.getV1Gaps()[0]!);
    w.says.length = 0;
    return w;
  }
  test('a Gap Review, by its own requests: each reply with its reasoning in its place, a reply cut at the output limit as its text; off, as before', async () => {
    const off: string[] = [];
    for (const carry of [undefined, true]) {
      const { h, clock, says, of } = await gap(carry);
      says.push(lookup('meetings', 'one'), { ...lookup('cut', 'two'), text: '{"action":"lookup","quer', cut: true }, done('three'));
      const said = await printed(async () => { clock.now += 61_000; await h.tick(); });
      const rounds = of('late').map(items);
      expect(rounds).toHaveLength(3);
      expect(h.strategy.getV1LateReviewStatus().last).toMatchObject({ outcome: 'recorded' });
      expect(rounds[1]!.slice(0, rounds[0]!.length)).toEqual(rounds[0]!);
      expect(rounds[2]!.slice(0, rounds[1]!.length)).toEqual(rounds[1]!);
      expect(rounds[2]!.slice(rounds[1]!.length, -1)).toEqual(plainIn(protocol, { text: '{"action":"lookup","quer' }));
      expect(said).toMatch(/Gap Review .* \[rounds=3 .* corrections=1 folds=0/);
      const back = rounds[1]!.slice(rounds[0]!.length, -1);
      if (carry) {
        // complete() gives the text of a Responses reply without its item: the reasoning item is the provider's, the message after it plain.
        expect(back).toEqual(protocol === 'anthropic' ? replyIn(protocol, lookup('meetings', 'one'))
          : [blocksOf(protocol, lookup('meetings', 'one'))[0]!, ...plainIn(protocol, lookup('meetings'))]);
        // The provider log has always held the replies of a Gap Review whole (its requests are ordinary complete() calls).
        nowhere(h, said, (path) => path.endsWith('calls.jsonl'));
      } else {
        expect(readFileSync(join(h.dir, 'calls.jsonl'), 'utf8')).toContain(MARK);
        expect(back).toEqual(plainIn(protocol, lookup('meetings')));
        off.push(...of('late').map((one) => one.bytes));
        expect(off.join()).not.toContain(MARK);
      }
    }
  }, 120_000);
});

for (const protocol of PROTOCOLS) describe(`${protocol}: every start of a Review`, () => {
  /** The second of two requests holds the reply to the first with its reasoning, after all of the first. */
  const carried = (say: Say, first: { body: Json }, second: { body: Json }) => {
    const [before, after] = [items(first), items(second)];
    expect(after.slice(0, before.length)).toEqual(before);
    expect(JSON.stringify(after.slice(before.length, -1))).toBe(JSON.stringify(replyIn(protocol, say)));
  };
  test('a Pressure Review of a held message', async () => {
    const { h, clock, says, of } = await wired(protocol, true);
    await h.turn(`T1: ${prose(30_000)}`);
    says.push(lookup('meetings', 'one'), done('two'));
    h.push('WAITING: ' + prose(50_000));
    for (let i = 0; i < 40 && !h.sent('WAITING: '); i++) { await h.tick(); await Bun.sleep(10); clock.now += 61_000; }
    expect(h.sent('WAITING: ')).toBe(true);
    expect(of('review')).toHaveLength(2);
    carried(lookup('meetings', 'one'), of('review')[0]!, of('review')[1]!);
  }, 60_000);

  test('an Idle Review, and the background Pressure Review', async () => {
    for (const nativeReview of [{ v1IdleReview: { quietAfterMs: 7_200_000 } }, { cacheTtlMs: 3_600_000, cacheTtlMarginMs: 900_000, v1EarlyStartPercent: 30, v1EarlyIdleMs: 30_000, v1Snapshot: true }]) {
      const { h, clock, says, of } = await wired(protocol, true, { contextBudgetTokens: 200_000, nativeReview });
      await h.turn(`T1: ${prose('v1Snapshot' in nativeReview ? 125_000 : 1_000)}`);
      says.push(lookup('meetings', 'one'), done('two'));
      if (!('v1Snapshot' in nativeReview)) clock.now += 7_300_000;
      await h.tick();
      await until(() => h.strategy.getReviewedThroughSequence() > 0, 'the Review was not credited');
      carried(lookup('meetings', 'one'), of('review')[0]!, of('review')[1]!);
    }
  }, 60_000);

  test('the Timeline record written later: its rounds too, and a request refused with reasoning goes once more without it', async () => {
    for (const refused of [false, true]) {
      const { h, clock, says, of } = await wired(protocol, true, { nativeReview: { v1GapReview: true } });
      await h.turn('We meet on Mondays.');
      says.push({ text: JSON.stringify({ action: 'no_change', summary: 'no record', candidates: [] }) }, invalid('one'),
        ...(refused ? [{ text: '', refused: 'no' }] : []), { text: JSON.stringify({ handoff: RECORD }), reasoning: 'two' });
      expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: true });
      for (let i = 0; i < 20 && of('late').length < (refused ? 3 : 2); i++) { clock.now += 61_000; await h.tick(); }
      const late = of('late');
      expect(late).toHaveLength(refused ? 3 : 2);
      expect(late[0]!.bytes).toContain('Gap Review, record only.');
      const back = items(late[1]!).slice(items(late[0]!).length, -1);
      expect(back).toEqual(protocol === 'anthropic' ? replyIn(protocol, invalid('one')) : [blocksOf(protocol, invalid('one'))[0]!, ...plainIn(protocol, invalid())]);
      if (refused) {
        expect(late[2]!.bytes).not.toContain(MARK);
        expect(items(late[2]!).slice(items(late[0]!).length, -1)).toEqual(plainIn(protocol, invalid()));
      }
      expect(JSON.stringify(h.state())).toContain('the meeting is on Thursday');
      nowhere(h, '', (path) => path.endsWith('calls.jsonl'));
    }
  }, 60_000);
});

for (const protocol of PROTOCOLS) describe(`${protocol}: the room under the ceiling`, () => {
  const long = (query: string, reasoning: string): Say => {
    return { text: `${prose(7_000)}\n${lookup(query).text}`, reasoning };
  };
  const big = (say: Say, tokens: number): Say => ({ ...say, reasoning: say.reasoning + 'A'.repeat(tokens * (protocol === 'anthropic' ? 1.8 : 6)) });

  test('a fold takes the reasoning of the rounds it leaves too, the summary is written without any, and later rounds carry theirs again', async () => {
    const { h, says, of } = await wired(protocol, true, { nativeReview: { reviewCeilingTokens: 100_000, compaction: { triggerFraction: 0.15, keepRecentRounds: 1 } } });
    await h.turn('We meet on Mondays.');
    says.push(long('one', 'one'), long('two', 'two'), { text: 'SUMMARY-OF-ROUNDS' }, lookup('three', 'three'), done());
    let outcome: unknown;
    const said = await printed(async () => { outcome = await h.strategy.triggerMemoryReview(); });
    expect(outcome).toMatchObject({ ok: true, nativeCompactions: [{ roundsFolded: 1 }] });
    expect(said).toContain('folds=1 reasoning-rounds=2');
    const [, second, third, fourth] = of('review');
    expect(second!.bytes).toContain(MARK);
    expect(of('late')).toHaveLength(1);
    expect(of('late')[0]!.bytes).toContain('look for one');
    expect(of('late')[0]!.bytes).not.toContain(MARK);
    expect(third!.bytes).toContain('SUMMARY-OF-ROUNDS');
    expect(third!.bytes).toContain('look for two');
    expect(third!.bytes).not.toContain(MARK);
    expect(items(fourth!).slice(0, items(third!).length)).toEqual(items(third!));
    expect(items(fourth!).slice(items(third!).length, -1)).toEqual(replyIn(protocol, lookup('three', 'three')));
    nowhere(h, said);
  }, 60_000);

  test('where a fold is due and the room is taken by reasoning, only that goes: no round is folded', async () => {
    const { h, says, of } = await wired(protocol, true, { nativeReview: { reviewCeilingTokens: 100_000, compaction: { triggerFraction: 0.2, keepRecentRounds: 1 } } });
    await h.turn('We meet on Mondays.');
    says.push(big(lookup('one', 'one'), 20_000), lookup('two', 'two'), lookup('three', 'three'), done());
    const outcome = await h.strategy.triggerMemoryReview();
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome).not.toHaveProperty('nativeCompactions');
    expect(of('late')).toHaveLength(0);
    const [, second, third, fourth] = of('review');
    expect(second!.bytes).toContain(MARK);
    expect(third!.bytes).not.toContain(MARK);
    expect(third!.bytes).toContain('look for one');
    expect(items(fourth!).slice(items(third!).length, -1)).toEqual(replyIn(protocol, lookup('three', 'three')));
  }, 60_000);

  test('reasoning that leaves no room for what the reply asked for goes, and the answer is given; every request stays under the ceiling', async () => {
    for (const compaction of [{ enabled: false }, { enabled: true }]) {
      const { h, says, of } = await wired(protocol, true, { nativeReview: { reviewCeilingTokens: 60_000, compaction } });
      await h.turn('We meet on Mondays.');
      says.push(big(lookup('one', 'one'), 60_000), done());
      expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: true });
      const [, second] = of('review');
      expect(of('review')).toHaveLength(2);
      expect(second!.bytes).not.toContain(MARK);
      expect(second!.bytes).toContain(`Synthetic note ${NOTE}.`);
      expect(JSON.stringify(items(second!).at(-1))).not.toContain('notRead');
    }
  }, 60_000);
});

test('openai, by subscription: the reasoning items go back the same way', async () => {
  const { h, says, of } = await wired('openai-responses', true, {}, true);
  await h.turn('We meet on Mondays.');
  says.push(lookup('meetings', 'one'), done('two'));
  expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: true });
  const [first, second] = of('review').map(items);
  expect(second!.slice(0, first!.length)).toEqual(first!);
  expect(second!.slice(first!.length, -1)).toEqual(replyIn('openai-responses', lookup('meetings', 'one')));
  expect(of('review')[0]!.body).toMatchObject({ store: false, include: ['reasoning.encrypted_content'] });
}, 60_000);

describe('anthropic: reasoning the provider did not use', () => {
  const run = async (transformed: (body: Json) => Json[]) => {
    const { h, says } = await wired('anthropic', true);
    await h.turn('We meet on Mondays.');
    says.push(lookup('meetings', 'one'), { ...update('two'), transformed });
    return { h, outcome: await h.strategy.triggerMemoryReview() };
  };
  test('a block of the pass\'s own reply dropped, or let through after a failed check: the plan is written and credited', async () => {
    for (const type of ['thinking_dropped', 'thinking_mismatch_allowed']) {
      const { h, outcome } = await run((body) => {
        const at = body.messages.findIndex((m: Json) => m.role === 'assistant' && JSON.stringify(m).includes(MARK));
        return [{ type, reason: 'prefix_binding_mismatch', path: `messages.${at}.content.0` }];
      });
      expect(outcome).toMatchObject({ ok: true, confirmedWrites: { notesUpdated: 1 } });
      expect(h.strategy.getReviewedThroughSequence()).toBeGreaterThan(0);
    }
  }, 60_000);
});
