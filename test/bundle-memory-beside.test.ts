// What an agent may have beside Bundle Memory, and how the memory tells its owner from the other agents of the Host.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { markRequestOrigin, type RequestOrigin } from '@animalabs/agent-framework';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { isolateMemoryTools } from '../extensions/bundle-memory/dispatch.js';
import { MemoryForkStrategy } from '../extensions/bundle-memory/fork-strategy.js';
import { BundleMemoryModule } from '../extensions/bundle-memory/module.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-beside-')));
  for (const dir of ['memory/.git', 'data/sessions/one', 'files']) mkdirSync(join(root, dir), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const isolate = (modules: Record<string, unknown>, rest: Record<string, unknown> = {}) => {
  const memory = join(root, 'memory');
  return isolateMemoryTools({ agent: { strategy: { type: 'bundle-memory' } }, extensions: { 'bundle-memory': {} }, modules: { workspace: false, ...modules }, ...rest } as never,
    [{ id: 'memory', toolPrefix: 'memory', command: join(root, 'okfy-mcp'), args: ['serve', memory],
      enabledTools: ['okfy_show', 'okfy_query', 'okfy_write', 'okfy_overview'] }], memory, join(root, 'data/sessions/one'));
};

describe('what the recipe may have beside this memory', () => {
  test('every module and tool of the Host that leaves the memory its own, and the memory stays closed to be written', () => {
    const all = { subagents: { maxDepth: 2 }, lessons: true, retrieval: { model: 'm' }, fleet: true, identity: true, fetch: { model: 'm' }, history: true, wake: true,
      channelMode: true, activity: true, notices: true, subscriptionGc: true, mcplAdmin: true, selfRestart: true, heartbeat: { defaults: { intervalSeconds: 3600 } },
      ttsRelay: { url: 'ws://localhost:1', token: 't' }, instructions: { position: 'afterUser', path: 'files/AGENTS.md' }, workspace: { mounts: [{ name: 'files', path: join(root, 'files') }] } };
    const on = isolate(all, { codeExecution: { enabled: true }, subconscious: { enabled: true, reader: 'forks', model: 'm', voice: 'v' } });
    expect(on.denyToolsAtDispatch).toEqual(['memory--okfy_write']);
    expect(() => isolate({}, { subconscious: { enabled: true, reader: 'persistent', systemPrompt: 'p' } })).not.toThrow();
  });

  test('what it does not go with is refused with the reason, and with what to do where there is something', () => {
    const refused: [Record<string, unknown>, string, Record<string, unknown>?][] = [
      [{ setup: true }, 'modules.setup: it is the talk that makes a new agent'],
      [{ selfUpdate: true }, 'modules.selfUpdate: what installed this agent updates it'],
      [{ heartbeat: { statePath: join(root, 'memory/x.json') } }, "modules.heartbeat.statePath: reminders are kept in the agent's own data directory"],
      [{ heartbeat: { importFrom: {} } }, 'modules.heartbeat.importFrom'],
      [{ instructions: true }, 'modules.instructions needs "position": "afterUser"'],
      [{ instructions: { position: 'system' } }, 'modules.instructions needs "position": "afterUser"'],
      [{ retrieval: true }, 'modules.retrieval recalls lessons and needs modules.lessons'],
      [{}, 'conversations: a fork of the agent for each channel ends when its channel is quiet', { conversations: {} }],
      [{}, 'agent.toolPresentation is not supported', { agent: { strategy: { type: 'bundle-memory' }, toolPresentation: {} } }],
    ];
    for (const [modules, why, rest] of refused) expect(() => isolate(modules, rest), why).toThrow(why);
    expect(() => isolate({ setup: false, selfUpdate: false, instructions: false, retrieval: false })).not.toThrow();
  });
});

const record = (name: string, kind: string, from?: string, spawnedBy = from) =>
  ({ name, kind, relationships: { spawnedBy, observes: [], messagePeers: [] }, ...(from ? { inherit: { from, mode: 'copy' } } : {}) });

/** A coordinator over the sample memory, and its module in a Host that has these agents. */
function memory() {
  const sample = new URL('../extensions/bundle-memory/pilots/', import.meta.url), bundlePath = join(root, 'memory');
  cpSync(new URL('dna/', sample), join(bundlePath, 'dna'), { recursive: true });
  const recipe = JSON.parse(readFileSync(new URL('pilot-recipe.sample.json', sample), 'utf8'));
  const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({ ...recipe.extensions['bundle-memory'].config, bundlePath }));
  const dna = coordinator.refreshAndVerifyDna();
  if (!dna.ok) throw new Error('no DNA');
  const core = coordinator.loadDiskCore(dna.text);
  coordinator.installActiveCore(core, dna.sha256);
  coordinator.setActiveGeneration({ ...coordinator.getActiveGeneration(), coreSha256: core.sha256 });
  const agents = [record('Agent', 'resident'), record('spawn-1', 'worker', undefined, 'Agent'), record('fork-1', 'task-fork', 'Agent'),
    record('fork-2', 'task-fork', 'fork-1'), record('fork-of-worker', 'task-fork', 'spawn-1'), record('reader/1', 'subconscious-fork', 'Agent'), record('Subconscious', 'subconscious', undefined, 'Agent')];
  const status = { quiesced: false, activeTurns: 0, activeTurnAgents: [] as string[], parkedAdmissions: 0, gatedRequests: 0, drained: true };
  const alerts: string[] = [];
  const framework = { getAllAgents: () => agents, getAgent: () => null, getHostModeStatus: () => status, getAgentRecord: (name: string) => agents.find(a => a.name === name) ?? null,
    notifyOps: (kind: string) => { alerts.push(kind); } };
  const module = new BundleMemoryModule(coordinator, undefined, undefined, 'Agent');
  module.setFramework(framework as never);
  return { coordinator, module, status, alerts, pack: coordinator.gatherPack() };
}

