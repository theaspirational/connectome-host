// Where the agent's memory tools stand among the tools of a request, now that no memory server is behind them
// (memory-tools.ts, module.ts): exactly where the server's tools stood, so that an update leaves the provider's cache of
// the conversation as it is, and with none of the framework's own tools gone. No provider, network or OKFy.
import './bundle-memory-host.js';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework, type McplServerConfig } from '@animalabs/agent-framework';
import { Membrane, MockAdapter } from '@animalabs/membrane';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { isolateMemoryTools } from '../extensions/bundle-memory/dispatch.js';
import { BundleMemoryModule } from '../extensions/bundle-memory/module.js';
import { ordinaryTool } from '../extensions/bundle-memory/notes-scope.js';
import { V1_TIMELINE_TOOL } from '../extensions/bundle-memory/timeline-read.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';

let root: string;
let bundle: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-tools-')));
  bundle = join(root, 'bundle');
  execFileSync('git', ['init', '-q', bundle]);
  writeFileSync(join(root, 'other.ts'), `import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'o', version: '0' } }
    : { tools: [{ name: 'ping', description: 'Ping.', inputSchema: { type: 'object', properties: {} } }] };
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
}`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const recipe = { agent: { strategy: { type: 'bundle-memory' } }, extensions: { 'bundle-memory': {} }, modules: { workspace: false } } as never;
const memory = (): McplServerConfig => ({ id: 'memory', toolPrefix: 'memory', command: join(root, 'no-okfy'), args: ['serve', bundle],
  enabledTools: ['okfy_overview', 'okfy_write', 'okfy_show', 'okfy_query', 'okfy_history'] });
const MEMORY = ['search', 'read', 'overview'];

/** The tools of a framework made as the Host makes it (src/index.ts), whose OKFy cannot even be started. */
async function offered(others: McplServerConfig[], timelineTool = false) {
  const isolated = isolateMemoryTools(recipe, [memory(), ...others], bundle, join(root, 'store'),
    Object.fromEntries(others.map(({ id }) => [id, { kind: 'open' as const }])), true);
  const config = resolveBundleMemoryConfig({ bundlePath: bundle, dnaSha256: 'a'.repeat(64),
    ...(timelineTool ? { readBeforeWrite: { enabled: true }, nativeReview: { enabled: true, v1Window: true, v1AutoStart: true, v1Handoff: true, v1Timeline: true, v1TimelineTool: true } } : {}) });
  const module = new BundleMemoryModule(new BundleMemoryCoordinator(config), undefined, () => isolated.reads);
  const framework = await AgentFramework.create({ storePath: join(root, `store-${others.length}`), membrane: new Membrane(new MockAdapter()),
    agents: [{ name: 'a', model: 'mock', systemPrompt: '' }], modules: [module], mcplServers: isolated.servers,
    ...(isolated.servers.length === 0 ? { channelTools: true } : {}) });
  try {
    module.setFramework(framework);
    const tools = framework.getAllTools();
    await Bun.sleep(0);
    return tools;
  } finally {
    await framework.stop();
  }
}

test('they follow the framework\'s meta-tools and precede every other server\'s, in the order OKFy lists them', async () => {
  const tools = await offered([{ id: 'other', toolPrefix: 'other', command: process.execPath, args: [join(root, 'other.ts')] }]);
  const names = tools.map(tool => tool.name);
  const at = names.indexOf('memory--search');
  expect(names.slice(at - 1, at + 5)).toEqual(['toolsets--close', ...MEMORY.map(name => `memory--${name}`), 'other--ping', 'channel_list']);
  // No other of the server's, whatever the recipe enables.
  expect(names.filter(name => name.startsWith('memory--'))).toHaveLength(3);
  expect(names.filter(name => name.includes('okfy'))).toEqual([]);
  expect(JSON.stringify(tools.slice(at, at + 3))).toBe(JSON.stringify(['okfy_query', 'okfy_show', 'okfy_overview'].map((name, i) => ({ ...ordinaryTool({ name }, true), name: `memory--${MEMORY[i]}` }))));
});

test('an agent with no other server keeps the tools that the framework offers beside one', async () => {
  const names = (await offered([])).map(tool => tool.name);
  const at = names.indexOf('memory--search');
  expect(names.slice(at - 1, at + 4)).toEqual(['toolsets--close', ...MEMORY.map(name => `memory--${name}`), 'channel_list']);
  expect(names).toEqual(expect.arrayContaining(['think', 'journal', 'skip_reply', 'drafts']));
});

test('the timeline stands behind them, under their name', async () => {
  const tools = await offered([], true);
  const names = tools.map(tool => tool.name);
  const at = names.indexOf('memory--search');
  expect(names.slice(at - 1, at + 5)).toEqual(['toolsets--close', ...MEMORY.map(name => `memory--${name}`), 'memory--timeline', 'channel_list']);
  expect(names.filter(name => name.includes('timeline'))).toEqual(['memory--timeline']);
  expect(tools[at + 3]).toEqual({ ...V1_TIMELINE_TOOL, name: 'memory--timeline' });
  expect(tools[at]!.description).toContain('use memory--timeline');
});
