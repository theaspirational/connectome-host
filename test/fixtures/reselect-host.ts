/** What the tests of a start with no sessions.json share: a mock Host in a private directory. */
import { PROGRAMS } from './programs.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = join(import.meta.dir, '../..');
export const MARKER = 'Amber kite at Luma Pier';
export const NOTICE = 'sessions.json was missing from';

export class Place {
  readonly root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'reselect-')));
  readonly data = join(this.root, 'data');
  readonly index = join(this.data, 'sessions.json');
  readonly scratch = join(this.root, 'scratch');
  constructor(from?: Place) {
    if (from) fs.cpSync(from.root, this.root, { recursive: true });
    else fs.mkdirSync(this.scratch);
  }
  get id() { return fs.readdirSync(join(this.data, 'sessions')).find(name => /^[a-f0-9]{8}$/.test(name))!; }
  get store() { return join(this.data, 'sessions', this.id); }
  /** The environment a child gets, and nothing of the test's own. */
  readonly env: Record<string, string> = {
    ...PROGRAMS, HOME: this.root, TMPDIR: this.scratch, XDG_CONFIG_HOME: this.root, XDG_CACHE_HOME: this.root,
    XDG_DATA_HOME: this.root, XDG_STATE_HOME: this.root, XDG_RUNTIME_DIR: this.root,
    MODEL_FACTS: 'off', CONNECTOME_UPDATE_CHECK: '0', DATA_DIR: this.data, TERM: 'xterm-256color',
  };
  write(name: string, value: unknown) { fs.writeFileSync(join(this.root, name), typeof value === 'string' ? value : JSON.stringify(value)); }
  read(name: string) { try { return fs.readFileSync(join(this.root, name), 'utf8'); } catch { return ''; } }
  command(script: string, ...args: string[]) { return [process.execPath, '--no-install', '--no-env-file', join(repo, script), ...args]; }
  async run(cmd: string[], input = '') {
    const child = Bun.spawn({ cmd, cwd: this.root, env: this.env, stdin: Buffer.from(input), stdout: 'pipe', stderr: 'pipe', timeout: 20_000, killSignal: 'SIGKILL' });
    const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    return { code, out, err };
  }
  /** A Host that reads commands or messages from its standard input, and ends with it. */
  host(input = '/session\n/history') { return this.run(this.command('src/index.ts', 'recipe.json', '--no-tui'), input + '\n'); }
  headless() {
    return Bun.spawn({ cmd: this.command('src/index.ts', 'recipe.json', '--headless'), cwd: this.root, env: this.env,
      stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', timeout: 25_000, killSignal: 'SIGKILL' });
  }
  /** Everything in the data directory but access times, so any write shows. */
  tree(dir = this.data, found: Record<string, string> = {}, at = ''): Record<string, string> {
    const path = join(dir, at);
    const info = fs.lstatSync(path, { bigint: true });
    found[at] = [info.ino, info.mode, info.nlink, info.size, info.mtimeNs, info.ctimeNs].join(' ');
    if (info.isDirectory()) for (const name of fs.readdirSync(path)) this.tree(dir, found, join(at, name));
    else if (info.isFile()) found[at] += ' ' + createHash('sha256').update(fs.readFileSync(path)).digest('hex');
    return found;
  }
  remove() { fs.rmSync(this.root, { recursive: true, force: true }); }
}

export async function until(what: string, holds: () => boolean, limit = 10_000) {
  for (let waited = 0; !holds(); waited += 25) {
    if (waited > limit) throw new Error(`waited ${limit} ms for ${what}`);
    await Bun.sleep(25);
  }
}
