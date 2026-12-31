import { describe, test, expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FleetModule } from '../src/modules/fleet-module.js';
import { connectWhenAccepting } from './ipc-connect.js';
import { processEnded } from './process-ended.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

interface ToolResultLike {
  success?: boolean;
  isError?: boolean;
  error?: string;
}

describe('FleetModule — no-subfleets invariant', () => {
  let tmpDir: string;
  const activeFleets: FleetModule[] = [];
  let launches = 0;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'fkm-no-subfleets-'));
  });

  afterAll(async () => {
    await Promise.all(activeFleets.map((f) => f.stop().catch(() => { })));
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { }
  }, 30_000);

  async function runLaunch(recipeBody: object): Promise<ToolResultLike> {
    const name = `child-${++launches}`;
    const recipePath = join(tmpDir, `recipe-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(recipePath, JSON.stringify(recipeBody), 'utf-8');

    const fleet = new FleetModule({
      childRuntimePath: 'bun',
      childIndexPath: join(TEST_DIR, 'mock-headless-child.ts'),
      gracefulShutdownMs: 1_000,
      sigtermEscalationMs: 500,
    });
    activeFleets.push(fleet);
    const result = await fleet.handleToolCall({
      id: 'test-call',
      name: 'launch',
      input: {
        name,
        recipe: recipePath,
        dataDir: join(tmpDir, name),
      },
    }) as ToolResultLike;

    return result;
  }

  test('recipe with modules.fleet=true is rejected', async () => {
    const result = await runLaunch({
      name: 'NestedFleetTrue',
      agent: { name: 'inner', systemPrompt: 'x' },
      modules: {
        fleet: true,
        subagents: false,
        lessons: false,
        retrieval: false,
        wake: false,
        workspace: false,
      },
    });
    expect(result.success).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.error).toContain('nested fleets are not supported');
  });

  test('recipe with modules.fleet object is rejected', async () => {
    const result = await runLaunch({
      name: 'NestedFleetObject',
      agent: { name: 'inner', systemPrompt: 'x' },
      modules: {
        fleet: { children: [] },
        subagents: false,
        lessons: false,
        retrieval: false,
        wake: false,
        workspace: false,
      },
    });
    expect(result.success).toBe(false);
    expect(result.isError).toBe(true);
    expect(result.error).toContain('nested fleets are not supported');
  });

  test('a recipe with a fleet module that fits its own model but not this host\'s MODEL is still rejected as a nested fleet', async () => {
    const model = process.env.MODEL;
    process.env.MODEL = 'claude-haiku-4-5';
    try {
      const result = await runLaunch({
        name: 'NestedFleetUnfit',
        agent: { name: 'inner', systemPrompt: 'x', model: 'claude-opus-4-6', maxTokens: 100_000 },
        modules: { fleet: true, subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('nested fleets are not supported');
    } finally {
      if (model === undefined) delete process.env.MODEL; else process.env.MODEL = model;
    }
  });

  test('a recipe with a fleet module whose system prompt can\'t be fetched is still rejected as a nested fleet', async () => {
    const result = await runLaunch({
      name: 'NestedFleetUnfetchable',
      agent: { name: 'inner', systemPrompt: 'http://127.0.0.1:9/prompt.txt' },
      modules: { fleet: true, subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('nested fleets are not supported');
  });

  test('recipe without fleet module is accepted and launched', async () => {
    const result = await runLaunch({
      name: 'PlainChild',
      agent: { name: 'inner', systemPrompt: 'x' },
      modules: {
        subagents: false,
        lessons: false,
        retrieval: false,
        wake: false,
        workspace: false,
      },
    });
    expect(result.success).toBe(true);
  });

  test('recipe with modules.fleet=false is accepted and launched (explicit opt-out is fine)', async () => {
    const result = await runLaunch({
      name: 'ExplicitlyDisabledFleet',
      agent: { name: 'inner', systemPrompt: 'x' },
      modules: {
        fleet: false,
        subagents: false,
        lessons: false,
        retrieval: false,
        wake: false,
        workspace: false,
      },
    });
    expect(result.success).toBe(true);
  });

  test('a recipe whose modules.fleet is a list, which no host accepts, is left to the child to refuse', async () => {
    const result = await runLaunch({ name: 'FleetList', agent: { name: 'inner', systemPrompt: 'x' }, modules: { fleet: [] } });
    expect(result.error ?? '').not.toContain('nested fleets are not supported');
  });

  test('a recipe with a fleet module is rejected as one, not for the data directory, where another child runs', async () => {
    const plain = { name: 'Plain', agent: { name: 'inner', systemPrompt: 'x' }, modules: {} };
    expect((await runLaunch(plain)).success).toBe(true);
    const [recipe, dataDir] = [join(tmpDir, 'sharing.json'), join(tmpDir, `child-${launches}`)];
    writeFileSync(recipe, JSON.stringify({ ...plain, modules: { fleet: true } }));
    const result = await activeFleets.at(-1)!.handleToolCall({
      id: 'sharing', name: 'launch', input: { name: 'sharing', recipe, dataDir },
    }) as ToolResultLike;
    expect(result.error).toContain('nested fleets are not supported');
    expect(result.error).not.toContain('fleet--kill');
  });

  /** A started fleet with one autoStart entry, whose env alone sets the variable that its nested recipe needs. */
  async function fleetWithEntry(name: string, children?: object): Promise<{ fleet: FleetModule; recipe: string; dataDir: string }> {
    const recipe = join(tmpDir, `${name}.json`);
    const dataDir = join(tmpDir, name);
    writeFileSync(recipe, JSON.stringify({
      name: 'Nested',
      agent: { name: 'inner', systemPrompt: '${NO_SUBFLEETS_ENTRY_ONLY}' },
      modules: { fleet: true, subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
    }));
    const fleet = new FleetModule({
      childRuntimePath: process.execPath,
      childIndexPath: join(TEST_DIR, 'mock-headless-child.ts'),
      gracefulShutdownMs: 1_000,
      sigtermEscalationMs: 500,
      autoStart: [{ name, recipe, dataDir, env: { NO_SUBFLEETS_ENTRY_ONLY: 'set' } }],
    });
    activeFleets.push(fleet);
    await fleet.start({
      getState: () => children === undefined ? null : { children },
      setState: () => {},
    } as unknown as Parameters<FleetModule['start']>[0]);
    return { fleet, recipe, dataDir };
  }

  test('a recipe with a fleet module that needs its fleet entry\'s env to load is rejected before anything starts', async () => {
    expect(process.env.NO_SUBFLEETS_ENTRY_ONLY).toBeUndefined();
    const logged: string[] = [];
    const errors = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    try {
      const { fleet, recipe, dataDir } = await fleetWithEntry('entry-env');
      fleet.launchAutoStart();
      for (const until = Date.now() + 20_000; fleet.autoStartLaunching().size > 0; await Bun.sleep(10)) {
        if (Date.now() > until) throw new Error('timed out waiting for the launch to end');
      }
      expect(logged).toEqual([expect.stringContaining(
        `autoStart "entry-env" failed: Nothing was launched: the recipe at ${recipe} declares a 'fleet' module of its own`)]);
      const restartHost = "then restart this host, which then launches 'entry-env' with its entry's env";
      expect(logged[0]).toContain(restartHost);
      const launched = await fleet.handleToolCall({
        id: 'launch', name: 'launch', input: { name: 'entry-env', recipe, dataDir },
      }) as ToolResultLike;
      expect(launched.error).toContain(restartHost);
      const elsewhere = await fleet.handleToolCall({
        id: 'elsewhere', name: 'launch', input: { name: 'entry-env', recipe, dataDir: `${dataDir}-2` },
      }) as ToolResultLike;
      expect(elsewhere.error).toContain(`then call fleet--launch again, which starts it in ${dataDir}-2 without its ` +
        `entry's env; a restart of this host launches it in ${dataDir} with that env`);
      expect(fleet.getChildren().size).toBe(0);
      expect(existsSync(dataDir)).toBe(false);
    } finally {
      errors.mockRestore();
    }
  }, 30_000);

  test('a running child whose recipe has a fleet module is reattached to by a restart, can be stopped, and isn\'t started again', async () => {
    const name = 'living';
    const dataDir = join(tmpDir, name);
    const socketPath = join(dataDir, 'ipc.sock');
    mkdirSync(dataDir);
    const running = Bun.spawn([process.execPath, join(TEST_DIR, 'mock-headless-child.ts')], {
      env: { ...process.env, DATA_DIR: dataDir }, stdio: ['ignore', 'ignore', 'ignore'], detached: true,
    });
    try {
      (await connectWhenAccepting(socketPath)).destroy();
      renameSync(socketPath, `${socketPath}.away`);
      const { fleet } = await fleetWithEntry(name, { [name]: {
        name, recipePath: join(tmpDir, `${name}.json`), dataDir, socketPath, pid: running.pid, status: 'ready',
        startedAt: Date.now(), exitedAt: null, lastEventAt: null, exitCode: null, exitReason: null,
        subscription: ['*'], autoRestart: false,
      } });
      expect(fleet.getChildren().get(name)!.exitReason).toStartWith('adoption unresolved;');
      const call = async (tool: string) => await fleet.handleToolCall({ id: tool, name: tool, input: { name } }) as ToolResultLike;

      const unreachable = await call('restart');
      expect(unreachable.error).toContain('nested fleets are not supported');
      expect(unreachable.error).toContain(`The earlier process of 'living' (pid ${running.pid}) may still be running`);
      expect(processEnded(running.pid)).toBe(false);

      renameSync(`${socketPath}.away`, socketPath);
      expect(await call('restart')).toMatchObject({ success: true, data: { pid: running.pid, status: 'ready' } });
      expect(await call('kill')).toMatchObject({ success: true });
      await running.exited;

      const pidPath = join(dataDir, 'headless.pid');
      writeFileSync(pidPath, String(running.pid));
      const again = await call('restart');
      expect(again.success).toBe(false);
      expect(again.error).not.toContain('may still be running');
      expect(readFileSync(pidPath, 'utf8')).toBe(String(running.pid));
      expect(again.error).toContain('nested fleets are not supported');
      expect(again.error).toContain("then call fleet--restart for 'living', which keeps its env");
      expect(fleet.getChildren().get(name)).toMatchObject({ pid: running.pid, process: null });
    } finally {
      running.kill('SIGKILL');
      await running.exited;
    }
  }, 30_000);
});
