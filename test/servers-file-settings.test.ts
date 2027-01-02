/** A server the recipe takes from mcpl-servers.json gets the settings that a server of the recipe's own gets (#901). */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import { Membrane, NativeFormatter } from '@animalabs/membrane';
import { handleCommand } from '../src/commands.js';
import {
  BUILD_SERVER_FIELDS, DEFAULT_CONFIG_PATH, FILE_SERVER_FIELDS, ignoredServerSettings, operatorServers,
  RECIPE_OVERRIDABLE_SERVER_FIELDS, RECIPE_OWN_SERVER_FIELDS,
} from '../src/mcpl-config.js';
import { mcpServerShape } from '../src/recipe-schema.js';
import { validateRecipe } from '../src/recipe.js';
import { buildMcplSnapshot } from '../src/web/panel-data.js';
import { ScriptedAdapter } from './presented-host.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'servers-file-'));
  dirs.push(dir);
  return dir;
};
const fileOf = (mcplServers: Record<string, unknown>): string => {
  const path = join(tempDir(), 'mcpl-servers.json');
  writeFileSync(path, JSON.stringify({ mcplServers }));
  return path;
};
const recipeOf = (mcpServers: Record<string, unknown>) =>
  validateRecipe({ name: 'servers-file', agent: { systemPrompt: 'x' }, mcpServers });
const merged = (recipe: Record<string, unknown>, file: Record<string, unknown>) => operatorServers(recipeOf(recipe), fileOf(file));
const ignored = (recipe: Record<string, unknown>, file: Record<string, unknown>) => ignoredServerSettings(recipeOf(recipe), fileOf(file));

/** A value and a second one for each setting that works from the file and from the recipe's entry. */
const SETTINGS: Record<string, readonly [unknown, unknown]> = {
  disabledCapabilities: [['contextHooks.*'], ['channels']],
  requestTimeoutMs: [500, 600],
  protocol: ['modern', 'legacy'],
  credentialRequired: [true, false],
  tokenTransport: ['header', 'query'],
  scopes: [{ notes: { whitelist: ['a'] } }, { notes: { blacklist: ['b'] } }],
  autofetch: [{ maxBytes: 10 }, { maxBytes: 20 }],
  url: ['wss://a.example/mcpl', 'wss://b.example/mcpl'],
  transport: ['websocket', 'http'],
  token: ['one', 'two'],
  access: ['docs', 'mail'],
};

