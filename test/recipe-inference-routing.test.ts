import { describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRecipe } from '../src/recipe.js';

const INDEX_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.ts');

const RECIPE = {
  name: 'Inference Routing Test',
  agent: { name: 'commander', provider: 'anthropic', model: 'claude-sonnet-4-5-20250929', systemPrompt: 'You are a test.' },
  modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
};

const FEATURE_SETS = ['memory.extract', 'memory.recall', 'summary'];

/**
 * An MCPL server that, once connected, asks for one inference per feature set and writes the answers to answers.json.
 * It also makes one malformed request, without messages, whose answer it ignores.
 */
const SERVER = `
import { createInterface } from 'node:readline';
import { renameSync, writeFileSync } from 'node:fs';
const sets = ${JSON.stringify(FEATURE_SETS)};
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const answers = {};
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, result, error } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'asker', version: '0.0.0' }, capabilities: { tools: {}, experimental: { mcpl: {
      version: '0.5', inferenceRequest: true,
      featureSets: Object.fromEntries(sets.map((name) => [name, { description: name, uses: ['inferenceRequest'] }])),
    } } } } });
  } else if (method === 'notifications/initialized') {
    send({ id: 'malformed', method: 'inference/request', params: { featureSet: 'summary' } });
    for (const name of sets) send({ id: 'ask:' + name, method: 'inference/request', params: { featureSet: name, messages: [{ role: 'user', content: 'ask ' + name }] } });
  } else if (method === undefined && String(id).startsWith('ask:')) {
    answers[id.slice(4)] = error ? { code: error.code, message: error.message } : { content: result.content };
    if (Object.keys(answers).length === sets.length) {
      writeFileSync('answers.tmp', JSON.stringify(answers));
      renameSync('answers.tmp', 'answers.json');
    }
  } else if (method !== undefined && id !== undefined) {
    send({ id, result: method === 'tools/list' ? { tools: [] } : {} });
  }
});
`;

/** What the host in `dir` answers a stop-if-idle, asking again while it hasn't yet been quiet for long enough. */
async function stopIfIdle(dir: string): Promise<Record<string, unknown>> {
  const path = join(dir, 'idle-stop.sock');
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await Bun.sleep(100)) {
    if (!existsSync(path)) continue;
    const line = await new Promise<string>((resolveLine, reject) => {
      let heard = '';
      const socket = connect(path, () => socket.write('{"v":1,"id":"ask","op":"stop-if-idle"}\n'));
      socket.on('data', (chunk) => { heard += String(chunk); });
      socket.on('error', reject);
      socket.on('close', () => resolveLine(heard));
    });
    const answer = JSON.parse(line) as Record<string, unknown>;
    if (answer.reason !== 'not-yet-quiet') return answer;
  }
  throw new Error('no answer but not-yet-quiet within 20 s');
}

/**
 * What a server is answered by the host started on `extra`'s recipe, and the model each request reached the provider with.
 * With `whileAsked`, the provider answers nothing until that has settled.
 */
