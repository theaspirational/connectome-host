import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CodexSubscriptionAdapter, codexSessionId } from '../src/codex-subscription-adapter.js';

const base = (id: string): string => id.split(':')[0]!;

describe('codexSessionId', () => {
  test('is the same for one data directory and agent name, and another for any other pair', () => {
    const id = codexSessionId(resolve('data'), 'vesper');
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(codexSessionId('./data', 'vesper')).toBe(id);
    expect(codexSessionId('other', 'vesper')).not.toBe(id);
    expect(codexSessionId('./data', 'blue')).not.toBe(id);
    expect(codexSessionId('/srv/a', 'bc')).not.toBe(codexSessionId('/srv/ab', 'c'));
  });
});

describe('CodexSubscriptionAdapter sessionId', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  /** The session_id a new adapter sends for one request. */
  const sent = async (sessionId: string | undefined, system: string, ...texts: string[]): Promise<string> => {
    let id = '';
    globalThis.fetch = (async (_url, init) => {
      id = new Headers(init?.headers).get('session_id')!;
      return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n');
    }) as typeof fetch;
    const adapter = new CodexSubscriptionAdapter({ sessionId, authProvider: { getAccessToken: async () => 'token' } });
    const messages = texts.map((text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }));
    await adapter.complete({ model: 'gpt-5.4', system, messages, maxTokens: 100 });
    return id;
  };

  test('is the base of an id that also depends on the instructions and the first input item alone', async () => {
    const id = await sent('pinned', 'Answer.', 'one');
    expect(base(id)).toBe('pinned');
    expect(await sent('pinned', 'Answer.', 'one', 'two')).toBe(id);
    for (const other of [await sent('pinned', 'Ask.', 'one'), await sent('pinned', 'Answer.', 'two')]) {
      expect(base(other)).toBe('pinned');
      expect(other).not.toBe(id);
    }
  });

  test('is random when none is given', async () => {
    expect(base(await sent(undefined, 'Answer.', 'one'))).not.toBe(base(await sent(undefined, 'Answer.', 'one')));
  });
});

describe('a real host process', () => {
  // Only the running host shows which base src/index.ts gives the adapter.
  test('keeps its prompt-cache ids across restarts, session switches and a retry during a switch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-session-id-'));
    const turns: string[] = [];
    /** The lines each turn's request held: they show which session it belongs to. */
    const heard: string[] = [];
    /** The attempts of the one request the first session makes besides its turns: a name for itself. */
    const naming: string[] = [];
    const named = Promise.withResolvers<void>();
    const switched = Promise.withResolvers<void>();
    const retried = Promise.withResolvers<void>();
    const answer = (text: string): Response => {
      const output = [{ type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }];
      return new Response(
        `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'r', status: 'completed', output } })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      );
    };
    const backend = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 60, fetch: async (request) => {
      const { instructions, input, prompt_cache_key: key } = await request.json() as {
        instructions: string; input: { role?: string; content?: { text?: string }[] }[]; prompt_cache_key: string;
      };
      expect(request.headers.get('session_id')).toBe(key);
      if (instructions.includes('session naming')) {
        if (naming.push(key) === 1) {
          named.resolve();
          await switched.promise;
          return new Response('unavailable', { status: 503 });
        }
        retried.resolve();
        return answer('');
      }
      const turn = turns.push(key);
      const said = input.filter((item) => item.role === 'user').flatMap((item) => item.content ?? []).map(({ text }) => text ?? '');
      heard.push(said.filter((text) => /^[a-z]+$/.test(text)).join(' '));
      // The third message starts the naming request. It fails once the fourth,
      // in the next session, is being answered, and that answer waits for the retry.
      if (turn === 3) await named.promise;
      if (turn === 4) {
        switched.resolve();
        await retried.promise;
      }
      return answer('done');
    } });
    const recipeFor = (name: string | undefined): string => {
      const recipe = join(dir, 'recipe.json');
      writeFileSync(recipe, JSON.stringify({
        name: 'r',
        agent: { name, provider: 'openai-codex', model: 'gpt-5.4', systemPrompt: 'Answer.' },
        modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
      }));
      return recipe;
    };
    const data = join(dir, 'data');
    /** Runs the host on these lines and returns the ids its turns carried. */
    const run = async (lines: string[], { dataDir = data, agent }: { dataDir?: string; agent?: string } = { agent: 'vesper' }): Promise<string[]> => {
      const from = turns.length;
      const host = Bun.spawn([process.execPath, '--no-env-file', resolve(import.meta.dir, '../src/index.ts'), recipeFor(agent)], {
        cwd: dir,
        env: {
          PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, DATA_DIR: dataDir, CONNECTOME_UPDATE_CHECK: '0', MODEL_FACTS: 'off',
          CODEX_GATE_TOKEN: 'gate-token', CODEX_BASE_URL: `http://127.0.0.1:${backend.port}`,
        },
        stdin: new TextEncoder().encode(`${lines.join('\n')}\n`), stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
      });
      const [output, errors] = await Promise.all([new Response(host.stdout).text(), new Response(host.stderr).text()]);
      expect(await host.exited, `${output}\n${errors}`).toBe(0);
      expect(turns.length - from, `${output}\n${errors}`).toBe(lines.filter((line) => !line.startsWith('/')).length);
      return turns.slice(from);
    };
    try {
      const [first, , third, created] = await run(['one', 'two', 'three', '/session rename alpha', '/session new bravo', 'four']);
      expect(base(first!)).toBe(codexSessionId(data, 'vesper'));
      expect(third).toBe(first!);
      expect(base(created!)).toBe(base(first!));
      expect(naming).toHaveLength(2);
      expect(naming[1]).toBe(naming[0]!);
      expect(base(naming[0]!)).toBe(base(first!));

      const [direct, back] = await run(['five', '/session switch alpha', 'six']);
      expect(direct).toBe(created!);
      expect(back).toBe(first!);
      expect(await run(['seven'])).toEqual([first!]);
      // The two sessions can have the same head, and so the same id. Their lines show that each switch happened.
      expect(heard).toEqual([
        'one', 'one two', 'one two three', 'four', 'four five', 'one two three six', 'one two three six seven',
      ]);

      // A recipe without a name: the open session's import sidecar names the agent, not the base.
      const { activeSessionId } = JSON.parse(readFileSync(join(data, 'sessions.json'), 'utf8')) as { activeSessionId: string };
      writeFileSync(join(data, 'sessions', `${activeSessionId}.import-source.json`), JSON.stringify({ agentName: 'imported' }));
      const [unnamed] = await run(['eight'], {});
      expect(base(unnamed!)).toBe(codexSessionId(data, 'agent'));
      const [renamed] = await run(['nine'], { agent: 'blue' });
      expect(base(renamed!)).toBe(codexSessionId(data, 'blue'));

      // The same store under another parent, with the same last path segment.
      const dataDir = join(dir, 'moved', 'data');
      mkdirSync(join(dir, 'moved'));
      renameSync(data, dataDir);
      const [moved] = await run(['ten'], { dataDir, agent: 'vesper' });
      expect(base(moved!)).toBe(codexSessionId(dataDir, 'vesper'));
      expect(base(moved!)).not.toBe(base(first!));
    } finally {
      await backend.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 160_000);
});