describe('a server from mcpl-servers.json', () => {
  test('every setting a server takes is passed on, left out on purpose, or build metadata, and only one of them', () => {
    const lists = [...new Set([...FILE_SERVER_FIELDS, ...RECIPE_OVERRIDABLE_SERVER_FIELDS]), ...RECIPE_OWN_SERVER_FIELDS, ...BUILD_SERVER_FIELDS];
    expect(lists.sort()).toEqual(Object.keys(mcpServerShape).sort());
  });

  for (const [field, [inFile, inRecipe]] of Object.entries(SETTINGS)) {
    test(`takes ${field} from the file, and from the recipe's entry over it`, () => {
      const file = { s: { command: 'node', [field]: inFile } };
      expect(merged({ s: {} }, file)[0]![field]).toEqual(inFile);
      expect(merged({ s: { [field]: inRecipe } }, { s: { command: 'node' } })[0]![field]).toEqual(inRecipe);
      expect(merged({ s: { [field]: inRecipe } }, file)[0]![field]).toEqual(inRecipe);
    });
  }

  test('a url alone defines one', () => {
    expect(merged({ s: {} }, { s: { url: 'wss://a.example/mcpl' } })).toEqual([{ id: 's', url: 'wss://a.example/mcpl' }]);
  });

  test('a malformed setting stops the start, named in the file, with no text of the file printed', () => {
    const faults: Array<[Record<string, unknown>, string]> = [
      [{ disabledCapabilities: 'contextHooks.*' }, 'disabledCapabilities must be a list of strings, got a string.'],
      [{ requestTimeoutMs: -1 }, 'requestTimeoutMs must be a non-negative number (ms; 0 disables), got -1.'],
      [{ credentialRequired: 'true' }, 'credentialRequired must be true or false, got a string.'],
      [{ env: 'TOKEN=hunter2' }, 'env must be an object, got a string.'],
    ];
    for (const [setting, fault] of faults) {
      expect(() => merged({ s: {} }, { s: { command: 'node', ...setting } })).toThrow(new Error(`mcpl-servers.json: mcplServers.s.${fault}`));
    }
  });

  test('an entry the recipe does not name stops nothing and is not named', () => {
    const file = { s: { command: 'node' }, other: { command: 'node', toolHints: 'soon', allowHostCommands: true }, note: 'text' };
    expect(merged({ s: {} }, file).map((server) => server.id)).toEqual(['s']);
    expect(ignored({ s: {} }, file)).toBeUndefined();
  });

  test("the file's credential goes only to the url it was written for, and never outranks one from the recipe", () => {
    const file = { s: { url: 'wss://a.example/mcpl', token: 'file-token', access: 'docs' } };
    const credentials = (entry: Record<string, unknown>) => {
      const [server] = merged({ s: entry }, file);
      return [server!.token, server!.access, server!.tokenCommand];
    };
    expect(credentials({})).toEqual(['file-token', 'docs', undefined]);
    expect(credentials({ url: 'wss://a.example/mcpl' })).toEqual(['file-token', 'docs', undefined]);
    expect(credentials({ url: 'wss://b.example/mcpl' })).toEqual([undefined, undefined, undefined]);
    expect(credentials({ token: 'mine' })).toEqual(['mine', undefined, undefined]);
    expect(credentials({ access: 'mail' })).toEqual([undefined, 'mail', undefined]);
    expect(credentials({ url: 'wss://a.example/mcpl', tokenCommand: ['mint'] })).toEqual([undefined, undefined, ['mint']]);
    // A file entry with a credential and no url leaves the url to the recipe.
    expect(merged({ s: { url: 'wss://b.example/mcpl', transport: 'websocket' } }, { s: { command: 'node', token: 'file-token' } })[0]!.token).toBe('file-token');
    expect(ignored({ s: { token: 'mine' } }, file)).toContain('in mcpl-servers.json: "s" access.');
  });

  test('one line names what is still ignored, in the file and in the recipe, without the values', () => {
    const line = ignored(
      { a: { enabledCapabilities: ['channels'], env: { KEY: 'secret' } }, b: { command: 'other' }, own: { command: 'node', allowHostCommands: true }, fine: {} },
      {
        a: { command: 'node', allowHostCommands: true, tokenCommand: ['mint', 'secret'], disabledCapabilites: ['contextHooks'] },
        b: { command: 'node', id: 'b', credentialFiles: [], source: {} },
        fine: { command: 'node', requestTimeoutMs: 5 },
      },
    );
    expect(line).toBe('[mcpl] ignored settings of servers that mcpl-servers.json defines, '
      + 'in mcpl-servers.json: "a" allowHostCommands, tokenCommand, disabledCapabilites (did you mean disabledCapabilities?). '
      + 'And in the recipe: "a" env, enabledCapabilities; "b" command. README.md, "MCP servers", says what each file may set');
    expect(ignored({ fine: { requestTimeoutMs: 7 } }, { fine: { command: 'node' } })).toBeUndefined();
  });
});

