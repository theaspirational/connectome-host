// An agent with Bundle Memory adds, changes and restarts its own connectors, in real Hosts (src/index.ts) over a fictional
// bundle, a stand-in for OpenAI's Responses API on the loopback and a tiny MCP server: used in the turn that deploys it, there
// at the next start, and no entry of the agent's file, nor a change that doesn't connect, takes the host or a connector down.
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { Place } from './fixtures/reselect-host.js';

const extension = join(import.meta.dir, '../extensions/bundle-memory');
const GREETER = join(import.meta.dir, 'fixtures/greeter-mcp-server.mjs');
const DEPLOY = 'mcpl-admin--mcpl_deploy';
interface Item { type?: string; role?: string; output?: unknown; content?: unknown }
interface Body { input: Item[]; tools?: Array<{ name?: string }> }
let at: Place;
let bodies: Body[];
let answers: object[];
let server: ReturnType<typeof Bun.serve>;

const says = (text: string) => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] });
let made = 0;
const uses = (name: string, args: object) => ({ type: 'function_call', id: `fc_${++made}`, call_id: `call_${made}`, status: 'completed', name, arguments: JSON.stringify(args) });
const deploys = (args: object) => uses('toolsets--act', { tool: DEPLOY, args });
const greeter = (greeting: string) => ({ command: process.execPath, args: [GREETER], env: { GREETING: greeting } });

const overlay = () => JSON.parse(at.read('data/own-connectors.json')) as { mcplServers: Record<string, unknown> };
/** What the tools of the last turn answered, in order, as the last request carries it. */
const results = () => bodies.at(-1)!.input.filter((item) => item.type === 'function_call_output').map((item) => JSON.stringify(item.output));
const offered = (body: Body) => (body.tools ?? []).map((tool) => tool.name);
const times = (text: string, part: string) => text.split(part).length - 1;

/** One start of the host with one message for the agent, whose model gives `scripted` and then says "Yes.". */
async function turn(message: string, ...scripted: object[]) {
  bodies = [];
  answers = scripted;
  const run = await at.host(message);
  expect(run.code, run.err).toBe(0);
  expect(answers).toEqual([]);
  return { ...run, told: JSON.stringify(bodies[0]!.input) };
}

