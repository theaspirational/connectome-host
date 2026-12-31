import { describe, test, expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FleetModule } from '../src/modules/fleet-module.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = join(TEST_DIR, '..', 'src', 'index.ts');
const SECRET = 'value-only-in-the-childs-env';
const FLEET_ONLY = { fleet: true, subagents: false, lessons: false, retrieval: false, wake: false, workspace: false };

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

  /** The log line of the launch of an autoStart child, whose entry can set `env`, that fails. */
  async function failedAutoStart(name: string, recipe: string, childIndexPath: string): Promise<string> {
    delete process.env.NO_SUBFLEETS_TEST_VALUE;
    const written: string[] = [];
    const errors = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { written.push(args.map(String).join(' ')); });
    try {
      const fleet = new FleetModule({
        childRuntimePath: process.execPath,
        childIndexPath,
        gracefulShutdownMs: 1_000,
        sigtermEscalationMs: 500,
        autoStart: [{ name, recipe, dataDir: join(tmpDir, name), env: { NO_SUBFLEETS_TEST_VALUE: SECRET, ANTHROPIC_API_KEY: 'sk-test' } }],
      });
      activeFleets.push(fleet);
      await fleet.start({ getState: () => null, setState: () => {} } as unknown as Parameters<FleetModule['start']>[0]);
      fleet.launchAutoStart();
      const failed = (): string | undefined => written.find((line) => line.startsWith(`[fleet] autoStart "${name}" failed: `));
      for (const until = Date.now() + 20_000; failed() === undefined; await Bun.sleep(10)) {
        if (fleet.getChildren().get(name)?.status === 'ready') throw new Error('the child started');
        if (Date.now() > until) throw new Error('timed out waiting for the launch to fail');
      }
      expect(written.join('\n')).not.toContain(SECRET);
      return failed()!;
    } finally {
      errors.mockRestore();
    }
  }

  test('a recipe with a fleet module that loads only with its fleet entry\'s env is rejected before anything starts', async () => {
    const recipe = join(tmpDir, 'env-only.json');
    writeFileSync(recipe, JSON.stringify({
      name: '${NO_SUBFLEETS_TEST_VALUE}',
      agent: { name: 'inner', systemPrompt: '${NO_SUBFLEETS_TEST_VALUE}' },
      modules: FLEET_ONLY,
    }));
    const line = await failedAutoStart('env-only', recipe, join(TEST_DIR, 'mock-headless-child.ts'));
    expect(line).toContain(`Nothing was launched: the recipe at ${recipe} declares a 'fleet' module of its own`);
    expect(existsSync(join(tmpDir, 'env-only'))).toBe(false);
  }, 30_000);

  test('a child whose recipe the parent couldn\'t load refuses to start with a fleet module', async () => {
    let requests = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => ++requests === 1
        ? new Response('not yet', { status: 503 })
        : Response.json({
          name: '${NO_SUBFLEETS_TEST_VALUE}',
          agent: { name: 'inner', provider: 'mock', systemPrompt: 'x' },
          modules: { ...FLEET_ONLY, fleet: { children: [] } },
        }),
    });
    try {
      const line = await failedAutoStart('unseen', `http://127.0.0.1:${server.port}/recipe.json`, INDEX_PATH);
      expect(requests).toBe(2);
      expect(line).toContain('This host is a fleet child, and its recipe declares a \'fleet\' module of its own');
      expect(line).toContain('nested fleets are not supported');
      expect(readFileSync(join(tmpDir, 'unseen', 'startup.log'), 'utf8')).not.toContain(SECRET);
      expect(existsSync(join(tmpDir, 'unseen', '.recipe.json'))).toBe(false);
    } finally {
      await server.stop(true);
    }
  }, 30_000);

  test('what a fleet child starts doesn\'t inherit the mark of a fleet child, so a host among them may run a fleet', async () => {
    const dir = mkdtempSync(join(tmpDir, 'mark-'));
    const seen = join(dir, 'seen');
    const extension = join(dir, 'extension.ts');
    writeFileSync(extension, `import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(seen)}, execFileSync('sh', ['-c', 'echo "\${CONNECTOME_FLEET_CHILD-unset}"']));
process.exit(0);
`);
    const recipe = join(dir, 'recipe.json');
    writeFileSync(recipe, JSON.stringify({
      name: 'Marked',
      agent: { name: 'inner', provider: 'mock', systemPrompt: 'x' },
      modules: { ...FLEET_ONLY, fleet: false },
      extensions: { probe: { kind: 'strategy', path: extension } },
    }));
    const host = Bun.spawn([process.execPath, INDEX_PATH, recipe, '--headless'], {
      cwd: dir,
      env: { ...process.env, DATA_DIR: join(dir, 'data'), CONNECTOME_FLEET_CHILD: '1' },
      stdout: 'ignore',
      stderr: 'inherit',
    });
    await host.exited;
    expect(readFileSync(seen, 'utf8')).toBe('unset\n');
  }, 30_000);
});
