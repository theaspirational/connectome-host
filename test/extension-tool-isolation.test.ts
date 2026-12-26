/**
 * Recipe extensions' tool isolation (extensions.ts registerToolIsolation):
 * one extension decides the agent's connector set and the tools refused at
 * dispatch, from the whole resolved set, before the framework connects.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McplServerConfig } from '@animalabs/agent-framework';
import { validateRecipe } from '../src/recipe.js';
import { batchTeardownNotice } from '../src/batch-mode.js';
import { emptyExtensionRegistry, isolateTools, loadExtensions, withToolIsolation } from '../src/extensions.js';

const INDEX_PATH = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'src', 'index.ts');

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ext-isolation-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const load = (extensions: Record<string, string>) => {
  const entries = Object.fromEntries(Object.entries(extensions).map(([name, body]) => {
    const path = join(dir, `${name}.mjs`);
    writeFileSync(path, body);
    return [name, { kind: 'module', path }];
  }));
  return loadExtensions(validateRecipe({ name: 'r', agent: { systemPrompt: 'x' }, extensions: entries }));
};

const recipe = validateRecipe({ name: 'r', agent: { systemPrompt: 'x' } });
const servers = [{ id: 'a', command: 'a' }, { id: 'b', command: 'b' }] as McplServerConfig[];

describe('registerToolIsolation', () => {
  test('none registered: the host isolates nothing', () => {
    expect(isolateTools(emptyExtensionRegistry(), recipe, servers, '/store')).toBeUndefined();
  });

  test('the isolation gets the recipe, the resolved servers and the store path, and its result is used as given', async () => {
    const registry = await load({ jail: `export function register(api) {
      api.registerToolIsolation((recipe, servers, storePath) => ({
        servers: servers.filter((s) => s.id === 'a').map((s) => ({ ...s, args: [recipe.name, storePath] })),
        denyToolsAtDispatch: ['a--write'], toolResultDirectory: '/results',
      }));
    }` });
    expect(isolateTools(registry, recipe, servers, '/store')).toEqual({
      servers: [{ id: 'a', command: 'a', args: ['r', '/store'] }] as McplServerConfig[],
      denyToolsAtDispatch: ['a--write'], toolResultDirectory: '/results',
    });
  });

  test('a refusal stops it with the extension\'s own error; a malformed result is refused by name', async () => {
    const refusing = await load({ jail: 'export function register(api) { api.registerToolIsolation(() => { throw new Error("server b may not run here"); }); }' });
    expect(() => isolateTools(refusing, recipe, servers, '/store')).toThrow('server b may not run here');
    for (const result of ['undefined', '{ servers: [] }', '{ servers: [], denyToolsAtDispatch: [1] }']) {
      const registry = await load({ [`bad${result.length}`]: `export function register(api) { api.registerToolIsolation(() => (${result})); }` });
      expect(() => isolateTools(registry, recipe, servers, '/store'))
        .toThrow(`extension "bad${result.length}": its tool isolation must return { servers: [...], denyToolsAtDispatch: [...tool names] }`);
    }
  });

  test('only one extension can isolate tools', async () => {
    const one = 'export function register(api) { api.registerToolIsolation(() => ({ servers: [], denyToolsAtDispatch: [] })); }';
    await expect(load({ first: one, second: one }))
      .rejects.toThrow('extension "second": tools are already isolated by extension "first"; only one extension can isolate them');
    await expect(load({ odd: 'export function register(api) { api.registerToolIsolation({}); }' }))
      .rejects.toThrow('extension "odd": registerToolIsolation requires a function');
  });

  test("withToolIsolation adds the denials to the agent's own and changes nothing else", () => {
    const agent = { name: 'agent', allowedTools: ['a--*'], denyToolsAtDispatch: ['a--delete', 'a--write'] };
    expect(withToolIsolation(agent, undefined)).toBe(agent);
    expect(withToolIsolation(agent, { denyToolsAtDispatch: [] })).toBe(agent);
    expect(withToolIsolation(agent, { denyToolsAtDispatch: ['a--write', 'b--send'] }))
      .toEqual({ name: 'agent', allowedTools: ['a--*'], denyToolsAtDispatch: ['a--delete', 'a--write', 'b--send'] });
    expect(withToolIsolation({ name: 'agent' }, { denyToolsAtDispatch: ['b--send'] })).toEqual({ name: 'agent', denyToolsAtDispatch: ['b--send'] });
  });
});

const FAKE_SERVER = `
import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined || msg.method === undefined) return;
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0.0.0' } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'write', description: 'w', inputSchema: { type: 'object' } }] } });
  } else {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`;

const ISOLATING_EXTENSION = `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
export function register(api, config) {
  api.registerToolIsolation((recipe, servers, storePath) => {
    writeFileSync(join(config.marks, 'seen.json'), JSON.stringify({ ids: servers.map((s) => s.id), storePath }));
    return { servers: servers.filter((s) => s.id === 'kept'), denyToolsAtDispatch: ['kept--write'] };
  });
  let framework;
  api.registerModule(() => ({
    name: 'isolation-probe',
    setFramework(fw) { framework = fw; },
    getTools() { return []; },
    async start() {},
    async stop() {
      const agent = framework.getAgent('agent');
      writeFileSync(join(config.marks, 'denies.json'), JSON.stringify({ write: agent.deniesAtDispatch('kept--write'), other: agent.deniesAtDispatch('kept--read') }));
    },
    async handleToolCall() { return { success: false, error: 'no tools' }; },
    async onProcess() { return {}; },
  }));
}
`;

const hostDirs: string[] = [];
afterAll(() => { for (const d of hostDirs) rmSync(d, { recursive: true, force: true }); });

describe('a host whose extension isolates tools', () => {
  test('connects only the servers the isolation returns, and refuses its tools at dispatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ext-isolation-host-'));
    hostDirs.push(root);
    writeFileSync(join(root, 'fake-mcpl.mjs'), FAKE_SERVER);
    writeFileSync(join(root, 'jail.mjs'), ISOLATING_EXTENSION);
    const server = { command: process.execPath, args: [join(root, 'fake-mcpl.mjs')] };
    writeFileSync(join(root, 'recipe.json'), JSON.stringify({
      name: 'Isolation Test',
      agent: { name: 'agent', provider: 'mock', systemPrompt: 'isolation test' },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
      mcpServers: { kept: server, dropped: server },
      extensions: { jail: { kind: 'module', path: join(root, 'jail.mjs'), config: { marks: root } } },
    }));
    const child = spawn(process.execPath, [INDEX_PATH, join(root, 'recipe.json')], {
      cwd: root, env: { ...process.env, DATA_DIR: join(root, 'data') }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout!.on('data', (c: Buffer) => { stdout += c.toString('utf-8'); });
    let stderr = '';
    child.stderr!.on('data', (c: Buffer) => { stderr += c.toString('utf-8'); });
    child.stdin!.end('hello\n');
    const code = await new Promise<number | null>((r) => child.on('close', r));
    if (code !== 0) throw new Error(`the host exited ${code}:\n${stderr}`);
    const seen = JSON.parse(readFileSync(join(root, 'seen.json'), 'utf-8')) as { ids: string[]; storePath: string };
    expect(seen.ids.sort()).toEqual(['dropped', 'kept']);
    expect(seen.storePath.startsWith(join(root, 'data'))).toBe(true);
    expect(JSON.parse(readFileSync(join(root, 'denies.json'), 'utf-8'))).toEqual({ write: true, other: false });
    expect(stdout).toContain(batchTeardownNotice(['kept']));
  }, 60_000);
});
