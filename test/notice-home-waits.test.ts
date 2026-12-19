// The service home's provider-wait notices (notice-home.ts with
// notice-home-waits.ts): told from the framework's own listing
// (providerWaitSnapshot), never from the provider's words.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleContext, ToolCall } from '@animalabs/agent-framework';
import type { NoticeHomeConfig } from '../src/notice-home-config.js';
import { NoticesModule } from '../src/modules/notices-module.js';
import { readWaits, statedReason } from '../src/modules/notice-home-waits.js';

const binding: NoticeHomeConfig = { connector: 'zulip', logicalAgent: 'pilot', serverId: 'chat-ops',
  toolPrefix: 'mcpl--chat-ops', declaredRealm: 'https://example.invalid', stream: 'private-ops',
  statusTopic: 'agent status', incidentsTopic: 'agent incidents', trustMode: 'operator-attested-unverified', selfEchoPreflight: 'operator-attested' };
const SECRET = 'PROVIDER-WORDS-5d1e';
const MODEL = 'claude-opus-5-5';
const HOUR = 60 * 60_000;
const NOW = Date.parse('2026-12-01T08:00:00.000Z');

const dirs: string[] = [];
const running: NoticesModule[] = [];
afterEach(async () => {
  for (const m of running.splice(0)) await m.stop();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

type Row = { agent: string; model: string; until: string | null; reason: string; setAt: string };
const row = (until: number | null, model = MODEL, agent = 'worker', setAt = NOW): Row =>
  ({ agent, model, until: until === null ? null : new Date(until).toISOString(), reason: `429 ${SECRET}`, setAt: new Date(setAt).toISOString() });
/** The framework's own alert wording (agent-framework recordProviderWait). */
const alertMessage = (until: number | null, model = MODEL) =>
  `provider wait on ${model} holds ${until === null ? 'until an operator releases it (the stated wait cannot be represented as an instant)'
    : `until ${new Date(until).toISOString()}`} (rate_limit HTTP 429, retry-after 345600000ms: ${SECRET}); ` +
  'if the provider did not mean that, release it with release-provider-wait';

async function harness(options: { dir?: string; listing?: () => unknown; withListing?: boolean } = {}) {
  const dir = options.dir ?? await mkdtemp(join(tmpdir(), 'notice-home-waits-'));
  if (!options.dir) dirs.push(dir);
  let t = NOW;
  let listener: (event: Record<string, unknown>) => void = () => {};
  const calls: ToolCall[] = [];
  const h = { waits: [] as Row[], listing: options.listing };
  const ctx = { callTool: async (call: ToolCall) => {
    calls.push(call);
    return { success: true, data: [{ type: 'text', text: JSON.stringify({ result: 'success', id: calls.length }) }] };
  } } as unknown as ModuleContext;
  const framework: Record<string, unknown> = {
    onTrace: (fn: typeof listener) => { listener = fn; return () => { listener = () => {}; }; },
    listMcplServers: () => [{ id: binding.serverId, connected: true, toolPrefix: binding.toolPrefix,
      toolClasses: [{ tool: `${binding.toolPrefix}--send_message`, serverTool: 'send_message' }] }],
    getAllTools: () => [{ name: `${binding.toolPrefix}--send_message`, description: 'offline fake', inputSchema: { type: 'object', properties: {
      type: { type: 'string', enum: ['stream', 'private'] }, to: { type: 'string' }, topic: { type: 'string' }, content: { type: 'string' },
      attachments: { type: 'array', items: { type: 'object', properties: { data: { type: 'string' }, name: { type: 'string' }, mime_type: { type: 'string' } } } },
    } } }],
    healthSnapshot: () => ({ at: t, agents: [{ name: 'worker', status: 'idle', providerAdmission: { primaryActive: false } }] }),
  };
  if (options.withListing !== false) {
    framework.providerWaitSnapshot = (agent?: string) => h.listing ? h.listing()
      : h.waits.filter(w => agent === undefined || w.agent === agent || w.agent === '*').map(w => ({ ...w }));
  }
  const module = new NoticesModule({ agentName: 'worker', home: binding, homeRuntime: { directory: dir, instanceId: 'instance-A', sendTimeoutMs: 1000 },
    now: () => t });
  running.push(module);
  await module.start(ctx);
  const set = (rows: Row[]) => { h.waits = rows; };
  const start = async (rows: Row[] = []) => {
    set(rows);
    module.setFramework(framework as never);
    await module.homeSettled();
  };
  const emit = async (event: Record<string, unknown>) => {
    listener({ agentName: 'worker', timestamp: ++t, ...event });
    await module.homeSettled();
  };
  const content = (c: ToolCall) => (c.input as { content: string }).content;
  const topic = (c: ToolCall) => (c.input as { topic: string }).topic;
  /** A record's fixed text: the paragraphs between the observation line and the `event=` line. */
  const notice = (c: ToolCall) => {
    const lines = content(c).split('\n');
    return lines.slice(2, lines.findIndex(l => l.startsWith('event='))).join('\n').trim();
  };
  const observation = (c: ToolCall) => content(c).split('\n')[1]!.replace(/^\S+ /, '');
  const journal = async () => JSON.parse(await readFile(join(dir, 'journal.json'), 'utf8'));
  return { dir, calls, set, start, emit, content, topic, notice, observation, journal, h,
    advance: (ms: number) => { t += ms; } };
}

describe('provider waits in the service home', () => {
  test('a long wait an alert names gets one fixed notice from the listing, not a second bare one', async () => {
    const h = await harness();
    await h.start();
    const startup = h.calls.length;
    const until = NOW + 96 * HOUR;
    h.set([row(until)]);
    await h.emit({ type: 'ops:alert', kind: 'provider-wait', message: alertMessage(until), data: { model: MODEL, until: new Date(until).toISOString() } });
    const posted = h.calls.slice(startup);
    expect(posted.map(h.topic)).toEqual(['agent incidents', 'agent status']);
    expect(h.observation(posted[0]!)).toBe('incident: provider-wait; subject=worker');
    expect(h.notice(posted[0]!)).toBe(`**Waiting on \`${MODEL}\`** — rate limit (HTTP 429) until 2026-12-05 08:00 UTC\n\n` +
      '**Impact:** No calls to this model while the wait is in effect.');
    expect(h.content(posted[1]!)).toMatch(/^Tracked incidents: \S+ provider-wait subject=worker$/m);
    const j = await h.journal();
    expect(j.waits).toEqual([expect.objectContaining({ model: MODEL, until, setAt: NOW,
      reason: { type: 'rate_limit', status: 429, retryAfterMs: 345600000 } })]);
    expect(j.records.filter((r: { kind: string }) => r.kind === 'provider-wait')).toHaveLength(1);
    expect(JSON.stringify(h.calls)).not.toContain(SECRET);
    expect(JSON.stringify(j)).not.toContain(SECRET);
  });

  test('a changed deadline is one update under the same incident; a release seen at the turn\'s end clears it', async () => {
    const h = await harness();
    const until = NOW + 96 * HOUR;
    await h.start([row(until)]);
    // Announced at startup: a recorded wait still binds, and the framework does not alert on it again.
    expect(h.calls.map(h.observation)).toEqual(['incident: provider-wait; subject=worker', 'status: startup-observation']);
    expect(h.notice(h.calls[0]!)).toContain('Check failures.log for the reason.');
    const incident = (await h.journal()).waits[0].incidentId;

    const later = until + 24 * HOUR;
    h.set([row(later, MODEL, 'worker', NOW + 1000)]);
    const before = h.calls.length;
    await h.emit({ type: 'inference:turn_ended' });
    expect(h.calls.slice(before).map(h.observation)).toEqual(['incident-update: provider-wait; subject=worker']);
    expect(h.notice(h.calls[before]!)).toContain(`**Wait updated for \`${MODEL}\`** — until 2026-12-06 08:00 UTC`);
    expect(h.notice(h.calls[before]!)).toContain('**Previous deadline:** 2026-12-05 08:00 UTC');
    expect((await h.journal()).waits[0].incidentId).toBe(incident);

    h.set([]);
    const cleared = h.calls.length;
    await h.emit({ type: 'inference:turn_ended' });
    const posted = h.calls.slice(cleared);
    expect(posted.map(h.observation)).toEqual(['recovery-observed: provider-wait; subject=worker', 'status: status-change']);
    expect(h.notice(posted[0]!)).toBe(`**Wait cleared** for \`${MODEL}\`. The next call has not been checked yet.\n\n` +
      '**Why:** The wait was released before its deadline (2026-12-06 08:00 UTC). The provider may set a new wait on the next call.');
    expect(h.content(posted[1]!)).toContain('Tracked incidents: none');
    expect((await h.journal()).waits).toEqual([]);
  });

  test('a short wait is pacing: not announced unless an alert names it; its deadline passing is said so', async () => {
    const h = await harness();
    await h.start();
    h.set([row(NOW + 60_000)]);
    const before = h.calls.length;
    await h.emit({ type: 'inference:turn_ended' });
    expect(h.calls.length).toBe(before);
    await h.emit({ type: 'ops:alert', kind: 'provider-wait', message: alertMessage(NOW + 60_000), data: { model: MODEL, until: new Date(NOW + 60_000).toISOString() } });
    expect(h.calls.slice(before).map(h.observation)).toEqual(['incident: provider-wait; subject=worker', 'status: status-change']);
    h.set([]);
    h.advance(2 * 60_000);
    const cleared = h.calls.length;
    await h.emit({ type: 'inference:completed' });
    expect(h.notice(h.calls[cleared]!)).toContain('**Why:** The deadline passed (2026-12-01 08:01 UTC).');
  });

  test('an unreadable listing concludes nothing: the alert is told bare, and a turn end closes it only once nothing is listed', async () => {
    const h = await harness({ listing: () => 'not a list' });
    await h.start();
    const before = h.calls.length;
    await h.emit({ type: 'ops:alert', kind: 'provider-wait', message: alertMessage(null), data: { model: MODEL, until: null } });
    expect(h.calls.slice(before).map(h.observation)).toEqual(['incident: provider-wait; subject=worker', 'status: status-change']);
    expect(h.notice(h.calls[before]!)).toBe('');
    await h.emit({ type: 'inference:turn_ended' });
    expect((await h.journal()).active).toHaveLength(1);
    h.h.listing = undefined;
    await h.emit({ type: 'inference:turn_ended' });
    expect(h.calls.slice(-2).map(h.observation)).toEqual(['recovery-observed: provider-wait; subject=worker', 'status: status-change']);
    expect(JSON.stringify(h.calls)).not.toContain(SECRET);
  });

  test('without the framework\'s listing a provider wait is the bare alert it was', async () => {
    const h = await harness({ withListing: false });
    await h.start();
    const before = h.calls.length;
    await h.emit({ type: 'ops:alert', kind: 'provider-wait', message: alertMessage(NOW + 96 * HOUR), data: { model: MODEL, until: null } });
    expect(h.calls.slice(before).map(h.observation)).toEqual(['incident: provider-wait; subject=worker', 'status: status-change']);
    expect(h.notice(h.calls[before]!)).toBe('');
    expect((await h.journal()).waits).toBeUndefined();
  });

  test('a restart announces a wait still listed with the reason the earlier journal kept', async () => {
    const first = await harness();
    const until = NOW + 96 * HOUR;
    await first.start();
    first.set([row(until)]);
    await first.emit({ type: 'ops:alert', kind: 'provider-wait', message: alertMessage(until), data: { model: MODEL, until: new Date(until).toISOString() } });
    await running.pop()!.stop();
    const second = await harness({ dir: first.dir });
    await second.start([row(until)]);
    expect(second.calls.map(second.observation)).toEqual(['incident: provider-wait; subject=worker', 'status: startup-observation']);
    expect(second.notice(second.calls[0]!)).toContain('rate limit (HTTP 429) until 2026-12-05 08:00 UTC');
  });

  // The fork's bundle-memory host wrote version 3 journals with the same wait shape and keys: a host started over
  // one keeps its waits as restart hints. Any other version's waits are not read.
  for (const [version, hinted] of [[3, true], [2, false]] as const) {
    test(`a restart over a version ${version} journal ${hinted ? 'keeps' : 'does not take'} its waits as hints`, async () => {
      const first = await harness();
      const until = NOW + 96 * HOUR;
      await first.start();
      first.set([row(until)]);
      await first.emit({ type: 'ops:alert', kind: 'provider-wait', message: alertMessage(until), data: { model: MODEL, until: new Date(until).toISOString() } });
      await running.pop()!.stop();
      const old = await first.journal();
      expect(old.waits).toHaveLength(1);
      await writeFile(join(first.dir, 'journal.json'), JSON.stringify({ ...old, version }));
      const second = await harness({ dir: first.dir });
      await second.start([row(until)]);
      const reason = 'rate limit (HTTP 429) until 2026-12-05 08:00 UTC';
      if (hinted) {
        expect(second.calls.map(second.observation)).toEqual(['incident: provider-wait; subject=worker', 'status: startup-observation']);
        expect(second.notice(second.calls[0]!)).toContain(reason);
      } else {
        expect(second.calls.map(c => second.notice(c)).join('\n')).not.toContain(reason);
      }
    });
  }
});

describe('the listing and the alert, read', () => {
  test('rows of other agents are left out; the unreadable-records hold is every model; any bad row is unknown', () => {
    const rows = [row(NOW + HOUR), row(NOW + HOUR, MODEL, 'other'), row(null, 'model with space'),
      { agent: '*', model: '*', until: null, reason: SECRET, setAt: new Date(NOW).toISOString() }];
    expect(readWaits(rows, 'worker')).toEqual({ waits: [expect.objectContaining({ model: MODEL, until: NOW + HOUR, setAt: NOW })],
      unnamed: 1, everyModel: true });
    expect(readWaits([{ ...row(NOW), until: 'later' }], 'worker')).toBeNull();
    expect(readWaits({}, 'worker')).toBeNull();
  });

  test('the reason is read from the framework\'s own wording only', () => {
    expect(statedReason(alertMessage(NOW), MODEL)).toEqual({ type: 'rate_limit', status: 429, retryAfterMs: 345600000 });
    expect(statedReason(alertMessage(null), MODEL)).toEqual({ type: 'rate_limit', status: 429, retryAfterMs: 345600000 });
    expect(statedReason(`something else ${SECRET}`, MODEL)).toBeNull();
    expect(statedReason(alertMessage(NOW), 'another-model')).toBeNull();
  });
});