async function askedOfTheHost(
  extra: Record<string, unknown>,
  { whileAsked, onceAnswered }: { whileAsked?(dir: string): Promise<void>; onceAnswered?(dir: string, exit: Promise<number | null>): Promise<void> } = {},
): Promise<{ answers: Record<string, unknown>; models: Record<string, unknown> }> {
  const dir = mkdtempSync(join(tmpdir(), 'inference-routing-'));
  const models: Record<string, unknown> = {};
  let release = (): void => {};
  const released = whileAsked ? new Promise<void>((resolveReleased) => { release = resolveReleased; }) : undefined;
  const provider = Bun.serve({
    port: 0,
    fetch: async (request) => {
      if (!new URL(request.url).pathname.endsWith('/messages')) return new Response('{}', { status: 404 });
      const body = await request.json() as { model: string; messages: unknown };
      const asked = /ask ([\w.]+)/.exec(JSON.stringify(body.messages))?.[1];
      if (asked !== undefined) models[asked] = body.model;
      await released;
      return Response.json({
        id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: `answer to ${asked}` }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
  });
  let host: ChildProcess | undefined;
  let gone: Promise<number | null> | undefined;
  try {
    const serverPath = join(dir, 'server.mjs');
    writeFileSync(serverPath, SERVER);
    const recipePath = join(dir, 'recipe.json');
    writeFileSync(recipePath, JSON.stringify({ ...RECIPE, mcpServers: { asker: { command: process.execPath, args: [serverPath] } }, ...extra }));
    const env: Record<string, string | undefined> = {
      ...process.env, ANTHROPIC_API_KEY: 'sk-test-routing', ANTHROPIC_BASE_URL: `http://127.0.0.1:${provider.port}`, DATA_DIR: dir,
      MCPL_AGENT_OVERLAY_FILE: join(dir, 'mcpl-servers.agent.json'), CONNECTOME_IDLE_STOP: '1',
    };
    // MODEL replaces the recipe's, and either of the others takes precedence over the API key (src/index.ts's config).
    delete env.MODEL;
    delete env.ANTHROPIC_OAUTH_CREDENTIALS_FILE;
    delete env.ANTHROPIC_AUTH_TOKEN;
    const started = spawn(process.execPath, [INDEX_PATH, recipePath, '--headless'], { cwd: dir, env, stdio: 'ignore' });
    host = started;
    gone = new Promise((resolveGone) => { started.once('exit', resolveGone); });
    const answersPath = join(dir, 'answers.json');
    const until = async (check: () => boolean, what: string): Promise<void> => {
      const deadline = Date.now() + 40_000;
      while (!check()) {
        if (started.exitCode !== null) throw new Error(`the host exited (${started.exitCode}) before ${what}`);
        if (Date.now() > deadline) throw new Error(`timed out after 40 s before ${what}`);
        await Bun.sleep(50);
      }
    };
    if (whileAsked) {
      await until(() => Object.keys(models).length > 0, 'the provider was asked');
      await whileAsked(dir);
      release();
    }
    await until(() => existsSync(answersPath), 'the server was answered');
    await onceAnswered?.(dir, gone);
    return { answers: JSON.parse(readFileSync(answersPath, 'utf8')) as Record<string, unknown>, models };
  } finally {
    if (host?.pid !== undefined) {
      host.kill('SIGKILL');
      await gone;
    }
    provider.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('inferenceRouting', () => {
  test('a server\'s inference/request runs on the model the recipe routes its feature set to', async () => {
    const { answers, models } = await askedOfTheHost({
      inferenceRouting: { default: 'model-default', byFeature: { 'memory.extract': 'model-exact' }, wildcards: { 'memory.*': 'model-pattern' } },
    });
    expect(models).toEqual({ 'memory.extract': 'model-exact', 'memory.recall': 'model-pattern', summary: 'model-default' });
    expect(answers).toEqual(Object.fromEntries(FEATURE_SETS.map((name) => [name, { content: `answer to ${name}` }])));
  }, 60_000);

  test('with no default, a feature set that no entry names is refused', async () => {
    const { answers, models } = await askedOfTheHost({ inferenceRouting: { byFeature: { summary: 'model-exact' } } });
    expect(models).toEqual({ summary: 'model-exact' });
    expect(answers.summary).toEqual({ content: 'answer to summary' });
    for (const name of ['memory.extract', 'memory.recall']) {
      expect(answers[name]).toEqual({ code: -32603, message: expect.stringContaining(`names no model for feature set "${name}"`) });
    }
  }, 60_000);

  test('left out, every request is refused and none reaches the provider', async () => {
    const { answers, models } = await askedOfTheHost({});
    expect(models).toEqual({});
    for (const name of FEATURE_SETS) {
      expect(answers[name]).toEqual({ code: -32603, message: expect.stringContaining('the host sets no inference routing policy') });
    }
  }, 60_000);

  test('a host asked to stop if idle doesn\'t while a routed request is at the provider, and does once it is answered', async () => {
    const { answers } = await askedOfTheHost({ inferenceRouting: { byFeature: { summary: 'model-exact' } } }, {
      whileAsked: async (dir) => { expect(await stopIfIdle(dir)).toMatchObject({ result: 'busy', reason: 'server-inference' }); },
      onceAnswered: async (dir, exit) => {
        expect(await stopIfIdle(dir)).toMatchObject({ result: 'closed' });
        expect(await exit).toBe(0);
      },
    });
    expect(answers.summary).toEqual({ content: 'answer to summary' });
  }, 90_000);

  for (const [name, value, message] of [
    ['a model name alone', 'm', 'Recipe inferenceRouting must be an object, got "m".'],
    ['a blank default', { default: ' ' }, 'Recipe inferenceRouting.default must be a model name that isn\'t blank, got " ".'],
    ['a blank byFeature model', { byFeature: { summary: '' } }, 'Recipe inferenceRouting.byFeature.summary must be a model name that isn\'t blank, got "".'],
    ['a wildcards model that isn\'t a string', { wildcards: { 'memory.*': 5 } }, 'Recipe inferenceRouting.wildcards.memory.* must be a model name that isn\'t blank, got 5.'],
    ['overrides, which go by conversation id', { overrides: { c1: 'm' } }, 'Recipe inferenceRouting has unknown key "overrides"; it takes default, byFeature and wildcards.'],
  ] as const) {
    test(`${name} stops the load, naming it`, () => {
      expect(() => validateRecipe({ ...RECIPE, inferenceRouting: value })).toThrow(message);
    });
  }
});
