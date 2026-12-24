import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { handleCommand } from '../src/commands.js';
import { SessionManager } from '../src/session-manager.js';
import { operatorWorkRunning, trackOperatorWork } from '../src/session-switch.js';

type App = Parameters<typeof handleCommand>[1];

const REPO = join(import.meta.dir, '..');
const REFUSAL = 'A second chat can\'t be created: this agent uses Bundle Memory, and one memory bundle supports only one ' +
  'session. Nothing changed; the current session goes on.';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bundle-session-new-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function contents(dir: string): string[] {
  return readdirSync(dir, { recursive: true }).map(String).sort().map((entry) => {
    const path = join(dir, entry);
    const stat = statSync(path);
    return stat.isFile() ? `${entry} ${stat.mtimeMs}: ${readFileSync(path, 'hex')}` : `${entry}/`;
  });
}

function fixture(strategy?: { type: string }) {
  const sessions = new SessionManager(join(root, 'data'));
  const session = sessions.createSession('Lantern');
  const store = JsStore.create({ path: sessions.getStorePath(session.id) });
  store.registerState({ id: 'messages', strategy: 'append_log' });
  store.appendToStateJson('messages', { text: 'a fictional message' });
  store.sync();
  store.close();
  mkdirSync(join(root, 'bundle', 'notes'), { recursive: true });
  writeFileSync(join(root, 'bundle', 'notes', 'lantern.md'), 'A fictional note.');
  const checkpoints = new Map([['before', { branchName: 'main' }]]);
  const switched: string[] = [];
  const app = {
    // Anything else read of the framework is undefined, so a call to it would throw.
    framework: { getHostModeStatus: () => ({ quiesced: false, activeTurnAgents: ['agent'] }) },
    sessionManager: sessions,
    recipe: { name: 'fictional', agent: { systemPrompt: 'Fictional.', ...(strategy ? { strategy } : {}) } },
    branchState: { checkpoints },
    switchSession: async (id: string) => { switched.push(id); },
  } as unknown as App;
  return { app, sessions, session, checkpoints, switched };
}

describe('/session new with Bundle Memory', () => {
  for (const command of ['/session new', '/session new Second chat', '/session create', '/session create Second chat']) {
    test(`${command} says why no second chat is made, and changes nothing`, () => {
      const { app, sessions, session, checkpoints, switched } = fixture({ type: 'bundle-memory' });
      const before = contents(root);

      expect(handleCommand(command, app)).toEqual({ lines: [{ text: REFUSAL, style: 'system' }], refused: true });

      expect(contents(root)).toEqual(before);
      expect(sessions.listSessions().map((s) => s.id)).toEqual([session.id]);
      expect(sessions.getActiveSession()?.id).toBe(session.id);
      expect([...checkpoints.keys()]).toEqual(['before']);
      expect(switched).toEqual([]);
    });
  }

  test('gives the same answer while other work runs, and leaves that work running', async () => {
    const { app } = fixture({ type: 'bundle-memory' });
    let finish = () => {};
    const work = trackOperatorWork(app, '/checkout', new Promise<string>((resolve) => { finish = () => resolve('done'); }));

    expect(handleCommand('/session new', app).lines.map((line) => line.text)).toEqual([REFUSAL]);

    expect(operatorWorkRunning(app)).toBe(true);
    finish();
    expect(await work).toBe('done');
  });
});

describe('/session new with any other strategy still makes a session and switches to it', () => {
  for (const strategy of [undefined, { type: 'autobiographical' }, { type: 'passthrough' }, { type: 'frontdesk' }, { type: 'some-extension' }]) {
    test(strategy?.type ?? 'no strategy in the recipe', () => {
      const { app, sessions, session, checkpoints } = fixture(strategy);
      const result = handleCommand('/session new Second chat', app);
      const made = sessions.findSession('Second chat');
      expect(made).not.toBeNull();
      expect(made?.id).not.toBe(session.id);
      expect(result.switchToSessionId).toBe(made!.id);
      expect(result.refused).toBeUndefined();
      expect(sessions.listSessions()).toHaveLength(2);
      expect(checkpoints.size).toBe(0);
    });
  }
});

describe('a real host with a mock provider', () => {
  // Registers the type name only: the real extension needs an OKFy bundle server.
  const EXTENSION = `import { PassthroughStrategy } from ${JSON.stringify(Bun.resolveSync('@animalabs/context-manager', REPO))};
export function register(api) { api.registerStrategy('bundle-memory', () => new PassthroughStrategy()); }
`;

  async function run(type: string, input: string): Promise<{ code: number; out: string; err: string }> {
    const extension = join(root, 'extension.ts');
    const recipe = join(root, 'recipe.json');
    writeFileSync(extension, EXTENSION);
    writeFileSync(recipe, JSON.stringify({
      name: 'fictional',
      agent: { name: 'agent', provider: 'mock', systemPrompt: 'Fictional.', strategy: { type } },
      extensions: { 'bundle-memory': { kind: 'strategy', path: extension } },
      modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, webui: false },
    }));
    const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', join(REPO, 'src', 'index.ts'), recipe], {
      cwd: root,
      env: {
        PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, TMPDIR: root, DATA_DIR: join(root, 'data'),
        CONNECTOME_UPDATE_CHECK: '0',
      },
      stdin: new Blob([input]), stdout: 'pipe', stderr: 'pipe', timeout: 60_000,
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { code, out, err };
  }

  test('Bundle Memory: a first start makes its session, /session new is refused, and the next start opens the same session', async () => {
    const first = await run('bundle-memory', '/session new Second chat\n/session list\n');
    expect(first.code, first.err).toBe(0);
    expect(first.out).toContain(REFUSAL);
    expect(first.out).toContain('--- Sessions (1) ---');
    expect(first.out).not.toContain('Session switched.');
    const sessions = new SessionManager(join(root, 'data'));
    const active = sessions.getActiveSession();
    expect(sessions.listSessions().map((s) => s.id)).toEqual([active!.id]);

    const second = await run('bundle-memory', '/session list\n');
    expect(second.code, second.err).toBe(0);
    expect(sessions.listSessions().map((s) => s.id)).toEqual([active!.id]);
    expect(sessions.getActiveSession()?.id).toBe(active!.id);
  }, 150_000);

  test('control: another strategy on the same host switches to a second session', async () => {
    const { code, out, err } = await run('passthrough', '/session new Second chat\n/session list\n');
    expect(code, err).toBe(0);
    expect(out).toContain('Session switched.');
    expect(out).toContain('--- Sessions (2) ---');
    expect(new SessionManager(join(root, 'data')).getActiveSession()?.name).toBe('Second chat');
  }, 90_000);
});
