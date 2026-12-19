/**
 * Recipe extensions' classes of ops alerts for the service home
 * (extensions.ts registerNoticeHomeClass, modules/notice-home-classes.ts):
 * the home tells an alert of a registered kind as its class says, and every
 * other alert as before.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleContext, ToolCall } from '@animalabs/agent-framework';
import type { NoticeHomeConfig } from '../src/notice-home-config.js';
import { NoticesModule } from '../src/modules/notices-module.js';
import { emptyExtensionRegistry, loadExtensions, type NoticeHomeClass } from '../src/extensions.js';
import { noticeHomeDetail } from '../src/modules/notice-home-classes.js';
import { validateRecipe } from '../src/recipe.js';

const binding: NoticeHomeConfig = { connector: 'zulip', logicalAgent: 'pilot', serverId: 'chat-ops',
  toolPrefix: 'mcpl--chat-ops', declaredRealm: 'https://example.invalid', stream: 'private-ops',
  statusTopic: 'agent status', incidentsTopic: 'agent incidents', trustMode: 'operator-attested-unverified', selfEchoPreflight: 'operator-attested' };
const CANARY = 'PRIVATE-CANARY-41c7';

const dirs: string[] = [];
const running: NoticesModule[] = [];
afterEach(async () => {
  for (const m of running.splice(0)) await m.stop();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** A quota producer's alerts: `quota-low` with a code and a number left. */
const quota: NoticeHomeClass = {
  classify({ data }) {
    if (typeof data?.left !== 'number' || !Number.isInteger(data.left)) return null;
    if (data.code === 'exhausted') return { name: 'quota-exhausted', mode: 'incident', identity: 'exhausted', detail: { left: data.left } };
    if (data.code === 'low') return { name: 'quota-low-warning', mode: 'incident', identity: 'low', detail: { left: data.left } };
    if (data.code === 'refilled') return { name: 'quota-refilled', mode: 'announcement', detail: { left: data.left } };
    return null;
  },
  clear({ data }) {
    return data?.only === 'low' ? { closes: ['low'] } : { closes: '*', detail: { reason: 'refilled' } };
  },
  covers(alert, incident) {
    return alert.kind === 'context-refusal' && incident.identity === 'exhausted' &&
      alert.data?.budget === (incident.detail as { left?: number } | undefined)?.left;
  },
  text({ phase, name, detail }) {
    const left = (detail as { left?: number } | undefined)?.left;
    if (phase === 'recovery-observed') return `**Cleared:** ${name}${(detail as { reason?: string } | undefined)?.reason ? ' (refilled)' : ''}.`;
    return `**${name}**\n\n**Left:** ${left ?? '?'}`;
  },
};

async function harness(classes: ReadonlyMap<string, NoticeHomeClass> = new Map([['quota-low', quota]])) {
  const dir = await mkdtemp(join(tmpdir(), 'notice-home-classes-'));
  dirs.push(dir);
  let t = 1_000;
  let listener: (event: Record<string, unknown>) => void = () => {};
  const calls: ToolCall[] = [];
  const ctx = { callTool: async (call: ToolCall) => {
    calls.push(call);
    return { success: true, data: [{ type: 'text', text: JSON.stringify({ result: 'success', id: calls.length }) }] };
  } } as unknown as ModuleContext;
  const framework = {
    onTrace: (fn: typeof listener) => { listener = fn; return () => { listener = () => {}; }; },
    listMcplServers: () => [{ id: binding.serverId, connected: true, toolPrefix: binding.toolPrefix,
      toolClasses: [{ tool: `${binding.toolPrefix}--send_message`, serverTool: 'send_message' }] }],
    getAllTools: () => [{ name: `${binding.toolPrefix}--send_message`, description: 'offline fake', inputSchema: { type: 'object', properties: {
      type: { type: 'string', enum: ['stream', 'private'] }, to: { type: 'string' }, topic: { type: 'string' }, content: { type: 'string' },
      attachments: { type: 'array', items: { type: 'object', properties: { data: { type: 'string' }, name: { type: 'string' }, mime_type: { type: 'string' } } } },
    } } }],
    healthSnapshot: () => ({ at: t, agents: [] }),
  };
  const module = new NoticesModule({ agentName: 'worker', home: binding, homeRuntime: { directory: dir, instanceId: 'instance-A', sendTimeoutMs: 1000 },
    homeClasses: classes, now: () => t });
  running.push(module);
  await module.start(ctx);
  module.setFramework(framework as never);
  await module.homeSettled();
  const alert = async (kind: string, data?: Record<string, unknown>, agentName = 'worker') => {
    listener({ type: 'ops:alert', kind, message: `producer text ${CANARY}`, agentName, timestamp: ++t, ...(data ? { data } : {}) });
    await module.homeSettled();
  };
  const content = (c: ToolCall) => (c.input as { content: string }).content;
  const observation = (c: ToolCall) => content(c).split('\n')[1]!.replace(/^\S+ /, '');
  const notice = (c: ToolCall) => {
    const lines = content(c).split('\n');
    return lines.slice(2, lines.findIndex(l => l.startsWith('event='))).join('\n').trim();
  };
  const journal = async () => JSON.parse(await readFile(join(dir, 'journal.json'), 'utf8'));
  return { dir, calls, alert, content, observation, notice, journal, posted: (from: number) => calls.slice(from) };
}

