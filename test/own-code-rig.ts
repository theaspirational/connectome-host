/** An install whose agent may change its own code, with its service and a stand-in model, for the own-code tests. */
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { approve, readRequest, sourceDir } from '../src/own-code/store.js';
import { moveCurrent, readCurrent, writeJsonAtomic } from '../src/update/contract.js';
import { installCommandText } from '../src/cli/install-command.js';
import { entryPointText } from '../src/update/setup.js';

const HOST = resolve(import.meta.dir, '..');
const LEFT_OUT = new Set(['.bin', '.cache', 'typescript', 'bun-types', '@types', '@typescript']);

function linkTree(from: string, to: string, leftOut: ReadonlySet<string> = new Set()): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (leftOut.has(entry.name) || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) linkTree(join(from, entry.name), join(to, entry.name));
    else linkSync(join(from, entry.name), join(to, entry.name));
  }
}

/** A released program in `dir`, as an installer lays it out. */
export function makeApp(dir: string): string {
  for (const part of ['src', 'extensions']) cpSync(join(HOST, part), join(dir, part), { recursive: true });
  cpSync(join(HOST, 'package.json'), join(dir, 'package.json'));
  linkTree(join(HOST, 'node_modules'), join(dir, 'node_modules'), LEFT_OUT);
  // The parts that a test changes in a release are files of their own.
  for (const name of ['agent-framework', 'context-manager']) {
    const at = join('node_modules', '@animalabs', name, 'src');
    rmSync(join(dir, at), { recursive: true });
    cpSync(join(HOST, at), join(dir, at), { recursive: true });
  }
  return dir;
}

export async function until<T>(what: string, look: () => T | null | undefined | false, ms = 60_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const found = look();
    if (found !== null && found !== undefined && found !== false) return found;
    await Bun.sleep(50);
  }
  throw new Error(`waited ${ms / 1000} s in vain: ${what}`);
}

type Said = { role: string; content: unknown; tool_call_id?: string };
const textOf = (content: unknown): string => typeof content === 'string' ? content : JSON.stringify(content);

/** Answers each request: a message `DO {…}` with that call of the agent's tool, and anything else with "Fine." */
export class StandInModel {
  /** What the host has sent, newest request last. */
  readonly requests: Said[][] = [];
  private readonly server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch: async (request) => {
      const { messages } = await request.json() as { messages: Said[] };
      this.requests.push(messages);
      const last = messages.at(-1)!, asked = last.role === 'user' ? /DO (\{.*?\}) END/s.exec(textOf(last.content).replaceAll('\\"', '"')) : null;
      const id = `c${this.requests.length}`;
      const delta = asked === null ? { role: 'assistant', content: 'Fine.' }
        : { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name: 'own-code--change', arguments: asked[1] } }] };
      const frames = [{ choices: [{ index: 0, delta }] }, { choices: [{ index: 0, delta: {}, finish_reason: asked === null ? 'stop' : 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }];
      return new Response(`${frames.map((frame) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: 'm', ...frame })}\n\n`).join('')}data: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  get url(): string { return `http://127.0.0.1:${this.server.port}/v1`; }
  /** Everything the model has been shown in its newest request. */
  seen(): string { return (this.requests.at(-1) ?? []).map((message) => textOf(message.content)).join('\n'); }
  everSeen(text: string): boolean { return this.requests.some((request) => request.some((message) => textOf(message.content).includes(text))); }
  stop(): void { void this.server.stop(true); }
}

export class Rig {
  readonly dir = realpathSync(mkdtempSync(join(tmpdir(), 'own-code-rig-')));
  /** The own-code folder. */
  root = join(this.dir, 'own-code');
  readonly data = join(this.dir, 'data');
  readonly model = new StandInModel();
  on = true;
  app: string;
  log = '';
  starts = 0;
  /** The environment of the host, beside what every one of these has. */
  env: Record<string, string> = {};
  /** Flags of the runtime, beside the service's. */
  flags: string[] = [];
  private child: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | null = null;
  private serving: Promise<void> | null = null;
  private stopped = false;

  constructor(app: string, private readonly alone = false) {
    this.app = app;
    mkdirSync(join(this.dir, 'files'));
    writeFileSync(join(this.dir, 'recipe.json'), JSON.stringify({
      name: 'own-code', agent: { name: 'main', provider: 'openai-compatible', baseUrl: this.model.url, model: 'm', systemPrompt: 'S' },
      modules: {
        subagents: false, lessons: false, retrieval: false, wake: false, ownCode: { on: true, alone },
        workspace: { mounts: [{ name: 'files', path: join(this.dir, 'files'), mode: 'read-write' }] },
      },
    }));
  }

  /** The command that the service runs. */
  argv(): string[] {
    return [process.execPath, ...this.flags, '--no-install', '--no-env-file', '--config=/dev/null', join(this.app, 'src', 'own-code', 'start.ts'), this.on ? 'on' : 'off', this.root,
      join(this.dir, 'recipe.json'), '--headless'];
  }

