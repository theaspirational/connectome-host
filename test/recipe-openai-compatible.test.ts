import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateRecipe } from '../src/recipe.js';

const INDEX_PATH = resolve(import.meta.dir, '..', 'src', 'index.ts');
const HOST_MS = 45_000;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'chost-compat-'));
  dirs.push(dir);
  return dir;
}

function recipe(agent: Record<string, unknown>) {
  return { name: 'compat-test', agent: { systemPrompt: 'sys', ...agent } };
}

describe('recipe agent.provider openai-compatible', () => {
  test('accepts an http local endpoint with a model', () => {
    const r = validateRecipe(recipe({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', model: 'qwen3:32b' }));
    expect(r.agent.provider).toBe('openai-compatible');
    expect(r.agent.baseUrl).toBe('http://localhost:11434/v1');
    expect(r.agent.model).toBe('qwen3:32b');
  });

  test('accepts an https gateway', () => {
    const r = validateRecipe(recipe({ provider: 'openai-compatible', baseUrl: 'https://nano-gpt.com/api/v1', model: 'xiaomi/mimo-v2.5-pro:thinking' }));
    expect(r.agent.baseUrl).toBe('https://nano-gpt.com/api/v1');
  });

  test('requires baseUrl', () => {
    expect(() => validateRecipe(recipe({ provider: 'openai-compatible', model: 'm' }))).toThrow(/agent\.baseUrl is required/);
    expect(() => validateRecipe(recipe({ provider: 'openai-compatible', baseUrl: '   ', model: 'm' }))).toThrow('Recipe agent.baseUrl must be an absolute http(s) URL, got "   ".');
  });

  test('requires an absolute http(s) URL', () => {
    expect(() => validateRecipe(recipe({ provider: 'openai-compatible', baseUrl: 'localhost:11434/v1', model: 'm' }))).toThrow(/absolute http\(s\) URL|http or https/);
    expect(() => validateRecipe(recipe({ provider: 'openai-compatible', baseUrl: 'ftp://host/v1', model: 'm' }))).toThrow('Recipe agent.baseUrl must be an absolute http(s) URL, got "ftp://host/v1".');
  });

  test('requires an explicit model (no default for an arbitrary endpoint)', () => {
    expect(() => validateRecipe(recipe({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1' }))).toThrow(/agent\.model is required/);
  });

  test('rejects baseUrl with any other provider', () => {
    expect(() => validateRecipe(recipe({ provider: 'anthropic', baseUrl: 'http://x/v1' }))).toThrow(/only applies to agent\.provider 'openai-compatible'/);
    expect(() => validateRecipe(recipe({ provider: 'openrouter', baseUrl: 'http://x/v1' }))).toThrow(/take their endpoint from .*OPENROUTER_BASE_URL/);
    expect(() => validateRecipe(recipe({ baseUrl: 'http://x/v1' }))).toThrow(/got provider "anthropic"/);
    expect(() => validateRecipe(recipe({ provider: 'openai-codex', baseUrl: 'http://x/v1' }))).toThrow(/got provider "openai-codex"/);
    expect(() => validateRecipe(recipe({ provider: 'openai-codex', baseUrl: 'http://x/v1' }))).toThrow(/take their endpoint from .*CODEX_BASE_URL/);
  });

  test('other providers are untouched', () => {
    expect(validateRecipe(recipe({ provider: 'openai-codex', model: 'gpt-5.4' })).agent.baseUrl).toBeUndefined();
    expect(validateRecipe(recipe({})).agent.provider ?? 'anthropic').toBe('anthropic');
  });
});

describe('recipe agent.extraHeaders', () => {
  const compatible = { provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', model: 'm' };
  const refusal = (agent: Record<string, unknown>): string => {
    try {
      validateRecipe(recipe(agent));
    } catch (error) {
      return (error as Error).message;
    }
    return 'loaded';
  };

  test('is refused with any other provider, the default included', () => {
    const extraHeaders = { 'x-session': 's' };
    expect(refusal({ extraHeaders })).toBe("Recipe agent.extraHeaders only applies to agent.provider 'openai-compatible' (got provider \"anthropic\").");
    for (const provider of ['anthropic', 'openai-responses', 'openai-codex', 'openrouter', 'bedrock', 'mock']) {
      expect(refusal({ provider, extraHeaders })).toContain(`(got provider "${provider}")`);
    }
  });

  test('the headers that the host sets are refused, in any case', () => {
    expect(refusal({ ...compatible, extraHeaders: { Authorization: 'Bearer k3y' } }))
      .toBe('Recipe agent.extraHeaders: "Authorization" can\'t be set there: the host builds it from OPENAI_COMPATIBLE_API_KEY, so put the key there.');
    expect(refusal({ ...compatible, extraHeaders: { authorization: 'x' } })).toContain('"authorization" can\'t be set there');
    expect(refusal({ ...compatible, extraHeaders: { 'content-type': 'x' } })).toContain('"content-type" can\'t be set there');
    expect(refusal({ ...compatible, extraHeaders: { constructor: 'x' } })).toBe('loaded');
  });

  test('a name or value that no request could carry is refused at load, without printing the value', () => {
    expect(refusal({ ...compatible, extraHeaders: ['x-session: s'] })).toContain('Recipe agent.extraHeaders must be an object of header names and values');
    expect(refusal({ ...compatible, extraHeaders: { 'x session': 's3cret' } })).toBe('Recipe agent.extraHeaders: "x session" isn\'t a valid HTTP header name.');
    for (const value of ['s3cret\nx-other: 1', 's3cret\0', 's3cret\u2192']) {
      const message = refusal({ ...compatible, extraHeaders: { 'x-key': value } });
      expect(message).toContain('Recipe agent.extraHeaders: "x-key" has a value that HTTP headers can\'t carry');
      expect(message).not.toContain('s3cret');
    }
  });

  test('every request carries them, with ${VAR} filled in, and no log or saved file holds the value', async () => {
    const dir = tempDir();
    const seen: Array<Record<string, string | null>> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        seen.push(Object.fromEntries(['x-opencode-session', 'x-tenant-key', 'authorization', 'content-type'].map((h) => [h, req.headers.get(h)])));
        // Refused, so that the error path is logged too.
        return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'refused' } }, { status: 400 });
      },
    });
    const recipePath = join(dir, 'recipe.json');
    writeFileSync(recipePath, JSON.stringify({
      ...recipe({
        provider: 'openai-compatible', baseUrl: `http://127.0.0.1:${server.port}/v1`, model: 'm',
        extraHeaders: { 'x-opencode-session': 'stable', 'x-tenant-key': '${COMPAT_TENANT_KEY}' },
      }),
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
    }));
    const child = spawn(process.execPath, [INDEX_PATH, recipePath], {
      cwd: dir,
      env: { ...process.env, DATA_DIR: join(dir, 'data'), OPENAI_COMPATIBLE_API_KEY: 'k-fixture', COMPAT_TENANT_KEY: 's3cret-tenant', NO_PROXY: '127.0.0.1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.stdin.end('hello\n');
    const killer = setTimeout(() => child.kill('SIGKILL'), HOST_MS);
    try {
      await new Promise((r) => child.on('close', r));
      if (seen.length === 0) throw new Error(`no call reached the endpoint:\n${output.slice(-4000)}`);
      for (const headers of seen) {
        expect(headers).toEqual({
          'x-opencode-session': 'stable', 'x-tenant-key': 's3cret-tenant', authorization: 'Bearer k-fixture', 'content-type': 'application/json',
        });
      }
      expect(output).not.toContain('s3cret-tenant');
      const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => statSync(join(dir, f)).isFile());
      expect(files.some((f) => f.includes('llm-calls'))).toBe(true);
      expect(files.some((f) => f.endsWith('.recipe.json'))).toBe(true);
      for (const file of files) {
        expect({ file, leaks: readFileSync(join(dir, file)).includes('s3cret-tenant') }).toEqual({ file, leaks: false });
      }
    } finally {
      clearTimeout(killer);
      child.kill();
      server.stop(true);
    }
  }, HOST_MS + 15_000);
});