describe('a service home class', () => {
  test('an incident: its own name and text, repeats count on it, its clear closes it with the clear\'s text', async () => {
    const h = await harness();
    const start = h.calls.length;
    await h.alert('quota-low', { code: 'exhausted', left: 0, query: CANARY });
    const first = h.posted(start);
    expect(first.map(h.observation)).toEqual(['incident: quota-exhausted; subject=worker', 'status: status-change']);
    expect(h.notice(first[0]!)).toBe('**quota-exhausted**\n\n**Left:** 0');
    expect(h.content(first[1]!)).toMatch(/^Tracked incidents: \S+ quota-exhausted subject=worker$/m);
    await h.alert('quota-low', { code: 'exhausted', left: 0 });
    expect(h.calls.length).toBe(start + 2);
    const j = await h.journal();
    expect(j.records.find((r: { kind: string; phase: string }) => r.kind === 'quota-exhausted' && r.phase === 'incident'))
      .toMatchObject({ count: 2, detail: { left: 0 } });
    await h.alert('quota-low-clear');
    const cleared = h.posted(start + 2);
    expect(cleared.map(h.observation)).toEqual(['recovery-observed: quota-exhausted; subject=worker', 'status: status-change']);
    expect(h.notice(cleared[0]!)).toBe('**Cleared:** quota-exhausted (refilled).');
    expect((await h.journal()).active).toEqual([]);
    // A second clear with nothing tracked posts nothing.
    await h.alert('quota-low-clear');
    expect(h.calls.length).toBe(start + 4);
    expect(JSON.stringify(h.calls)).not.toContain(CANARY);
    expect(await readFile(join(h.dir, 'journal.json'), 'utf8')).not.toContain(CANARY);
  });

  test('identities are apart: a clear closes the ones it names, and an alert of the kind told as unknown', async () => {
    const h = await harness();
    await h.alert('quota-low', { code: 'exhausted', left: 0 });
    await h.alert('quota-low', { code: 'low', left: 5 });
    await h.alert('quota-low', { code: 'something-else' });
    expect((await h.journal()).active.map((a: { kind: string }) => a.kind)).toEqual(['quota-exhausted', 'quota-low-warning', 'unknown-alert-kind']);
    const before = h.calls.length;
    await h.alert('quota-low-clear', { only: 'low' });
    expect(h.posted(before).map(h.observation)).toEqual(['recovery-observed: quota-low-warning; subject=worker',
      'recovery-observed: unknown-alert-kind; subject=worker', 'status: status-change']);
    expect((await h.journal()).active.map((a: { kind: string }) => a.kind)).toEqual(['quota-exhausted']);
    // Another agent's incidents are not closed by this agent's clear.
    await h.alert('quota-low', { code: 'low', left: 3 }, 'other');
    await h.alert('quota-low-clear', {}, 'worker');
    const left = (await h.journal()).active;
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ kind: 'quota-low-warning', homeClass: { kind: 'quota-low', identity: 'low', detail: { left: 3 } } });
    expect(left[0].subject).toStartWith('unlisted-');
  });

  test('an announcement posts once per alert, never tracked, with no status', async () => {
    const h = await harness();
    const before = h.calls.length;
    await h.alert('quota-low', { code: 'refilled', left: 100 });
    await h.alert('quota-low', { code: 'refilled', left: 90 });
    expect(h.posted(before).map(h.observation)).toEqual(['incident: quota-refilled; subject=worker', 'incident: quota-refilled; subject=worker']);
    expect(h.posted(before).map(h.notice)).toEqual(['**quota-refilled**\n\n**Left:** 100', '**quota-refilled**\n\n**Left:** 90']);
    expect((await h.journal()).active).toEqual([]);
  });

  test('a raw alert named like a class is an ordinary unknown kind of its own identity', async () => {
    const h = await harness();
    await h.alert('quota-low', { code: 'exhausted', left: 0 });
    const before = h.calls.length;
    await h.alert('quota-exhausted');
    expect(h.observation(h.calls[before]!)).toBe('incident: unknown-alert-kind; subject=worker');
    expect(h.notice(h.calls[before]!)).toBe('');
    await h.alert('quota-exhausted-clear');
    expect((await h.journal()).active.map((a: { kind: string }) => a.kind)).toEqual(['quota-exhausted']);
  });

  test('an alert of another kind the tracked incident covers is not posted; others are', async () => {
    const h = await harness();
    await h.alert('quota-low', { code: 'exhausted', left: 7 });
    const before = h.calls.length;
    await h.alert('context-refusal', { budget: 7 });
    expect(h.calls.length).toBe(before);
    await h.alert('context-refusal', { budget: 8 });
    expect(h.posted(before).map(h.observation)).toEqual(['incident: context-refusal; subject=worker', 'status: status-change']);
  });

  test('a class that fails, or returns what the home can\'t keep, leaves the alert an unknown kind\'s, said on the console', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const broken: NoticeHomeClass = {
        classify: ({ data }) => {
          if (data?.mode === 'throw') throw new Error('classify failed');
          if (data?.mode === 'reserved') return { name: 'provider-wait', mode: 'incident' };
          if (data?.mode === 'function') return { name: 'quota-odd', mode: 'incident', detail: { at: new Date(0) } as never };
          return { name: 'quota-text', mode: 'announcement' };
        },
        text: () => { throw new Error('text failed'); },
      };
      const h = await harness(new Map([['quota-low', broken]]));
      const start = h.calls.length;
      for (const mode of ['throw', 'reserved', 'function']) await h.alert('quota-low', { mode });
      // Told as one alert of an unknown kind, which the later two count on.
      expect(h.posted(start).map(h.observation)).toEqual(['incident: unknown-alert-kind; subject=worker', 'status: status-change']);
      expect((await h.journal()).records.find((r: { kind: string }) => r.kind === 'unknown-alert-kind')).toMatchObject({ count: 3 });
      const before = h.calls.length;
      await h.alert('quota-low', { mode: 'text' });
      expect(h.notice(h.calls[before]!)).toBe('The notice for this record could not be built; see the host log.');
      const said = errors.mock.calls.map(c => String(c[0])).filter(l => l.includes('extension class'));
      expect(said).toEqual([
        '[notices:home] the extension class for ops alert kind "quota-low" failed in classify: classify failed',
        '[notices:home] the extension class for ops alert kind "quota-low" failed in classify: its name "provider-wait" is not a usable name',
        '[notices:home] the extension class for ops alert kind "quota-low" failed in classify: its detail is not plain JSON of at most 4 KiB',
        '[notices:home] the extension class for ops alert kind "quota-low" failed in text: text failed',
      ]);
      expect(JSON.stringify(h.calls)).not.toContain(CANARY);
    } finally {
      errors.mockRestore();
    }
  });

  test('without classes the home is as it was', async () => {
    const h = await harness(new Map());
    const before = h.calls.length;
    await h.alert('quota-low', { code: 'exhausted', left: 0 });
    expect(h.posted(before).map(h.observation)).toEqual(['incident: unknown-alert-kind; subject=worker', 'status: status-change']);
  });

  test('a detail is kept only as plain JSON of at most 4 KiB', () => {
    expect(noticeHomeDetail({ a: [1, 'x', null, true] })).toEqual({ a: [1, 'x', null, true] });
    expect(noticeHomeDetail({ a: undefined, b: 1 })).toEqual({ b: 1 });
    expect(noticeHomeDetail([undefined])).toBeUndefined();
    expect(noticeHomeDetail(NaN)).toBeUndefined();
    expect(noticeHomeDetail('x'.repeat(5000))).toBeUndefined();
    expect(noticeHomeDetail(new Map())).toBeUndefined();
  });
});

