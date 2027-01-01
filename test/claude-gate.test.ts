import { describe, expect, test } from 'bun:test';
import { keepTokensAtGate, onlyCredential, useClaudeGate } from '../src/claude-gate.js';
import { codexGateAuth } from '../src/codex-subscription-adapter.js';
import { failureHint } from '../src/failure-hint.js';
import { validateRecipe } from '../src/recipe.js';

const gate = 'https://gate.example.com/anthropic';

describe('CLAUDE_GATE_TOKEN', () => {
  test('is the one Anthropic credential of the host', () => {
    const env: Record<string, string | undefined> = { CLAUDE_GATE_TOKEN: ' gt_x ', CLAUDE_GATE_URL: gate + ' ', ANTHROPIC_BASE_URL: 'https://elsewhere.example', ANTHROPIC_API_KEY: 'sk-ant-own', ANTHROPIC_AUTH_TOKEN: 'oauth', ANTHROPIC_OAUTH_CREDENTIALS_FILE: '/c.json' };
    expect(useClaudeGate(env)).toBe(true);
    expect(env).toEqual({ CLAUDE_GATE_TOKEN: ' gt_x ', CLAUDE_GATE_URL: gate + ' ', ANTHROPIC_BASE_URL: gate, ANTHROPIC_API_KEY: 'gt_x' });
  });

  test('changes nothing where it is unset or blank', () => {
    for (const env of [{ ANTHROPIC_API_KEY: 'sk-ant-own' }, { CLAUDE_GATE_TOKEN: '  ', ANTHROPIC_AUTH_TOKEN: 'oauth' }]) {
      const before = { ...env };
      expect(useClaudeGate(env)).toBe(false);
      expect(env).toEqual(before);
    }
  });

  test('never goes to Anthropic: without a gate nothing is changed and the host is told to stop', () => {
    for (const CLAUDE_GATE_URL of [undefined, '', '  ', 'gate.example.com', 'ftp://gate.example.com', 'https://api.anthropic.com', 'https://API.ANTHROPIC.COM./v1', 'https://api.openai.com']) {
      const env: Record<string, string | undefined> = { CLAUDE_GATE_TOKEN: 'gt_x', CLAUDE_GATE_URL, ANTHROPIC_BASE_URL: 'https://gate.example.com' };
      expect(() => useClaudeGate(env)).toThrow(/CLAUDE_GATE_TOKEN is set.*CLAUDE_GATE_URL/);
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    }
    // A gate that only has a maker's name in its own.
    expect(useClaudeGate({ CLAUDE_GATE_TOKEN: 'gt_x', CLAUDE_GATE_URL: 'https://anthropic.com.gate.example' })).toBe(true);
  });

  test('the fault holds no token', () => {
    try { useClaudeGate({ CLAUDE_GATE_TOKEN: 'gt_private' }); } catch (error) { expect(String(error)).not.toContain('gt_private'); }
  });

  test('a refused key is called by its name', () => {
    const recipe = { agent: {} } as Parameters<typeof failureHint>[0];
    expect(failureHint(recipe, { CLAUDE_GATE_TOKEN: 'gt_x', ANTHROPIC_BASE_URL: gate })('auth')).toBe('Check CLAUDE_GATE_TOKEN.');
  });
});

test('CODEX_GATE_TOKEN refuses an address of OpenAI itself', () => {
  for (const CODEX_BASE_URL of ['https://chatgpt.com/backend-api/codex', 'https://api.openai.com/v1'])
    expect(() => codexGateAuth({ CODEX_GATE_TOKEN: 'gt_x', CODEX_BASE_URL })).toThrow(/is no gate/);
});

test('a request to the gate follows no redirect, and every other request does', async () => {
  const reached: string[] = [];
  const beyond = Bun.serve({ port: 0, fetch: (request) => { reached.push(request.headers.get('x-api-key') ?? 'none'); return new Response('beyond'); } });
  const gate = Bun.serve({ port: 0, fetch: () => Response.redirect(`http://127.0.0.1:${beyond.port}/`, 307) });
  try {
    const base = `http://127.0.0.1:${gate.port}/anthropic`;
    const scope = { fetch: globalThis.fetch };
    keepTokensAtGate({ CLAUDE_GATE_TOKEN: 'gt_x', CLAUDE_GATE_URL: base + '/' }, scope);
    const headers = { 'x-api-key': 'gt_x' };
    await expect(scope.fetch(base + '/v1/messages', { method: 'POST', body: '{}', headers })).rejects.toThrow();
    await expect(scope.fetch(new Request(base + '/v1/messages', { method: 'POST', body: '{}', headers }))).rejects.toThrow();
    expect(reached).toEqual([]);
    expect(await (await scope.fetch(`http://127.0.0.1:${gate.port}/other`)).text()).toBe('beyond');
    const before = { fetch: globalThis.fetch };
    keepTokensAtGate({ ANTHROPIC_API_KEY: 'sk', ANTHROPIC_BASE_URL: base }, before);
    expect(before.fetch).toBe(globalThis.fetch);
  } finally { gate.stop(true); beyond.stop(true); }
});

test('agent.credential leaves the one that it names', () => {
  const all = { ANTHROPIC_API_KEY: 'a', ANTHROPIC_AUTH_TOKEN: 'b', ANTHROPIC_OAUTH_CREDENTIALS_FILE: 'c', CLAUDE_GATE_TOKEN: 'd', CLAUDE_GATE_URL: gate, CODEX_GATE_TOKEN: 'e', CODEX_BASE_URL: 'https://gate.example.com/codex' };
  const left = (chosen: Parameters<typeof onlyCredential>[0]) => { const env: Record<string, string | undefined> = { ...all }; onlyCredential(chosen, env); return Object.keys(env).filter((name) => !/URL$/.test(name)).join(' '); };
  expect(left(undefined)).toBe(Object.keys(all).filter((name) => !/URL$/.test(name)).join(' '));
  expect(left('ANTHROPIC_API_KEY')).toBe('ANTHROPIC_API_KEY CODEX_GATE_TOKEN');
  expect(left('ANTHROPIC_AUTH_TOKEN')).toBe('ANTHROPIC_AUTH_TOKEN CODEX_GATE_TOKEN');
  expect(left('CLAUDE_GATE_TOKEN')).toBe('CLAUDE_GATE_TOKEN CODEX_GATE_TOKEN');
  expect(left('login')).not.toContain('CODEX');
});

test('a recipe names a credential of its own provider', () => {
  const recipe = (agent: Record<string, unknown>) => () => validateRecipe({ name: 'x', agent: { name: 'a', systemPrompt: 's', ...agent } });
  expect(recipe({ credential: 'ANTHROPIC_API_KEY' })().agent.credential).toBe('ANTHROPIC_API_KEY');
  expect(recipe({ provider: 'openai-codex', credential: 'login' })).not.toThrow();
  expect(recipe({ credential: 'CODEX_GATE_TOKEN' })).toThrow(/agent\.credential .* is not one of provider "anthropic"/);
  expect(recipe({ provider: 'openai-codex', credential: 'ANTHROPIC_API_KEY' })).toThrow(/is not one of provider/);
  expect(recipe({ credential: 'MY_KEY' })).toThrow();
});
