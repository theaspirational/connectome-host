import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const EXTENSION = fileURLToPath(new URL('./fixtures/fork-strategies-extension.ts', import.meta.url));

const REFUSED = 'refused: the strategy factory an extension registered returned an instance already in use; it must build a new one for each call';

/** What the real host gives the agent, a conversation and a reader fork, started with a recipe that has no
 *  `agent.name` on a session whose import record names the agent Bob. */
async function strategiesOf(type: string): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'fork-strategies-'));
  const recipe = join(dir, 'recipe.json');
  const out = join(dir, 'strategies.json');
  writeFileSync(recipe, JSON.stringify({
    name: 'Fork strategies test',
    agent: { provider: 'mock', systemPrompt: 'This test does not infer.', strategy: { type } },
    conversations: {},
    subconscious: { enabled: true, reader: 'forks', model: 'mock-only', voice: 'Synthetic reader.' },
    modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
    extensions: { memory: { kind: 'strategy', path: EXTENSION, config: { out } } },
  }));
  const meta = { id: 's1', name: 'Session 1', manuallyNamed: false, createdAt: '2026-01-01T00:00:00.000Z', lastAccessedAt: '2026-01-01T00:00:00.000Z' };
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ version: 1, activeSessionId: 's1', sessions: { s1: meta } }));
  mkdirSync(join(dir, 'sessions'));
  writeFileSync(join(dir, 'sessions', 's1.import-source.json'), JSON.stringify({ agentName: 'Bob' }));
  const host = Bun.spawn([process.execPath, INDEX, recipe, '--headless'], {
    cwd: dir, env: { ...process.env, DATA_DIR: dir }, stdout: 'ignore', stderr: 'pipe',
  });
  const stderr = new Response(host.stderr).text();
  try {
    const deadline = performance.now() + 20_000;
    for (;;) {
      if (existsSync(out)) {
        const text = readFileSync(out, 'utf8');
        if (text !== '') return JSON.parse(text);
      }
      if (host.exitCode !== null) throw new Error(`the host ended before it made its framework: ${await stderr}`);
      if (performance.now() > deadline) throw new Error('timed out waiting for the host to make its framework');
      await Bun.sleep(10);
    }
  } finally {
    if (host.exitCode === null) host.kill('SIGKILL');
    await host.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('without agent.name, a conversation and a reader fork voice summaries by the name the agent runs under', async () => {
  expect(await strategiesOf('autobiographical')).toEqual({
    agent: 'Bob', conversation: 'its own, voiced as Bob', reader: 'its own, voiced as Bob',
  });
}, 40_000);

test("a conversation and a reader fork are refused the agent's own instance from an extension's factory", async () => {
  expect(await strategiesOf('shared')).toEqual({ agent: 'shared', conversation: REFUSED, reader: REFUSED });
}, 40_000);

test("a reader fork is refused a conversation's instance from an extension's factory", async () => {
  expect(await strategiesOf('shared-by-forks')).toEqual({ agent: 'shared', conversation: 'its own, voiced as shared', reader: REFUSED });
}, 40_000);