describe('with agent-framework', () => {
  test('disabledCapabilities and requestTimeoutMs hold as on the recipe\'s own server, from the file and from the recipe', async () => {
    const dir = tempDir();
    // Adds a note to the prompt, and has a tool that never answers.
    writeFileSync(join(dir, 'server.mjs'), `
import { createInterface } from 'node:readline';
const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'initialize') reply(m.id, { protocolVersion: '2024-11-05', serverInfo: { name: 'notes', version: '1' },
    capabilities: { tools: {}, experimental: { mcpl: { version: '0.5',
      contextHooks: { beforeInference: { inject: { afterUser: true } } },
      featureSets: { notes: { description: 'adds a note', uses: ['contextHooks.beforeInference.inject.afterUser'] } } } } } });
  else if (m.method === 'tools/list') reply(m.id, { tools: [{ name: 'work', description: 'hangs', inputSchema: { type: 'object' } }] });
  else if (m.method === 'tools/call') return;
  else if (m.method === 'context/beforeInference') reply(m.id, { featureSet: 'notes', contextInjections: [
    { namespace: 'notes', position: 'afterUser', content: [{ type: 'text', text: 'NOTE FROM ' + process.argv[2] + '.' }] }] });
  else reply(m.id, {});
});`);
    const server = (id: string) => ({ command: process.execPath, args: [join(dir, 'server.mjs'), id] });
    const settings = { disabledCapabilities: ['contextHooks.*'], requestTimeoutMs: 300 };
    const recipe = { own: { ...server('own'), ...settings }, 'in-file': {}, 'in-recipe': settings, free: {} };
    const file = { 'in-file': { ...server('in-file'), ...settings }, 'in-recipe': server('in-recipe'), free: server('free') };
    const model = new ScriptedAdapter();
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store'),
      membrane: new Membrane(model, { formatter: new NativeFormatter() }),
      agents: [{ name: 'a', model: 'model-a', systemPrompt: 'x' }],
      modules: [],
      mcplServers: merged(recipe, file),
    } as never);
    try {
      framework.start();
      framework.nudgeAgent('a', 'probe');
      for (let i = 0; i < 500 && model.callsFor('a') === 0; i++) await Bun.sleep(20);
      const wire = model.wireOf('a').join();
      expect(['own', 'in-file', 'in-recipe', 'free'].filter((id) => wire.includes(`NOTE FROM ${id}.`))).toEqual(['free']);
      for (const id of ['own', 'in-file', 'in-recipe']) {
        const result = await framework.executeToolCall({ id, name: `mcpl--${id}--work`, input: {}, callerAgentName: 'a' } as never);
        expect({ id, result: JSON.stringify(result) }).toEqual({ id, result: expect.stringContaining('within 0.3 seconds') });
      }
    } finally {
      await framework.stop();
    }
  }, 30_000);

  test('the host\'s start names an ignored setting', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'mcpl-servers.json'), JSON.stringify({ mcplServers: { s: { command: 'true', allowHostCommands: true } } }));
    const recipe = join(dir, 'recipe.json');
    writeFileSync(recipe, JSON.stringify({
      name: 'start-line', agent: { name: 'agent', provider: 'mock', systemPrompt: 'mock' },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false }, mcpServers: { s: {} },
    }));
    const { ANTHROPIC_API_KEY: _key, ANTHROPIC_AUTH_TOKEN: _token, ...env } = process.env;
    const run = spawnSync(process.execPath, [resolve(import.meta.dir, '../src/index.ts'), recipe], {
      cwd: dir, input: '', encoding: 'utf-8', timeout: 40_000,
      env: { ...env, DATA_DIR: join(dir, 'data'), MCPL_AGENT_OVERLAY_FILE: join(dir, 'none.json') },
    });
    expect(run.stderr.split('\n').filter((line) => line.includes('ignored settings'))).toEqual([
      expect.stringContaining('in mcpl-servers.json: "s" allowHostCommands.'),
    ]);
  }, 60_000);
});

describe('a url server in the file', () => {
  const original = existsSync(DEFAULT_CONFIG_PATH) ? readFileSync(DEFAULT_CONFIG_PATH, 'utf-8') : null;
  afterEach(() => {
    if (original !== null) writeFileSync(DEFAULT_CONFIG_PATH, original);
    else if (existsSync(DEFAULT_CONFIG_PATH)) unlinkSync(DEFAULT_CONFIG_PATH);
  });
  const entry = { url: 'wss://me:pass@a.example/mcpl?token=secret', token: 't', tokenTransport: 'header', disabledTools: ['x'] };
  const app = { framework: {}, recipe: {} } as never;
  const say = (command: string) => handleCommand(command, app).lines.map((line) => line.text).join('\n');

  test('is listed by its url, without a credential in it, in /mcp list and in the Web UI', () => {
    writeFileSync(DEFAULT_CONFIG_PATH, JSON.stringify({ mcplServers: { net: entry } }));
    expect(say('/mcp list').split('\n')).toContain('  net: wss://a.example/mcpl');
    expect(buildMcplSnapshot(app).servers).toEqual([{ id: 'net', command: 'wss://a.example/mcpl' }]);
  });

  test('loses its url settings, which are named, when /mcp add gives it a command', () => {
    writeFileSync(DEFAULT_CONFIG_PATH, JSON.stringify({ mcplServers: { net: entry } }));
    expect(say('/mcp add net node server.js')).toContain('removed, since the server now runs a command: url, token, tokenTransport');
    expect(JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, 'utf-8')).mcplServers.net).toEqual({ command: 'node', args: ['server.js'], disabledTools: ['x'] });
  });
});