  /** One start, as the service makes it; gives its exit status. */
  async once(): Promise<number | null> {
    this.starts++;
    const child = this.child = Bun.spawn(this.argv(), {
      cwd: this.dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: { PATH: process.env.PATH!, HOME: this.dir, DATA_DIR: this.data, OPENAI_COMPATIBLE_API_KEY: 'none', CONNECTOME_UPDATE_CHECK: '0', ...this.env },
    });
    const read = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) this.log += decoder.decode(chunk, { stream: true });
    };
    const reading = Promise.all([read(child.stdout), read(child.stderr)]);
    const status = await child.exited;
    await Promise.race([reading, Bun.sleep(500)]);
    this.log += `\n== ended with ${status ?? child.signalCode}\n`;
    return status;
  }

  /** The service: it starts the host again after any end but a proper stop. */
  serve(): void {
    this.stopped = false;
    this.serving = (async () => {
      while (!this.stopped && await this.once() !== 0) await Bun.sleep(100);
    })();
  }

  get pid(): number { return this.child!.pid; }
  kill(signal: NodeJS.Signals = 'SIGKILL'): void { this.child?.kill(signal); }

  async stop(): Promise<void> {
    this.stopped = true;
    this.kill('SIGTERM');
    const late = setTimeout(() => this.kill(), 15_000);
    await this.serving;
    clearTimeout(late);
  }

  /** Copies the code, changes one place in it and submits that; gives the tool's answer. */
  async submit(path: string, from: string, to: string): Promise<string> {
    await this.tool({ action: 'copy' });
    this.change(path, from, to);
    return this.tool({ action: 'submit', why: `the change of ${path}` });
  }

  /** The person's yes to the build that waits. */
  yes(): string {
    const { build } = readRequest(this.root)!;
    approve(this.root, build, 'person');
    return build;
  }

  /** Waits until the agent has been told `text` in a message of its own. */
  told(text: string, ms?: number): Promise<unknown> { return until(`the agent to be told: ${text}`, () => this.model.everSeen(text), ms); }

  get running(): string { return readCurrent(this.root)!; }

  /** Waits until the host answers on its socket. */
  async up(after = 0): Promise<void> {
    await until("a start", () => this.starts > after);
    await until('the host to answer', () => existsSync(join(this.data, 'ipc.sock')) && this.child?.exitCode === null);
    for (;;) {
      if (await this.ask({ type: 'list-children' }).then(() => true, () => false)) return;
      await Bun.sleep(100);
    }
  }

  private ask(frame: object): Promise<void> {
    return new Promise((done, failed) => {
      const socket = createConnection(join(this.data, 'ipc.sock'));
      socket.on('error', failed);
      socket.on('connect', () => socket.end(`${JSON.stringify(frame)}\n`, () => done()));
    });
  }

  /** One message to the agent, once its host listens. */
  async say(content: string): Promise<void> {
    await this.up();
    const before = this.model.requests.length;
    await this.ask({ type: 'text', content });
    await until('the message to reach the model', () => this.model.requests.length > before);
  }

  /** Has the agent call its tool, and gives what the tool answered. */
  async tool(input: object): Promise<string> {
    const before = this.model.requests.length;
    await this.say(`DO ${JSON.stringify(input)} END`);
    return until(`the tool's answer to ${JSON.stringify(input)}`, () => {
      for (const request of this.model.requests.slice(before)) {
        const last = request.at(-1)!;
        if (last.role === 'tool') return textOf(last.content);
      }
      return null;
    }, 180_000);
  }

  source(path: string): string { return join(sourceDir(this.root), path); }
  /** Changes one place in the agent's copy of a file. */
  change(path: string, from: string, to: string): void {
    const text = readFileSync(this.source(path), 'utf-8');
    if (!text.includes(from)) throw new Error(`${path} has no ${from}`);
    writeFileSync(this.source(path), text.replace(from, () => to));
  }

  async done(): Promise<void> {
    await this.stop();
    this.model.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** The same agent in an install whose releases the host itself switches (update/launcher.ts), each with a recipe of its own. */
export class InstalledRig extends Rig {
  readonly install = join(this.dir, 'install');
  constructor(first: string, app: string) {
    super(app);
    this.root = join(this.install, 'own-code');
    mkdirSync(join(this.install, 'recipes'), { recursive: true });
    this.add(first, app);
    mkdirSync(this.data, { recursive: true });
    writeJsonAtomic(join(this.install, 'install.json'), { v: 1, dataDir: this.data, extraState: [] });
    writeFileSync(join(this.install, 'start.js'), entryPointText());
    writeFileSync(join(this.install, 'connectome'), installCommandText());
    moveCurrent(this.install, first);
  }

  /** Lays release `version` down, made from the program `app`, with a recipe whose prompt names it. */
  add(version: string, app: string, change: (text: string) => string = (text) => text): void {
    const at = join(this.install, 'releases', version, 'node_modules', '@animalabs', 'connectome-host');
    linkTree(app, at);
    for (const [file, made] of [['package.json', (text: string) => JSON.stringify({ ...JSON.parse(text), version })], ['src/index.ts', change]] as const) {
      const text = made(readFileSync(join(at, file), 'utf-8'));
      rmSync(join(at, file));
      writeFileSync(join(at, file), text);
    }
    const recipe = JSON.parse(readFileSync(join(this.dir, 'recipe.json'), 'utf-8'));
    recipe.agent.systemPrompt = `Prompt of ${version}.`;
    writeFileSync(join(this.install, 'recipes', `${version}.json`), JSON.stringify(recipe));
  }

  override argv(): string[] {
    return [process.execPath, ...this.flags, '--no-install', '--no-env-file', '--config=/dev/null', join(this.install, 'start.js'), join(this.dir, 'recipe.json'), '--headless'];
  }

  get release(): string { return readCurrent(this.install)!; }

  /** What the install's own command, or its entry with a flag, says. */
  async command(file: 'connectome' | 'start.js', ...words: string[]): Promise<{ status: number; said: string }> {
    const ran = Bun.spawn([process.execPath, '--no-env-file', join(this.install, file), ...words],
      { cwd: this.dir, env: { PATH: process.env.PATH!, HOME: this.dir, DATA_DIR: this.data }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, status] = await Promise.all([new Response(ran.stdout).text(), new Response(ran.stderr).text(), ran.exited]);
    return { status, said: out + err };
  }
}
