// modules.workspace beside Bundle Memory: allowed where no mount and no setting of it reaches the memory folder, the session
// store or the private clones of a publication; and what the workspace and agent.strategy.maxMessageTokens do for tool results.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceModule, type AgentFramework, type McplServerConfig, type Module } from '@animalabs/agent-framework';
import { isolateMemoryTools } from '../extensions/bundle-memory/dispatch.js';
import { publicationScratchPath } from '../extensions/bundle-memory/okfy.js';
import { buildWorkspaceMounts, workspaceConfig } from '../src/workspace-mounts.js';
import { validateRecipe, type RecipeModules } from '../src/recipe.js';
import { closeHosts, noChange, prose, text, v1Host } from './fixtures/v1-host.js';

let root: string;
const at = (...parts: string[]) => join(root, ...parts);
const cwd = process.cwd();
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-workspace-')));
  for (const dir of ['agent/memory/.git', 'agent/memory/notes', 'agent/memory-1a2b3c4d/.git', 'agent/work', 'data/sessions/one', 'data/sessions/two', 'run']) mkdirSync(at(dir), { recursive: true });
});
afterEach(async () => { process.chdir(cwd); await closeHosts(); rmSync(root, { recursive: true, force: true }); });

/** The start check of a recipe with this `modules.workspace`: its refusal, or null. */
function refusal(workspace: unknown, more: { readMain?: boolean; session?: string } = {}): string | null {
  const memory = at('agent/memory');
  const recipe = { agent: { strategy: { type: 'bundle-memory' } }, extensions: { 'bundle-memory': {} },
    modules: workspace === undefined ? {} : { workspace } } as never;
  const server: McplServerConfig = { id: 'memory', toolPrefix: 'memory', command: at('okfy-mcp'), args: ['serve', memory],
    enabledTools: ['okfy_show', 'okfy_query', 'okfy_write'] };
  try {
    isolateMemoryTools(recipe, [server], memory, at('data/sessions/one'), {}, more.readMain ?? true, more.session ?? memory);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}
const mount = (path: string) => ({ mounts: [{ name: 'files', path }] });

describe('the start check', () => {
  test('off is as before; a mount of a folder of its own is taken, one that is not there yet too', () => {
    expect(refusal(false)).toBeNull();
    expect(refusal(mount(at('agent/work')))).toBeNull();
    expect(refusal(mount(at('agent/not-made-yet/files')))).toBeNull();
    // A name that only begins like the memory's.
    expect(refusal(mount(at('agent/memory-of-the-trip')))).toBeNull();
  });

  test('a mount that is the memory, lies in it or holds it is refused, and so is one of another session\'s memory', () => {
    for (const path of ['agent/memory', 'agent/memory/notes', 'agent/memory/new-folder', 'agent', '.', 'agent/memory-1a2b3c4d', 'agent/memory-1a2b3c4d/core']) {
      expect(refusal(mount(at(path))), path).toContain(`modules.workspace mount "files" (${at(path).replace(/\/\.$/, '')}) reaches the memory folder`);
    }
    expect(refusal(mount('/'))).toContain('reaches the memory folder');
    expect(refusal(mount(at('agent/memory')), { session: at('agent/memory-1a2b3c4d') })).toContain('reaches the memory folder');
  });

  test('the session store, the others beside it and the private clones of a publication too', () => {
    for (const path of ['data', 'data/sessions', 'data/sessions/one', 'data/sessions/one/config', 'data/sessions/two']) {
      expect(refusal(mount(at(path))), path).toContain('reaches the Host session store');
    }
    expect(refusal(mount(join(publicationScratchPath(at('agent/memory')), 'x')))).toContain('reaches the private clones of the memory');
    expect(refusal(mount(join(publicationScratchPath(at('agent/memory')), 'x')), { readMain: false })).toBeNull();
  });

  test('a symlink is followed, in the mount\'s path and in the memory\'s', () => {
    symlinkSync(at('agent/memory/notes'), at('agent/work/link'));
    symlinkSync(at('agent'), at('elsewhere'));
    expect(refusal(mount(at('agent/work/link')))).toContain(`mount "files" (${at('agent/memory/notes')}) reaches the memory folder`);
    expect(refusal(mount(at('elsewhere/memory/new-folder')))).toContain('reaches the memory folder');
    expect(refusal(mount(at('elsewhere/work')))).toBeNull();
    // A link to a folder that the memory does not have yet.
    symlinkSync('../memory/later', at('agent/work/later'));
    expect(refusal(mount(at('agent/work/later')))).toContain(`mount "files" (${at('agent/memory/later')}) reaches the memory folder`);
    symlinkSync(at('agent/work/loop'), at('agent/work/loop'));
    // What cannot be looked at is taken by its words, as before.
    for (const path of [at('agent/work/loop'), at('agent/work/loop/x'), '/' + 'a'.repeat(300), '/etc/hostname/x']) expect(refusal(mount(path))).toBeNull();
  });

  test('the settings that reach every file, or the store: outsideMounts and configMount', () => {
    for (const outsideMounts of ['read-only', 'read-write']) {
      expect(refusal({ ...mount(at('agent/work')), outsideMounts })).toContain('modules.workspace.outsideMounts lets the file tools reach the memory folder');
    }
    expect(refusal({ ...mount(at('agent/work')), configMount: true })).toContain('modules.workspace.configMount is a mount inside the Host session store');
    expect(refusal({ ...mount(at('agent/work')), configMount: false })).toBeNull();
  });

  test('on without mounts, and left out: the Host\'s own two mounts are checked the same way', () => {
    process.chdir(at('run'));
    // The two are the Host's: a change there has to come here too.
    expect(buildWorkspaceMounts(true, at('data/sessions/one'))!.map(({ name, path }) => [name, path])).toEqual([['input', at('run/input')], ['products', at('run/output')]]);
    for (const workspace of [true, undefined]) expect(refusal(workspace)).toBeNull();
    symlinkSync(at('agent/memory'), at('run/output'));
    for (const workspace of [true, undefined]) expect(refusal(workspace)).toContain('modules.workspace mount "products"');
    expect(refusal(false)).toBeNull();
  });
});

describe('tool results', () => {
  const LONG = 40_000;
  /** Six results of one round, each within the framework's own limit of one result (24000 characters) once cut to it. */
  const files: Module = {
    name: 'files', async start() {}, async stop() {}, async onProcess() { return {}; },
    getTools: () => [{ name: 'dump', description: 'Synthetic.', inputSchema: { type: 'object', properties: { n: { type: 'number' } } as never } }],
    async handleToolCall(call) { return { success: true, data: `DUMP-${(call.input as { n: number }).n} ` + 'x'.repeat(LONG) }; },
  };
  const shown = async (more: { maxMessageTokens?: number; toolResultDirectory?: string; modules?: Module[] }, made: (framework: AgentFramework) => void = () => {}) => {
    const h = await v1Host({ contextBudgetTokens: 160_000, ...more, modules: [files, ...(more.modules ?? [])] });
    made(h.fw);
    h.scripted.ordinary.push(() => [1, 2, 3, 4, 5, 6].map((n) => ({ type: 'tool_use', id: `call-${n}`, name: 'files--dump', input: { n } })) as never, () => text('Read.'));
    await h.turn('HELLO: read all six.');
    const results = h.cm.getAllMessages().flatMap((m) => m.content).filter((b) => b.type === 'tool_result');
    expect(results).toHaveLength(6);
    return { h, chars: results.reduce((sum, b) => sum + JSON.stringify((b as { content: unknown }).content).length, 0), results: JSON.stringify(results) };
  };

  test('maxMessageTokens 25000: all results of one round together take at most 100000 characters; without it each takes its own 24000', async () => {
    expect((await shown({})).chars).toBeGreaterThan(130_000);
    const { h, chars } = await shown({ maxMessageTokens: 25_000 });
    expect(chars).toBeLessThanOrEqual(101_000);
    expect(chars).toBeGreaterThan(60_000);
    // It cuts no message of a person.
    await h.turn('PERSON: ' + prose(30_000));
    expect(JSON.stringify(h.requests('stream').at(-1)!.messages)).toContain('PERSON: ' + prose(30_000));
  }, 60_000);

  test('without a workspace, and with a shell: each whole result is a file that the notice says how to read, and the window is reviewed as usual', async () => {
    const { h, results, chars } = await shown({ maxMessageTokens: 25_000, toolResultDirectory: at('data/tool-results') });
    expect(chars).toBeLessThanOrEqual(101_000);
    const paths = [...results.matchAll(/full content in a file\. Read them in your shell: tail -c \+\d+ '(\/[^']+\.txt)' \| head -c \d+/g)].map((m) => m[1]!);
    expect(paths.map((path) => readFileSync(path, 'utf8').slice(0, 7))).toEqual([1, 2, 3, 4, 5, 6].map((n) => `DUMP-${n} `));
    for (const path of paths) expect(readFileSync(path, 'utf8')).toHaveLength(LONG + 7);
    h.scripted.reviews.push(noChange('Decided: RECORD-ONE.'));
    expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: true });
    expect(h.strategy.getReviewedThroughSequence()).toBe(h.cm.getAllMessages().at(-1)!.sequence);
  }, 60_000);

  test('with a workspace the whole result is kept as a file of a mount, the agent can write there, and the window is reviewed as usual', async () => {
    const recipe = validateRecipe({ name: 'w', agent: { model: 'm', systemPrompt: '' }, modules: { workspace: mount(at('agent/work')) } });
    expect(refusal(recipe.modules!.workspace)).toBeNull();
    const workspace = new WorkspaceModule(workspaceConfig(recipe.modules!.workspace as RecipeModules['workspace'], at('data/sessions/one'))!);
    const { h, results } = await shown({ maxMessageTokens: 25_000, modules: [workspace] }, (framework) => workspace.initStore(framework.getStore()));
    expect(results).toContain('files/');
    // The cut result names the file, and the file holds all of it.
    const [path] = /files\/[\w./-]+\.txt/.exec(results)!;
    const read = await workspace.handleToolCall({ id: 'r', name: 'read', input: { path } } as never);
    expect(JSON.stringify(read)).toContain('DUMP-1 ' + 'x'.repeat(LONG));
    h.scripted.ordinary.push(() => [{ type: 'tool_use', id: 'w', name: 'workspace--write', input: { path: 'files/plan.md', content: 'Thursday.' } }] as never, () => text('Written.'));
    await h.turn('WRITE: keep the plan.');
    expect(JSON.stringify(h.cm.getAllMessages().at(-2)!.content)).not.toContain('"isError":true');
    h.scripted.reviews.push(noChange('Decided: RECORD-ONE.'));
    expect(await h.strategy.triggerMemoryReview()).toMatchObject({ ok: true });
    expect(h.strategy.getReviewedThroughSequence()).toBe(h.cm.getAllMessages().at(-1)!.sequence);
  }, 60_000);
});
