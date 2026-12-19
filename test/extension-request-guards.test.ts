/**
 * Recipe extensions' request guards (extensions.ts registerRequestGuard,
 * requestGuardHooks): they see each request the host's Membrane is about to
 * send, and a guard that throws refuses it before the adapter is called.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Membrane, MockAdapter, NativeFormatter, type NormalizedRequest } from '@animalabs/membrane';
import { validateRecipe } from '../src/recipe.js';
import { emptyExtensionRegistry, loadExtensions, requestGuardHooks, type RequestGuard } from '../src/extensions.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ext-guard-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const load = (extensions: Record<string, string>) => {
  const entries = Object.fromEntries(Object.entries(extensions).map(([name, body]) => {
    const path = join(dir, `${name}.mjs`);
    writeFileSync(path, body);
    return [name, { kind: 'module', path }];
  }));
  return loadExtensions(validateRecipe({ name: 'r', agent: { systemPrompt: 'x' }, extensions: entries }));
};

const request = (text: string): NormalizedRequest => ({
  messages: [{ participant: 'user', content: [{ type: 'text', text }] }],
  config: { model: 'mock-model', maxTokens: 64 },
});

describe('registerRequestGuard', () => {
  test('an extension-free registry has no guards', () => {
    expect(emptyExtensionRegistry().requestGuards).toEqual([]);
  });

  test('collects guards across extensions, in registration order', async () => {
    const registry = await load({
      a: 'export function register(api) { api.registerRequestGuard(() => "a1"); api.registerRequestGuard(() => "a2"); }',
      b: 'export function register(api) { api.registerRequestGuard(() => "b1"); }',
    });
    expect(registry.requestGuards.map((guard) => (guard as unknown as () => string)())).toEqual(['a1', 'a2', 'b1']);
  });

  test('refuses a guard that is not a function, naming the extension', async () => {
    await expect(load({ bad: 'export function register(api) { api.registerRequestGuard("no"); }' }))
      .rejects.toThrow('extension "bad": registerRequestGuard requires a function');
  });
});

describe('requestGuardHooks on a Membrane', () => {
  const membraneWith = (guards: () => readonly RequestGuard[]) => {
    const adapter = new MockAdapter({ defaultResponse: 'ok' });
    const membrane = new Membrane(adapter, { formatter: new NativeFormatter(), ...requestGuardHooks(guards) });
    return { adapter, membrane };
  };

  test('each guard sees the formatted body and the normalized input; the request is sent', async () => {
    const seen: Array<{ request: unknown; normalized: NormalizedRequest }> = [];
    const { adapter, membrane } = membraneWith(() => [(request, normalized) => { seen.push({ request, normalized }); }]);
    const response = await membrane.complete(request('hello'));
    expect(response.content.some((block) => block.type === 'text')).toBe(true);
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0]!.request)).toContain('hello');
    expect(seen[0]!.normalized.messages[0]!.content).toEqual([{ type: 'text', text: 'hello' }]);
    expect(adapter.getRequestLog()).toHaveLength(1);
  });

  test('a guard that throws refuses the request before the adapter is called, and later guards are not run', async () => {
    const order: string[] = [];
    const { adapter, membrane } = membraneWith(() => [
      () => { order.push('first'); },
      (request) => { order.push('second'); if (JSON.stringify(request).includes('secret')) throw new Error('refused by policy'); },
      () => { order.push('third'); },
    ]);
    await expect(membrane.complete(request('the secret'))).rejects.toThrow('refused by policy');
    expect(order).toEqual(['first', 'second']);
    expect(adapter.getRequestLog()).toHaveLength(0);
    await membrane.complete(request('fine'));
    expect(adapter.getRequestLog()).toHaveLength(1);
  });

  test('reads the current guards on each request, as after a session switch', async () => {
    let current: readonly RequestGuard[] = [() => { throw new Error('old session'); }];
    const { membrane } = membraneWith(() => current);
    await expect(membrane.complete(request('x'))).rejects.toThrow('old session');
    current = [];
    await membrane.complete(request('x'));
  });
});

const INDEX_PATH = join(import.meta.dir, '..', 'src', 'index.ts');

const GUARD_EXTENSION = `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export function register(api, config) {
  api.registerRequestGuard((request, normalized) => {
    const text = JSON.stringify(request);
    appendFileSync(join(config.marks, 'seen.log'), (text.includes('please refuse') ? 'refused' : 'sent') + '\\n');
    if (text.includes('please refuse')) throw new Error('refused by the guard');
  });
}
`;

describe('a host whose extension guards its requests', () => {
  test("the guard sees the agent's turns on the host's Membrane, and a refused one never reaches the provider", async () => {
    const root = mkdtempSync(join(tmpdir(), 'ext-guard-host-'));
    try {
      writeFileSync(join(root, 'guard.mjs'), GUARD_EXTENSION);
      writeFileSync(join(root, 'recipe.json'), JSON.stringify({
        name: 'Guard Test',
        agent: { name: 'agent', provider: 'mock', systemPrompt: 'guard test', retry: { maxRetries: 0 } },
        modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
        extensions: { guard: { kind: 'module', path: join(root, 'guard.mjs'), config: { marks: root } } },
      }));
      const child = Bun.spawn([process.execPath, INDEX_PATH, join(root, 'recipe.json')], {
        cwd: root, env: { ...process.env, DATA_DIR: join(root, 'data') }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      });
      child.stdin.write('hello\nplease refuse this\n');
      await child.stdin.end();
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      if (code !== 0) throw new Error(`the host exited ${code}:\n${stderr}`);
      const seen = readFileSync(join(root, 'seen.log'), 'utf-8').trim().split('\n');
      expect(seen[0]).toBe('sent');
      expect(seen).toContain('refused');
      expect(stderr).toContain('[thinking-binding] not probed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