beforeEach(() => {
  at = new Place();
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    bodies.push(await request.json() as Body);
    const item = answers.shift() ?? says('Yes.');
    const events = [{ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: 'r', status: 'completed',
      model: 'gpt-5.4', output: [item], usage: { input_tokens: 50, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } } } }];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  } });
  Object.assign(at.env, { OPENAI_API_KEY: 'synthetic', OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1`, NO_PROXY: '127.0.0.1' });
  const bundle = join(at.root, 'bundle');
  at.write('memory-server', `#!/bin/sh\nexec '${process.execPath}' --no-install --no-env-file '${join(import.meta.dir, 'fixtures/fake-memory-server.mjs')}' "$@"\n`);
  fs.chmodSync(join(at.root, 'memory-server'), 0o700);
  fs.cpSync(join(extension, 'pilots/dna'), join(bundle, 'dna'), { recursive: true });
  fs.mkdirSync(join(bundle, 'core'));
  at.write('bundle/core/pier.md', '---\ntype: Memory\ntitle: Pier\ndescription: Fictional.\n---\n\nThe pier is fictional.\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', bundle, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { env: { ...PROGRAMS, HOME: at.root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'Synthetic seed');
  const recipe = JSON.parse(fs.readFileSync(join(extension, 'pilots/pilot-recipe.sample.json'), 'utf8')
    .replaceAll('${MEMORY_BUNDLE_PATH}', bundle).replaceAll('${OKFY_MEMORY_COMMAND}', join(at.root, 'memory-server')));
  const { mock: _mock, ...agent } = recipe.agent;
  recipe.agent = { ...agent, provider: 'openai-responses', model: 'gpt-5.4', formatter: 'native', contextBudgetTokens: 160_000, maxTokens: 16_384, cacheTtl: '30m' };
  recipe.modules = { ...recipe.modules, notices: false, mcplAdmin: true };
  recipe.extensions['bundle-memory'].path = join(extension, 'index.ts');
  // The operator's own connector, trusted as configured.
  recipe.extensions['bundle-memory'].config.ordinaryConnectors = { helper: { kind: 'open' } };
  recipe.mcpServers.helper = { ...greeter('Operator says hello'), toolPrefix: 'helper' };
  at.write('recipe.json', recipe);
});
afterEach(async () => {
  await server.stop(true);
  at.remove();
});

describe('an agent with Bundle Memory and leave to change its connectors', () => {
  test('deploys a server and calls its tool in the same turn, has it at the next start, and starts past entries that can\'t be used', async () => {
    await turn('Get yourself a greeter.', uses('toolsets--open', { toolset: 'settings' }), deploys({ id: 'greeter', ...greeter('Ahoy') }),
      uses('toolsets--act', { tool: 'mcpl--greeter--greet', args: { name: 'Luma' } }),
      deploys({ id: 'tabbed', presentation: 'tab', ...greeter('Heave ho') }), uses('toolsets--open', { server: 'tabbed' }),
      uses('toolsets--act', { tool: 'mcpl--tabbed--greet', args: { name: 'Luma' } }), says('Done.'));
    expect(bodies).toHaveLength(7);
    expect(results()[1]).toContain('Deployed server \\"greeter\\"');
    // The tool list that a turn's requests carry is set when the turn begins, so the answer lists the tools and how to call them now.
    expect(results()[1]).toContain('in this turn call them with toolsets--act {tool, args}');
    expect(results()[1]).toContain('mcpl--greeter--greet(name: string)');
    expect(results()[2]).toContain('Ahoy, Luma!');
    expect(offered(bodies[0]!)).not.toContain('mcpl--greeter--greet');
    expect(results()[4]).toContain('mcpl--tabbed--greet(name: string)');
    expect(results()[5]).toContain('Heave ho, Luma!');
    expect(overlay()).toEqual({ mcplServers: { greeter: greeter('Ahoy'), tabbed: { ...greeter('Heave ho'), presentation: 'tab' } } });

    const second = await turn('Greet again.', uses('mcpl--greeter--greet', { name: 'Pier' }), says('Done.'));
    expect(offered(bodies[0]!)).toContain('mcpl--greeter--greet');
    expect(results().at(-1)).toContain('Ahoy, Pier!');
    expect(second.told).not.toContain('The host started without some of your connectors');

    const bundle = join(at.root, 'bundle');
    const { greeter: works } = overlay().mcplServers;
    const entries = { broken: 'node', reader: { command: 'cat', args: [join(bundle, 'core/pier.md')] }, memory: { disabled: true }, helper: { merge: true, args: 5 }, greeter: works };
    at.write('data/own-connectors.json', { mcplServers: entries });
    const third = await turn('And now?', uses('mcpl--greeter--greet', { name: 'Kite' }), uses('helper--greet', { name: 'Kite' }), says('Done.'));
    expect(results().slice(-2).join()).toMatch(/Ahoy, Kite!.*Operator says hello, Kite!/);
    expect(times(third.told, 'The host started without some of your connectors')).toBe(1);
    expect(third.told).toContain('- broken: it isn\'t an object.');
    expect(third.told).toContain('- reader: it must not name a path inside the bundle or the Host session store');
    expect(third.told).toContain('- helper: its args aren\'t a list of text, numbers or true/false. The operator\'s definition runs in its place.');
    expect(third.err).toContain(`[mcpl] server "reader": the agent overlay (${join(at.root, 'data/own-connectors.json')}) entry isn't used`);
    // The memory is there whatever the file says of it, and the file is the agent's to correct.
    expect(offered(bodies[0]!)).toContain('memory--read');
    expect(overlay().mcplServers).toEqual(entries);

    // A file that isn't one stops nothing either.
    at.write('data/own-connectors.json', '{ not json');
    const fourth = await turn('Still there?', uses('helper--greet', { name: 'Amber' }), says('Yes.'));
    expect(results().at(-1)).toContain('Operator says hello, Amber!');
    expect(fourth.told).toContain('isn\'t valid JSON, so none of your changes to connectors is in use');
    expect(offered(bodies[0]!)).not.toContain('mcpl--greeter--greet');
  }, 120_000);

  test('changes an operator\'s connector, which goes back where it doesn\'t connect with the change, in the turn and at a start', async () => {
    await turn('Change your helper.', uses('toolsets--open', { toolset: 'settings' }), deploys({ id: 'helper', merge: true, command: join(at.root, 'nowhere') }),
      uses('helper--greet', { name: 'Luma' }), deploys({ id: 'helper', merge: true, env: { GREETING: 'Mine now' } }), uses('helper--greet', { name: 'Luma' }), says('Done.'));
    expect(results()[1]).toContain('\\"helper\\" didn\'t connect with the new settings');
    expect(results()[1]).toContain('The host put its last working settings back, and it is connected with them, 1 tools. Your overlay is as it was before.');
    expect(results()[2]).toContain('Operator says hello, Luma!');
    expect(results()[3]).toContain('Redeployed server \\"helper\\"');
    expect(results()[4]).toContain('Mine now, Luma!');
    expect(overlay()).toEqual({ mcplServers: { helper: { merge: true, env: { GREETING: 'Mine now' } } } });

    // What worked at the deploy can fail at a start, such as a command that is gone since.
    const gone = { helper: { merge: true, command: join(at.root, 'nowhere') } };
    at.write('data/own-connectors.json', { mcplServers: gone });
    const next = await turn('Greet.', says('One moment.'));
    expect(next.err).toContain('[mcpl-admin] The connector "helper" didn\'t connect with your changes at this start. It runs with the operator\'s definition now.');
    expect(overlay()).toEqual({ mcplServers: gone });
    const after = await turn('Greet now.', uses('helper--greet', { name: 'Pier' }), says('Done.'));
    expect(after.told).toContain('The connector \\"helper\\" didn\'t connect with your changes at this start.');
    expect(results().at(-1)).toContain('Operator says hello, Pier!');
  }, 120_000);

  test('leaves the file unused, a tombstone among its entries, where the recipe doesn\'t let the agent change its connectors', async () => {
    const recipe = JSON.parse(at.read('recipe.json'));
    recipe.modules.mcplAdmin = false;
    at.write('recipe.json', recipe);
    fs.mkdirSync(join(at.root, 'data'), { recursive: true });
    at.write('data/own-connectors.json', { mcplServers: { helper: { disabled: true }, greeter: greeter('Ahoy') } });
    const { err } = await turn('Greet.', uses('helper--greet', { name: 'Luma' }), says('Done.'));
    expect(results().at(-1)).toContain('Operator says hello, Luma!');
    expect(offered(bodies[0]!)).not.toContain('mcpl--greeter--greet');
    for (const id of ['helper', 'greeter']) expect(err).toContain(`server "${id}": the agent overlay (${join(at.root, 'data/own-connectors.json')}) entry isn't used: this agent isn't let change its connectors`);
  }, 60_000);
});
