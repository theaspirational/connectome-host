/** The checks of a sealed build before anything restarts into it. */
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { removeTree } from '../update/data-swap.js';
import { buildApp, releasedApp, visible } from './store.js';

const PARSE_MS = 120_000;
const START_MS = 90_000;
const TOLD = 2_500;

/** The tail of what a program printed, for the agent. */
const tail = (text: string): string => {
  const clean = visible(text.trim());
  return clean.length > TOLD ? `…${clean.slice(-TOLD)}` : clean;
};
/** Nothing of the host's environment, which holds keys. */
const cleanEnv = (home: string): Record<string, string> => ({ PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, TMPDIR: home, LC_ALL: 'C.UTF-8', NO_COLOR: '1', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' });
const runtime = (): string[] => [process.execPath, '--no-install', '--no-env-file', '--config=/dev/null'];

/** `argv` in a folder of its own, at most `ms`: what it printed where it failed, or null. */
async function failing(argv: string[], home: string, env: Record<string, string>, ms: number, clean = (text: string): string => text): Promise<string | null> {
  const child = Bun.spawn(argv, { cwd: home, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  let late = false;
  const timer = setTimeout(() => { late = true; child.kill('SIGKILL'); }, ms);
  const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(timer);
  return late ? `It did not end within ${ms / 1000} seconds. ${tail(clean(`${out}\n${err}`))}` : status === 0 ? null : tail(clean(`${out}\n${err}`));
}

async function inHome<T>(run: (home: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'own-code-'));
  try { return await run(home); } finally { removeTree(home); }
}

/**
 * Whether the whole program of a build can be put together: every file is read, every import is found and has the name that is
 * asked for. Nothing of the build runs, a macro neither, so this may go before anybody has agreed to it.
 */
export const fitsTogether = (root: string, build: string, extensions: readonly string[]): Promise<string | null> => inHome(async (home) => {
  const app = buildApp(root, build);
  return failing([...runtime(), 'build', '--target=bun', '--no-macros', '--external', '@opentui/core-*', '--outdir', join(home, 'out'),
    join(app, 'src', 'index.ts'), ...extensions], home, cleanEnv(home), PARSE_MS, (text) => withoutOthers(text, [app, realpathSync(app), releasedApp(root)]));
});

/**
 * What the bundler printed, without what it read elsewhere. It quotes the line that it stumbled over, and a change may name any file
 * of the computer in an import: nobody has agreed yet that the agent reads that.
 */
export function withoutOthers(text: string, programs: readonly string[]): string {
  return text.split(/\n\s*\n/).map((block) => {
    const at = [...block.matchAll(/^\s*at (.+?)(?::\d+)*$/gm)].map(([, path]) => path!);
    const other = at.find((path) => !programs.some((program) => path.startsWith(program + sep)));
    return other !== undefined ? `error: ${other} is no part of the program, and can't be imported` : at.length === 0 && /^\s*\d+ \|/m.test(block) ? '' : block;
  }).filter((block) => block !== '').join('\n\n');
}

/** A turn with a stand-in model needs no more than this of a recipe. */
const TRIAL_RECIPE = {
  name: 'Trial of a build',
  agent: { name: 'trial', provider: 'mock', model: 'mock', systemPrompt: 'A trial.' },
  modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
};
const SAID = 'Say something.';

/**
 * Runs the build: it loads the agent's extensions, starts on an empty folder with a stand-in model, takes one message, answers
 * it and stops. It gets none of the agent's keys, conversation or connectors. Only for a build that may run.
 */
export const standsIn = (root: string, build: string, extensions: readonly string[]): Promise<string | null> => inHome(async (home) => {
  const app = buildApp(root, build), env = cleanEnv(home), data = join(home, 'd'), recipe = join(home, 'recipe.json');
  for (const extension of extensions) {
    const fault = await failing([...runtime(), '-e', `await import(${JSON.stringify(extension)}); process.exit(0);`], home, env, START_MS);
    if (fault !== null) return `Its extension doesn't load. ${fault}`;
  }
  writeFileSync(recipe, JSON.stringify(TRIAL_RECIPE));
  const child = Bun.spawn([...runtime(), join(app, 'src', 'index.ts'), recipe, '--headless', '--exit-when-idle'],
    { cwd: home, env: { ...env, DATA_DIR: data, CONNECTOME_UPDATE_CHECK: '0' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const printed = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const timer = setTimeout(() => child.kill('SIGKILL'), START_MS);
  const talk = converse(join(data, 'ipc.sock'), () => child.exitCode !== null || child.signalCode !== null);
  const status = await child.exited;
  clearTimeout(timer);
  const answered = await talk, text = tail((await printed).join('\n'));
  if (child.signalCode !== null) return `With a stand-in model it did not answer a message and stop within ${START_MS / 1000} seconds. ${text}`;
  if (status !== 0) return `With a stand-in model it ended with status ${status}. ${text}`;
  return answered ? null : `With a stand-in model it gave no answer to a message. ${text}`;
});

/** Sends one message over the host's socket, and says whether an answer came before the host ended. */
async function converse(path: string, over: () => boolean): Promise<boolean> {
  while (!over()) {
    const answered = await new Promise<boolean | null>((done) => {
      const socket = createConnection(path);
      let text = '', sent = false;
      socket.setEncoding('utf8');
      socket.on('connect', () => {
        sent = true;
        socket.write(`${JSON.stringify({ type: 'subscribe', events: ['*'] })}\n${JSON.stringify({ type: 'text', content: SAID })}\n`);
      });
      socket.on('data', (chunk) => { text += chunk; });
      socket.on('error', () => {});
      socket.on('close', () => done(sent ? /"type":"inference:completed"/.test(text) : null));
    });
    if (answered !== null) return answered;
    await wait(100);
  }
  return false;
}
