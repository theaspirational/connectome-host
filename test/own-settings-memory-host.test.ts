// An agent with Bundle Memory, no workspace and no shell changes its own settings, in real Hosts (src/index.ts) over a
// fictional bundle and a stand-in for OpenAI's Responses API on the loopback: the tool's call, the next start with the new
// values in the extension's config, an effort that the provider refuses, and an extension that can't load with a value.
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { Place } from './fixtures/reselect-host.js';

const extension = join(import.meta.dir, '../extensions/bundle-memory');
const REVIEW = 'extensions.bundle-memory.config.nativeReview';
interface Body { input: unknown[]; reasoning?: { effort?: string } }
let at: Place;
let bodies: Body[];
let answers: Array<object | 'refuse'>;
let server: ReturnType<typeof Bun.serve>;

const own = () => JSON.parse(at.read('data/own-settings/own.json')) as Record<string, unknown>;
const says = (text: string) => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] });
let made = 0;
const uses = (name: string, args: object) => ({ type: 'function_call', id: `fc_${++made}`, call_id: `call_${made}`, status: 'completed', name, arguments: JSON.stringify(args) });
const calls = (args: object) => uses('toolsets--act', { tool: 'settings--own', args });

beforeEach(() => {
  at = new Place();
  bodies = [];
  answers = [];
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    bodies.push(await request.json() as Body);
    const item = answers.shift() ?? says('Yes.');
    if (item === 'refuse') return Response.json({ error: { message: 'Unsupported value.', type: 'invalid_request_error', code: 'unsupported_value' } }, { status: 400 });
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
  // The extension, with its config said at each load.
  at.write('extension.ts', `import { register as real } from ${JSON.stringify(join(extension, 'index.ts'))};
export function register(api, config) {
  const { carryReasoning, v1PressureStartPercent } = config.nativeReview;
  console.log('LOADED ' + JSON.stringify([carryReasoning, v1PressureStartPercent]));
  if (process.env.FAILS_WITH === String(v1PressureStartPercent)) throw new Error('a synthetic fault');
  return real(api, config);
}\n`);
  const recipe = JSON.parse(fs.readFileSync(join(extension, 'pilots/pilot-recipe.sample.json'), 'utf8')
    .replaceAll('${MEMORY_BUNDLE_PATH}', bundle).replaceAll('${OKFY_MEMORY_COMMAND}', join(at.root, 'memory-server')));
  const { mock: _mock, ...agent } = recipe.agent;
  recipe.agent = { ...agent, provider: 'openai-responses', model: 'gpt-5.4', formatter: 'native', contextBudgetTokens: 160_000, maxTokens: 16_384, cacheTtl: '30m',
    responses: { reasoningEffort: 'high' } };
  recipe.ownSettings = 'all';
  recipe.modules.notices = false;
  recipe.extensions['bundle-memory'].path = join(at.root, 'extension.ts');
  recipe.extensions['bundle-memory'].config.nativeReview = { enabled: true, v1Window: true, v1AutoStart: true, reviewCeilingTokens: 1_000_000, carryReasoning: false,
    cacheTtlMs: 1_800_000, cacheTtlMarginMs: 300_000, v1EarlyStartPercent: 50, v1EarlyIdleMs: 60_000, v1PressureStartPercent: 60, v1Snapshot: true };
  at.write('recipe.json', recipe);
});
afterEach(async () => {
  await server.stop(true);
  at.remove();
});

describe('an agent with Bundle Memory, without a workspace or a shell', () => {
  test('sets its own settings with settings--own, has them at the next start, and is not locked out by an effort that its model refuses', async () => {
    const set = { 'agent.responses.reasoningEffort': 'max', [`${REVIEW}.carryReasoning`]: true, [`${REVIEW}.v1PressureStartPercent`]: 70 };
    answers = [uses('toolsets--open', { toolset: 'settings' }), calls({ set: { [`${REVIEW}.v1PressureStartPercent`]: 97 } }), calls({ set }), says('Set.')];
    const first = await at.host('Set your settings.');
    expect(first.code, first.err).toBe(0);
    expect(own()).toEqual(set);
    const results = JSON.stringify(bodies.at(-1)!.input);
    expect(results).toContain('Nothing was changed.');
    expect(results).toContain('97% of the conversation, 155200 tokens, is not below the hold');
    expect(results).toContain('from the next start of the host; in force now: 60, the recipe\'s');
    expect(first.out).toContain('LOADED [false,60]');
    expect(first.out).not.toContain('LOADED [true,70]');
    expect(bodies.every((body) => body.reasoning?.effort === 'high')).toBe(true);

    bodies = [];
    answers = ['refuse', says('Still here.')];
    const second = await at.host('Are you there?');
    expect(second.code, second.err).toBe(0);
    expect(second.out).toContain('LOADED [true,70]');
    expect(second.out).toContain(`[own-settings] ${REVIEW}.v1PressureStartPercent is 70 from the resident's file; the recipe's own value is 60.`);
    expect(bodies.map((body) => body.reasoning?.effort)).toEqual(['max', 'high']);
    expect(second.err).toContain('[own-settings] The provider refused a request with the reasoning effort max');
    expect(own()).toEqual({ [`${REVIEW}.carryReasoning`]: true, [`${REVIEW}.v1PressureStartPercent`]: 70 });

    bodies = [];
    const third = await at.host('And now?');
    expect(third.code, third.err).toBe(0);
    expect(bodies.map((body) => body.reasoning?.effort)).toEqual(['high']);
    const told = JSON.stringify(bodies[0]!.input);
    expect(told).toContain('Still here.');
    expect(told).toContain('The provider refused a request with the reasoning effort max');
  }, 90_000);

  test('starts with the operator\'s config, and says why, where the extension can\'t load with a value of the agent\'s', async () => {
    fs.mkdirSync(join(at.data, 'own-settings'), { recursive: true });
    at.write('data/own-settings/own.json', { [`${REVIEW}.v1PressureStartPercent`]: 70, 'agent.timezone': 'Europe/Berlin' });
    at.env.FAILS_WITH = '70';
    const { code, out, err } = await at.host('Are you there?');
    expect(code, err).toBe(0);
    expect(out).toContain(`[own-settings] ${REVIEW}.v1PressureStartPercent in the resident's file is not used: the recipe fails a check with it: ` +
      'The extension does not load with it: extension "bundle-memory"');
    expect(out).toContain('a synthetic fault');
    expect(out).toContain('[own-settings] agent.timezone is "Europe/Berlin" from the resident\'s file');
    expect(bodies).toHaveLength(1);
    expect(JSON.stringify(bodies[0]!.input)).toContain('v1PressureStartPercent` is not used');
  }, 90_000);
});
