import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { alertHeldLoadRepairs, heldLoadRepairsPath, holdLoadRepairs } from '../src/held-load-repairs.js';
import { SessionManager } from '../src/session-manager.js';
import { loadRepairLines, type LoadRepairReport } from '../src/web/load-repair-alert.js';
import { connectWhenAccepting } from './ipc-connect.js';
import { makeRepairStore } from './load-repair-store.js';

const INDEX = fileURLToPath(new URL('../src/index.ts', import.meta.url));

let dir: string;
let printed: string[];
let errors: ReturnType<typeof spyOn>;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'held-load-repairs-')));
  printed = [];
  errors = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(' ')); });
});
afterEach(() => {
  errors.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const report = (id: string): LoadRepairReport => ({
  namespace: 'agents/agent', branch: 'main', stateId: 'agents/agent/summaries', sequenceBefore: 7,
  dropped: [{ id, level: 2, tokens: 50, reason: 'names-missing', sourceRange: null }], droppedTokens: 50, emptyDropped: 0,
});
/** A strategy as a failed create leaves it: no handler was set, so it holds its reports. */
const holding = (...ids: string[]) => ({
  setLoadRepairHandler(fn: (r: LoadRepairReport) => void) { for (const id of ids.splice(0)) fn(report(id)); },
});
function alerted(): { ids: string[]; messages: string[]; data: Array<Record<string, unknown> | undefined> } {
  const got = { ids: [] as string[], messages: [] as string[], data: [] as Array<Record<string, unknown> | undefined> };
  alertHeldLoadRepairs(dir, (kind, agent, message, data) => {
    expect([kind, agent]).toEqual(['memory-load-repair', 'Alice']);
    got.ids.push((data as unknown as LoadRepairReport).dropped[0]!.id);
    got.messages.push(message);
    got.data.push(data);
  });
  return got;
}

describe('load repairs held for the next start', () => {
  test('repeated failures add up, and the next good start alerts each once, oldest first', () => {
    holdLoadRepairs(dir, holding('a', 'b'), 'Alice', '/srv/one/store');
    holdLoadRepairs(dir, holding(), 'Alice', '/srv/one/store');
    holdLoadRepairs(dir, holding('c'), 'Alice', '/srv/two/store');
    expect(printed.filter((line) => line.includes("Alice's memory changed at load"))).toHaveLength(3);
    const { ids, messages, data } = alerted();
    expect(ids).toEqual(['a', 'b', 'c']);
    expect(data.map((d) => d!.store)).toEqual(['/srv/one/store', '/srv/one/store', '/srv/two/store']);
    expect(messages[2]).toStartWith(loadRepairLines(report('c'), 'Alice', '/srv/two/store').join(' '));
    expect(messages[2]).toContain(`at a start or session switch that then failed, at ${data[2]!.heldAt}`);
    expect(readdirSync(dir)).toEqual([]);
    expect(alerted().ids).toEqual([]);
  });

  test("a failure whose load repaired nothing, or whose strategy doesn't report repairs, writes and prints nothing", () => {
    holdLoadRepairs(dir, holding(), 'Alice', '/srv/store');
    holdLoadRepairs(dir, {}, 'Alice', '/srv/store');
    holdLoadRepairs(dir, null, 'Alice', '/srv/store');
    expect(readdirSync(dir)).toEqual([]);
    expect(printed).toEqual([]);
  });

  for (const [what, text] of [
    ['not JSON', '{"v":1,"repairs":['],
    ['another version', '{"v":2,"repairs":[]}'],
    ['no list', '{"v":1}'],
    ['null for its list', '{"v":1,"repairs":null}'],
    ['not load repairs', '{"v":1,"repairs":[{"agent":"Alice"},null]}'],
  ] as const) {
    test(`a file that holds ${what} is moved aside and said, by a good start and by a failed one, which still keeps its own`, () => {
      const path = heldLoadRepairsPath(dir);
      for (const run of [() => { expect(alerted().ids).toEqual([]); }, () => holdLoadRepairs(dir, holding('a'), 'Alice', '/srv/store')]) {
        writeFileSync(path, text);
        run();
        const aside = readdirSync(dir).filter((name) => name.includes('.unreadable-'));
        expect(aside).toHaveLength(1);
        expect(readFileSync(join(dir, aside[0]!), 'utf8')).toBe(text);
        expect(printed.some((line) => line.includes(join(dir, aside[0]!)))).toBe(true);
        rmSync(join(dir, aside[0]!));
      }
      expect(alerted().ids).toEqual(['a']);
    });
  }

  test("a file that can't be read or written throws nowhere, and the failed start says its lines are the only notice", () => {
    mkdirSync(heldLoadRepairsPath(dir));
    expect(alerted().ids).toEqual([]);
    expect(printed.join('\n')).toContain('so the next start tries again');
    holdLoadRepairs(dir, holding('a'), 'Alice', '/srv/store');
    expect(printed.join('\n')).toContain('these lines are its only notice');
    expect(existsSync(heldLoadRepairsPath(dir))).toBe(true);
  });

  test('an alert that throws keeps the whole file for the next start', () => {
    holdLoadRepairs(dir, holding('a', 'b'), 'Alice', '/srv/store');
    let sent = 0;
    alertHeldLoadRepairs(dir, () => { if (++sent === 2) throw new Error('no sink'); });
    expect(sent).toBe(2);
    expect(alerted().ids).toEqual(['a', 'b']);
  });
});

describe('the host, when its start fails after its load repaired the store', () => {
  // `start` fails AgentFramework.create, after it has loaded the agents;
  // `setup` fails the first step the host takes once create has returned.
  const EXTENSION = `
import { existsSync, readFileSync } from 'node:fs';
export function register(api, { failAt }) {
  api.registerModule(() => {
    const fail = existsSync(failAt) ? readFileSync(failAt, 'utf8') : '';
    return {
      name: 'start-failure-probe',
      getTools() {
        if (fail === 'setup' && new Error().stack.includes('listToolClasses')) throw new Error('injected setup failure');
        return [];
      },
      async start() { if (fail === 'start') throw new Error('injected start failure'); },
      async stop() {},
      async handleToolCall() { return { success: false, error: 'no tools' }; },
      async onProcess() { return {}; },
    };
  });
}
`;

  const quietEnv = () => {
    const { CONNECTOME_OPS_WEBHOOK: _, ...env } = process.env;
    return env;
  };

  async function hostWith(failing: string) {
    const data = join(dir, 'data');
    mkdirSync(data);
    const sessions = new SessionManager(data);
    const store = sessions.getStorePath(sessions.createSession().id);
    await makeRepairStore(store);
    const failAt = join(dir, 'fail-at');
    writeFileSync(failAt, failing);
    writeFileSync(join(dir, 'probe.mjs'), EXTENSION);
    const recipe = join(dir, 'recipe.json');
    writeFileSync(recipe, JSON.stringify({
      name: 'Failed start test',
      agent: { name: 'agent', provider: 'mock', systemPrompt: 'This test does not infer.' },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
      extensions: { probe: { kind: 'module', path: join(dir, 'probe.mjs'), config: { failAt } } },
    }));
    // Batch mode with no input: a start that succeeds stops at once.
    const start = async () => {
      const host = Bun.spawn([process.execPath, INDEX, recipe], {
        cwd: dir, env: { ...quietEnv(), DATA_DIR: data }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: 40_000,
      });
      const stderr = await host.stderr.text();
      return { code: await host.exited, stderr };
    };
    const alerts = () => {
      const log = join(dir, 'logs', 'failures.log');
      if (!existsSync(log)) return [];
      return readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((record) => record.kind === 'memory-load-repair');
    };
    return { data, store, recipe, failAt, start, alerts };
  }

  test('the repair is printed with the failure and kept, and the next good start alerts it once', async () => {
    const { data, store, failAt, start, alerts } = await hostWith('start');
    const held = heldLoadRepairsPath(data);

    const failed = await start();
    expect(failed.code, failed.stderr).toBe(1);
    expect(failed.stderr).toContain('injected start failure');
    expect(failed.stderr).toContain("agent's memory changed at load");
    expect(alerts()).toEqual([]);
    const kept = readFileSync(held, 'utf8');

    // The repair is in the store, so a second failure has none of its own.
    expect((await start()).code).toBe(1);
    expect(readFileSync(held, 'utf8')).toBe(kept);

    rmSync(failAt);
    const good = await start();
    expect(good.code, good.stderr).toBe(0);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatchObject({ agent: 'agent', store, dropped: [{ id: 'L2-x', reason: 'names-missing' }] });
    expect(existsSync(held)).toBe(false);

    expect((await start()).code).toBe(0);
    expect(alerts()).toHaveLength(1);
  }, 180_000);

  test("a repair is kept too when the host's setup fails after create, and a kept one isn't sent by a start that fails there", async () => {
    const { data, failAt, start, alerts } = await hostWith('setup');
    for (let run = 0; run < 2; run++) {
      const failed = await start();
      expect(failed.code, failed.stderr).toBe(1);
      expect(failed.stderr).toContain('injected setup failure');
      expect(alerts()).toEqual([]);
      expect(JSON.parse(readFileSync(heldLoadRepairsPath(data), 'utf8')).repairs).toHaveLength(1);
    }
    rmSync(failAt);
    expect((await start()).code).toBe(0);
    expect(alerts()).toHaveLength(1);
    expect(existsSync(heldLoadRepairsPath(data))).toBe(false);
  }, 180_000);

  test("a session switch's repair is kept when the switch fails, and the next switch that succeeds alerts it", async () => {
    const { data, store, recipe, failAt, alerts } = await hostWith('');
    const sessions = new SessionManager(data);
    const repaired = sessions.getActiveSession()!;
    sessions.setActiveSession(sessions.createSession('other').id);
    const host = Bun.spawn([process.execPath, INDEX, recipe, '--headless'], {
      cwd: dir, env: { ...quietEnv(), DATA_DIR: data }, stdout: 'ignore', stderr: 'ignore',
    });
    const switchTo = async (name: string) => {
      const socket = await connectWhenAccepting(join(data, 'ipc.sock'), { timeoutMs: 20_000 });
      const deadline = setTimeout(() => socket.destroy(), 20_000);
      try {
        socket.write(JSON.stringify({ type: 'command', command: `/session switch ${name}`, corrId: 'switch' }) + '\n');
        for await (const line of createInterface({ input: socket })) {
          const event = JSON.parse(line);
          if (event.corrId === 'switch' && event.type === 'command-done') return event as Record<string, unknown>;
        }
        throw new Error('the host closed the socket without an answer');
      } finally {
        clearTimeout(deadline);
        socket.destroy();
      }
    };
    try {
      // Up, then failing: the switch is what fails, not the start.
      (await connectWhenAccepting(join(data, 'ipc.sock'), { timeoutMs: 20_000 })).destroy();
      writeFileSync(failAt, 'start');
      expect(await switchTo(repaired.name)).toHaveProperty('error', 'injected start failure');
      expect(existsSync(heldLoadRepairsPath(data))).toBe(true);
      expect(alerts()).toEqual([]);
      rmSync(failAt);
      expect(await switchTo('other')).not.toHaveProperty('error');
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]).toMatchObject({ agent: 'agent', store });
      expect(existsSync(heldLoadRepairsPath(data))).toBe(false);
    } finally {
      host.kill('SIGKILL');
      await host.exited;
    }
  }, 90_000);
});
