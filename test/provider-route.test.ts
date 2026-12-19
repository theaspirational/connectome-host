/**
 * A second provider route (src/provider-route.ts, ModuleFactoryContext.providerRoute).
 * Stand-in adapters only: nothing here reaches a provider.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Membrane, type NormalizedRequest, type ProviderAdapter, type ProviderRequest, type ProviderResponse } from '@animalabs/membrane';
import { openProviderRoute, type ProviderRouteHost, type ProviderRouteSpec } from '../src/provider-route.js';
import { validateRecipe, type RecipeProvider } from '../src/recipe.js';

class StandIn implements ProviderAdapter {
  readonly calls: ProviderRequest[] = [];
  constructor(readonly name: string) {}
  supportsModel(): boolean { return true; }
  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls.push(request);
    return {
      content: [{ type: 'text', text: `answer of ${this.name}` }], stopReason: 'end_turn', providerStopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 }, model: request.model, rawRequest: request, raw: {},
    } as unknown as ProviderResponse;
  }
  async stream(): Promise<ProviderResponse> { throw new Error('stand-in: no stream in this test'); }
}

function fixture(agent: { provider: RecipeProvider; model: string; baseUrl?: string }, more: Partial<ProviderRouteHost> = {}) {
  const own = new StandIn('agent-provider');
  const other = new StandIn('other-provider');
  const hooked: unknown[] = [];
  const asked: Array<{ provider: string; spec: ProviderRouteSpec }> = [];
  const recipe = validateRecipe({
    name: 'route-fixture',
    agent: { name: 'RouteAgent', model: agent.model, provider: agent.provider, systemPrompt: '', ...(agent.baseUrl ? { baseUrl: agent.baseUrl } : {}) },
  });
  const host: ProviderRouteHost = {
    recipe, provider: agent.provider, model: agent.model, adapter: own,
    credentials: {}, env: {}, logPath: '/dev/null',
    membraneOptions: () => ({
      hooks: { beforeRequest(_normalized: unknown, formatted: unknown) { hooked.push(formatted); } },
      assistantParticipant: 'RouteAgent',
    }),
    adapterFor: (provider, spec) => { asked.push({ provider, spec }); return other; },
    ...more,
  };
  return { own, other, hooked, asked, host };
}

const request = (model: string): NormalizedRequest => ({
  messages: [{ participant: 'User', content: [{ type: 'text', text: 'one question' }] }],
  system: 'A system text.',
  config: { model, maxTokens: 64 },
}) as unknown as NormalizedRequest;

describe('a second provider route (provider-route.ts)', () => {
  test('two stand-in providers: a route to another provider sends only to it, with its model and with the host\'s Membrane options; the agent\'s adapter gets nothing', async () => {
    const f = fixture({ provider: 'anthropic', model: 'agent-model' });
    const route = openProviderRoute({ provider: 'openrouter', model: 'late-model' }, f.host);
    if (!route.ok) throw new Error(route.code);
    expect(route).toMatchObject({ provider: 'openrouter', model: 'late-model', ownAdapter: false });
    expect(route.membrane).toBeInstanceOf(Membrane);
    expect(f.asked).toEqual([{ provider: 'openrouter', spec: { provider: 'openrouter', model: 'late-model' } }]);
    // Building a route sends nothing.
    expect([f.own.calls.length, f.other.calls.length, f.hooked.length]).toEqual([0, 0, 0]);
    await route.membrane.complete(request(route.model));
    expect(f.other.calls).toHaveLength(1);
    expect(f.other.calls[0]!.model).toBe('late-model');
    expect(JSON.stringify(f.other.calls[0]!.messages)).toContain('one question');
    expect(f.own.calls).toEqual([]);
    expect(f.hooked).toHaveLength(1);
  });

  test('another model of the agent\'s own provider goes through the agent\'s own adapter (the same account), and asks for no other adapter', async () => {
    const f = fixture({ provider: 'anthropic', model: 'agent-model' });
    for (const spec of [{ model: 'small-model' }, { provider: 'anthropic', model: 'small-model' }]) {
      const route = openProviderRoute(spec, f.host);
      if (!route.ok) throw new Error(route.code);
      expect(route).toMatchObject({ provider: 'anthropic', model: 'small-model', ownAdapter: true });
      await route.membrane.complete(request(route.model));
    }
    expect(f.own.calls.map((c) => c.model)).toEqual(['small-model', 'small-model']);
    expect(f.other.calls).toEqual([]);
    expect(f.asked).toEqual([]);
    expect(f.hooked).toHaveLength(2);
    // Nothing named: the agent's own provider and model.
    expect(openProviderRoute({}, f.host)).toMatchObject({ ok: true, provider: 'anthropic', model: 'agent-model', ownAdapter: true });
  });

  test('a route that cannot be built is refused with a fixed code, and nothing is built in its place', () => {
    const bare = (agent: { provider: RecipeProvider; model: string; baseUrl?: string }, more: Partial<ProviderRouteHost> = {}) => {
      const f = fixture(agent, more);
      // The real construction from credentials, not the stand-in.
      const { adapterFor: _standIn, ...host } = f.host;
      return { ...f, host: host as ProviderRouteHost };
    };
    const code = (spec: ProviderRouteSpec, f: { host: ProviderRouteHost }) => {
      const route = openProviderRoute(spec, f.host);
      return route.ok ? 'ok' : route.code;
    };
    const agent = { provider: 'anthropic' as const, model: 'agent-model' };
    expect(code({ provider: 'no-such-provider', model: 'm' }, bare(agent))).toBe('provider-unknown');
    expect(code({ provider: 'openrouter' }, bare(agent))).toBe('model-missing');
    expect(code({ provider: 'openai-codex', model: 'm' }, bare(agent))).toBe('provider-not-supported');
    expect(code({ provider: 'mock', model: 'm' }, bare(agent))).toBe('provider-not-supported');
    // No credential of that provider in the environment the host read.
    for (const provider of ['openrouter', 'openai-responses', 'bedrock']) {
      expect(code({ provider, model: 'm' }, bare(agent))).toBe('credentials-missing');
    }
    expect(code({ provider: 'anthropic', model: 'm' }, bare({ provider: 'openrouter', model: 'agent-model' }))).toBe('credentials-missing');
    // A key of one provider never stands in for another's.
    const others = { credentials: { apiKey: 'synthetic-a', openaiApiKey: 'synthetic-b' } };
    expect(code({ provider: 'openrouter', model: 'm' }, bare(agent, others))).toBe('credentials-missing');
    expect(code({ provider: 'bedrock', model: 'm' }, bare(agent, { env: { AWS_ACCESS_KEY_ID: 'synthetic' } }))).toBe('credentials-missing');
    // No endpoint can be named: "openai-compatible" is not opened as a second route, whatever key the environment holds.
    expect(code({ provider: 'openai-compatible', model: 'm' }, bare(agent, others))).toBe('provider-not-supported');
    expect(code({ provider: 'openai-compatible', model: 'm', baseUrl: 'http://localhost:2/v1' } as ProviderRouteSpec, bare(agent, others))).toBe('provider-not-supported');
    // An agent that itself runs on such an endpoint: another model goes through its own adapter, to its own endpoint.
    const compatible = { provider: 'openai-compatible' as const, model: 'agent-model', baseUrl: 'http://localhost:1/v1' };
    const same = fixture(compatible);
    const sameRoute = openProviderRoute({ provider: 'openai-compatible', model: 'm', baseUrl: 'http://localhost:2/v1' } as ProviderRouteSpec, same.host);
    expect(sameRoute).toMatchObject({ ok: true, provider: 'openai-compatible', model: 'm', ownAdapter: true });
    expect(same.asked).toEqual([]);
    // A refusal names the provider that was asked for, and carries nothing else.
    expect(openProviderRoute({ provider: 'openrouter', model: 'm' }, bare(agent).host)).toEqual({ ok: false, provider: 'openrouter', code: 'credentials-missing' });
  });

  test('with the provider\'s own credential in the environment the route is built from the host\'s adapter classes; building it sends nothing', () => {
    const f = fixture({ provider: 'openai-codex', model: 'agent-model' });
    const { adapterFor: _standIn, ...rest } = f.host;
    const host = (more: Partial<ProviderRouteHost>): ProviderRouteHost => ({ ...(rest as ProviderRouteHost), ...more });
    const built = (spec: ProviderRouteSpec, more: Partial<ProviderRouteHost>) => {
      const route = openProviderRoute(spec, host(more));
      if (!route.ok) throw new Error(`${spec.provider}: ${route.code}`);
      expect(route.ownAdapter).toBe(false);
      expect(route.membrane).toBeInstanceOf(Membrane);
      return route;
    };
    built({ provider: 'anthropic', model: 'm' }, { credentials: { apiKey: 'synthetic' } });
    built({ provider: 'anthropic', model: 'm' }, { credentials: { authToken: 'synthetic' } });
    built({ provider: 'openai-responses', model: 'm' }, { credentials: { openaiApiKey: 'synthetic' } });
    built({ provider: 'openrouter', model: 'm' }, { credentials: { openrouterApiKey: 'synthetic' } });
    // An adapter whose own constructor refuses (Bedrock reads the process environment itself, and this one
    // has no AWS key): a refusal with a fixed code, not a failed start.
    if (!process.env.AWS_ACCESS_KEY_ID && !process.env.AWS_SECRET_ACCESS_KEY) {
      expect(openProviderRoute({ provider: 'bedrock', model: 'm' }, host({ env: { AWS_ACCESS_KEY_ID: 'synthetic', AWS_SECRET_ACCESS_KEY: 'synthetic' } })))
        .toEqual({ ok: false, provider: 'bedrock', code: 'adapter-not-built' });
    }
    expect(f.own.calls).toEqual([]);
    expect(f.hooked).toEqual([]);
  });
});

const ROUTE_EXTENSION = `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
export function register(api, config) {
  api.registerModule((ctx) => ({
    name: 'route-probe',
    getTools() { return []; },
    async start() {
      const refused = ctx.providerRoute({ provider: 'openrouter' });
      const route = ctx.providerRoute({ model: 'small-mock' });
      const answer = route.ok ? await route.membrane.complete({
        messages: [{ participant: 'user', content: [{ type: 'text', text: 'one question' }] }],
        config: { model: route.model, maxTokens: 64 },
      }) : undefined;
      writeFileSync(join(config.marks, 'route.json'), JSON.stringify({
        refused,
        route: { ok: route.ok, provider: route.provider, model: route.model, ownAdapter: route.ownAdapter },
        answered: answer ? answer.content.some((block) => block.type === 'text') : false,
      }));
    },
    async stop() {},
    async handleToolCall() { return { success: false, error: 'no tools' }; },
    async onProcess() { return {}; },
  }));
}
`;

describe('a host gives extension modules a provider route', () => {
  test("a module opens the agent's own provider with another model and sends through it; another provider without a model is refused", async () => {
    const root = mkdtempSync(join(tmpdir(), 'provider-route-host-'));
    try {
      writeFileSync(join(root, 'route.mjs'), ROUTE_EXTENSION);
      writeFileSync(join(root, 'recipe.json'), JSON.stringify({
        name: 'Route Test',
        agent: { name: 'agent', provider: 'mock', systemPrompt: 'route test' },
        modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
        extensions: { route: { kind: 'module', path: join(root, 'route.mjs'), config: { marks: root } } },
      }));
      const child = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'index.ts'), join(root, 'recipe.json')], {
        cwd: root, env: { ...process.env, DATA_DIR: join(root, 'data') }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      });
      child.stdin.write('hello\n');
      await child.stdin.end();
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      if (code !== 0) throw new Error(`the host exited ${code}:\n${stderr}`);
      expect(JSON.parse(readFileSync(join(root, 'route.json'), 'utf-8'))).toEqual({
        refused: { ok: false, provider: 'openrouter', code: 'model-missing' },
        route: { ok: true, provider: 'mock', model: 'small-mock', ownAdapter: true },
        answered: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("a provider route's requests and the extensions' request guards", () => {
  test("a guard sees what a module sends through its route, and can refuse it", async () => {
    const root = mkdtempSync(join(tmpdir(), 'provider-route-guard-'));
    try {
      writeFileSync(join(root, 'route.mjs'), `
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export function register(api, config) {
  api.registerRequestGuard((request) => {
    appendFileSync(join(config.marks, 'guarded.log'), request.model + '\\n');
    if (request.model === 'refused-mock') throw new Error('not this model');
  });
  api.registerModule((ctx) => ({
    name: 'route-guard-probe',
    getTools() { return []; },
    async start() {
      const ask = async (model) => {
        const route = ctx.providerRoute({ model });
        try {
          await route.membrane.complete({ messages: [{ participant: 'user', content: [{ type: 'text', text: 'q' }] }], config: { model, maxTokens: 64 } });
          return 'sent';
        } catch (err) { return String(err.message ?? err); }
      };
      writeFileSync(join(config.marks, 'answers.json'), JSON.stringify([await ask('small-mock'), await ask('refused-mock')]));
    },
    async stop() {},
    async handleToolCall() { return { success: false, error: 'no tools' }; },
    async onProcess() { return {}; },
  }));
}
`);
      writeFileSync(join(root, 'recipe.json'), JSON.stringify({
        name: 'Route Guard Test',
        agent: { name: 'agent', provider: 'mock', systemPrompt: 'route guard test', retry: { maxRetries: 0 } },
        modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
        extensions: { route: { kind: 'module', path: join(root, 'route.mjs'), config: { marks: root } } },
      }));
      const child = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'index.ts'), join(root, 'recipe.json')], {
        cwd: root, env: { ...process.env, DATA_DIR: join(root, 'data') }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      });
      await child.stdin.end();
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      if (code !== 0) throw new Error(`the host exited ${code}:\n${stderr}`);
      const [sent, refused] = JSON.parse(readFileSync(join(root, 'answers.json'), 'utf-8')) as string[];
      expect(sent).toBe('sent');
      expect(refused).toContain('not this model');
      expect(readFileSync(join(root, 'guarded.log'), 'utf-8').split('\n')).toEqual(expect.arrayContaining(['small-mock', 'refused-mock']));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