describe('registerNoticeHomeClass', () => {
  let dir: string;
  const load = (extensions: Record<string, string>) => {
    dir = mkdtempSync(join(tmpdir(), 'ext-notice-home-'));
    dirs.push(dir);
    const entries = Object.fromEntries(Object.entries(extensions).map(([name, body]) => {
      const path = join(dir, `${name}.mjs`);
      writeFileSync(path, body);
      return [name, { kind: 'module', path }];
    }));
    return loadExtensions(validateRecipe({ name: 'r', agent: { systemPrompt: 'x' }, extensions: entries }));
  };
  const cls = '{ classify: () => null, text: () => null }';

  test('an extension-free registry has none', () => {
    expect(emptyExtensionRegistry().noticeHomeClasses.size).toBe(0);
  });

  test('collects classes by kind; refuses a clear kind, the home\'s own kinds, a class without functions and a second class for a kind', async () => {
    const registry = await load({ q: `export function register(api) { api.registerNoticeHomeClass("quota-low", ${cls}); }` });
    expect([...registry.noticeHomeClasses.keys()]).toEqual(['quota-low']);
    await expect(load({ a: `export function register(api) { api.registerNoticeHomeClass("quota-low-clear", ${cls}); }` }))
      .rejects.toThrow('extension "a": registerNoticeHomeClass requires an ops alert kind that doesn\'t end in "-clear", got "quota-low-clear"');
    await expect(load({ b: `export function register(api) { api.registerNoticeHomeClass("provider-wait", ${cls}); }` }))
      .rejects.toThrow('extension "b": registerNoticeHomeClass("provider-wait"): the service home tells that kind itself');
    await expect(load({ c: 'export function register(api) { api.registerNoticeHomeClass("k", { classify: () => null }); }' }))
      .rejects.toThrow('extension "c": registerNoticeHomeClass("k") requires a class with classify and text functions');
    const twice = `export function register(api) { api.registerNoticeHomeClass("k", ${cls}); }`;
    await expect(load({ one: twice, two: twice }))
      .rejects.toThrow('extension "two": a service home class for ops alert kind "k" is already registered');
  });
});