describe('the owner of the memory and the other agents', () => {
  test('a request of the owner carries the exact pack; another agent and a side call go without it; a fork needs the same DNA', () => {
    const { coordinator, pack, alerts } = memory();
    const sent = (system: string, origin?: RequestOrigin) => () =>
      coordinator.guardRequest({ system }, origin ? markRequestOrigin({ messages: [] }, origin) as never : undefined);
    const agent = (name: string): RequestOrigin => ({ kind: 'agent', agent: name });
    // Whoever is not named is held to the owner's rule.
    for (const origin of [undefined, agent('Agent'), { kind: 'side', by: 'context', agent: 'Agent' }, { kind: 'side', by: 'server:chat' }] as const) {
      expect(sent(pack, origin)).not.toThrow();
      expect(sent('You are a helper.', origin)).toThrow('Verified memory pack missing');
      expect(sent(`${pack}\nmore`, origin)).toThrow('Incorrect memory generation');
    }
    alerts.length = 0;
    for (const origin of [agent('spawn-1'), agent('Subconscious'), agent('fork-of-worker'), { kind: 'side', by: 'retrieval' }, { kind: 'side', by: 'context', agent: 'spawn-1' }] as const) {
      expect(sent('You are a helper.', origin)).not.toThrow();
    }
    for (const name of ['fork-1', 'fork-2', 'reader/1']) {
      expect(sent(pack, agent(name))).not.toThrow();
      expect(sent(`Of its own.\n${pack}`, agent(name))).not.toThrow();
      expect(sent('You are a helper.', agent(name)), name).toThrow('formatted request of a fork');
    }
    expect(alerts).toEqual([]);
  });

  test('a fork is told the pack, a worker is not, and neither takes the memory over', async () => {
    const { coordinator, module, pack } = memory();
    const told = async (name: string) => (await module.gatherContext(name)).map(i => (i.content as { text: string }[])[0]!.text);
    for (const name of ['fork-1', 'fork-2', 'reader/1', 'Agent']) expect(await told(name), name).toEqual([pack]);
    for (const name of ['spawn-1', 'fork-of-worker', 'Subconscious', 'nobody']) expect(await told(name), name).toEqual([]);
    expect(coordinator.getAgentName()).toBe('Agent');
  });

  test('the timeline is read by an agent of this Host and by nobody else', async () => {
    const { module } = memory();
    const answer = async (callerAgentName?: string) => (await module.handleToolCall({ id: 'x', name: 'timeline', input: {}, callerAgentName } as never)).error;
    Object.assign(module['coordinator'].config.nativeReview, { v1TimelineTool: true });
    for (const name of ['Agent', 'spawn-1', 'fork-1']) expect(await answer(name), name).toBe('timeline: there is no timeline to read now');
    for (const name of ['nobody', undefined]) expect(await answer(name)).toBe('timeline: only an agent of this Host can read the timeline');
  });

  test("a subagent at work holds up nothing of the owner's memory, and the owner's own turn does", () => {
    const { coordinator, status } = memory();
    Object.assign(status, { activeTurns: 1, activeTurnAgents: ['spawn-1'], drained: false });
    expect([coordinator.isTurnActiveOrParked(), coordinator.isWakeWaiting()]).toEqual([false, false]);
    Object.assign(status, { activeTurns: 2, activeTurnAgents: ['Agent', 'spawn-1'] });
    expect([coordinator.isTurnActiveOrParked(), coordinator.isWakeWaiting()]).toEqual([true, true]);
    Object.assign(status, { activeTurns: 0, activeTurnAgents: [], parkedAdmissions: 1 });
    expect([coordinator.isTurnActiveOrParked(), coordinator.isWakeWaiting()]).toEqual([true, true]);
  });
});

test("a reader fork has the agent's window as it stood, with the notes that open it, and what it adds", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ id: String(i), sequence: i * 10, participant: i % 2 ? 'Agent' : 'user', content: [{ type: 'text', text: `row ${i}` }] }));
  const store = { getAll: () => rows, estimateTokens: () => 10 };
  const note = { index: 0, participant: 'user', content: [{ type: 'text', text: 'what came before' }] };
  const read = (maxTokens: number) => new MemoryForkStrategy({ anchor: 30, opening: [note] as never }).select(store as never, {} as never, { maxTokens, reserveForResponse: 0 })
    .map(({ index, content }) => `${index} ${(content[0] as { text: string }).text}`);
  expect(read(1000)).toEqual(['0 what came before', '1 row 3', '2 row 4', '3 row 5', '4 row 6', '5 row 7']);
  expect(read(36)).toEqual(['0 what came before', '1 row 5', '2 row 6', '3 row 7']);
});
