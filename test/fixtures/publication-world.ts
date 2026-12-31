// The world of one lost publication, for bundle-memory-publication-plan-loss.test.ts and -three-steps.test.ts: a provisioned
// fictional bundle in a real Git repository, real Host processes over it (publication-host-process.ts), OKFy's real MCP adapter
// (okfy-mcp-faults.py only ends or delays it) and everything there is to compare before and after. Only the model and the
// moment of a fault are scripted. No provider, network or credentials.
import { PROGRAMS } from './programs.js';
import { expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { PublicationAttempt } from '../../extensions/bundle-memory/publication-journal.js';
import type { V1UnreviewedGap } from '../../extensions/bundle-memory/types.js';
import { publicationScratchPath } from '../../extensions/bundle-memory/okfy.js';
import { provisionBundleMemory } from '../../extensions/bundle-memory/scripts/provision-bundle-memory.js';

const PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';
/** An executable that runs Python with OKFy's core/src, adapters/mcp/src and the adapter's locked dependencies on its path. */
export const HAS_OKFY = PYTHON !== '' && existsSync(PYTHON);
export const LEDGER = 'meta/memory.jsonl';
/** AF's timer. What is held is looked at again after 15 s, then 30 s (strategy.ts), whatever this is. */
export const MAINTENANCE_MS = 500;
const LOOKS_MS = 60_000;

export const doc = (title: string, body: string) => `---\ntype: Memory\ntitle: ${title}\ndescription: Synthetic.\n---\n${body}\n`;
export const lines = (text: string) => text === '' ? [] : text.split('\n');

interface Generation { gen: number; tag: string; gitCommit: string | null; coreSha256: string; reviewedThroughSequence: number }
export interface Seen {
  outcomes: string[]; notices: string[]; rows: string[]; reviews: number; ordinary: number; attempts: PublicationAttempt[]; outstanding: number;
  fault: string | null; stop: { publication?: string; conceptId: string; operationId?: string; cause?: string; durable?: boolean } | null;
  /** Step 2 of an idle Review is still to come (v1IdleReview.fold). */
  tidyOwed: boolean; planHeld: boolean; paused: boolean; reviewed: number; gaps: V1UnreviewedGap[]; last: number;
  plan: Array<{ operationId: string; conceptId: string; status: string }>; ledgerAnswers: string[]; ops: string[]; asked: string[][];
  active: Generation; pending: (Generation & { provenance: unknown[] }) | null;
  reader: { command: string; args: string[] };
}
export const isHeld = (seen: Seen) => seen.stop !== null || seen.outstanding > 0 || seen.planHeld || seen.tidyOwed;
export const heldCodes = (seen: Seen) => seen.notices.filter(n => n.startsWith('bundle-publication-held:')).map(n => /\(([a-z-]+)\)/.exec(n)![1]!);
/** The generation a new Review builds on. An ordinary turn makes the pending one active, and only its provenance is then kept otherwise. */
export const confirmed = (seen: Seen) => {
  const { gen, tag, gitCommit, coreSha256, reviewedThroughSequence } = seen.pending ?? seen.active;
  return { gen, tag, gitCommit, coreSha256, reviewedThroughSequence };
};
export class HostLost extends Error {}

export type Point = 'before-begin' | `step-${number}` | 'before-publish' | 'before-ready' | 'after-ready' | 'before-intent' | 'after-intent' | 'after-refs' | 'page-forwarded' |
  'files-forwarded' | 'index-forwarded' | 'before-outcome' | 'after-outcome';
export type Act = 'host' | 'child' | 'orphan' | 'wait';

export function makeWorld() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-plan-')));
  const children: Array<{ kill(signal?: number): void; exited: Promise<number> }> = [];
  for (const dir of ['home', 'tmp']) mkdirSync(join(root, dir));
  const env: Record<string, string> = { ...PROGRAMS, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', BUN_OPTIONS: '--no-install --no-env-file' };
  const { bundleDir: bundle, recipePath: recipe } = provisionBundleMemory({ targetDir: join(root, 'agent'), okfyPython: PYTHON, hostEnv: env });
  const faultFile = join(root, 'fault');
  const launcher = join(root, 'okfy-mcp-faults');
  writeFileSync(launcher, `#!/bin/bash\nexec '${PYTHON}' -B '${join(import.meta.dir, 'okfy-mcp-faults.py')}' '${faultFile}' "$@"\n`);
  chmodSync(launcher, 0o755);
  /** In the temporary directory of the Host process, not of this one: the name alone is asked of the product. */
  const scratch = join(root, 'tmp', basename(publicationScratchPath(bundle)));

  const git = (...args: string[]) => execFileSync('git', ['-C', bundle, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  const read = (rel: string) => readFileSync(join(bundle, rel), 'utf8');
  const tip = () => git('rev-parse', 'refs/heads/master');
  const write = (id: string, body: string) => {
    mkdirSync(join(bundle, id.split('/')[0]!), { recursive: true });
    writeFileSync(join(bundle, `${id}.md`), doc(id.split('/')[1]!, body));
  };
  const seed = (pages: Record<string, string>) => {
    for (const [id, body] of Object.entries(pages)) write(id, body);
    git('add', '-A');
    git('commit', '--no-verify', '-qm', 'Synthetic seed');
    // The name Git gives a new repository without configuration.
    expect(git('symbolic-ref', 'HEAD')).toBe('refs/heads/master');
  };

  async function startHost(options: { idle?: boolean; session?: { store: string; memory?: string } } = {}) {
    const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', join(import.meta.dir, 'publication-host-process.ts'), recipe, join(root, options.session?.store ?? 'store')], {
      stdin: 'pipe', stdout: 'pipe', stderr: Bun.file(join(root, 'host.log')), cwd: root,
      env: { ...env, MEMORY_BUNDLE_PATH: bundle, OKFY_MEMORY_COMMAND: launcher, PUBLICATION_HOST_MAINTENANCE_MS: String(MAINTENANCE_MS),
        ...(options.session?.memory ? { PUBLICATION_HOST_MEMORY: options.session.memory } : {}),
        ...(options.idle ? { PUBLICATION_HOST_IDLE_REVIEWS: '1' } : {}) } });
    children.push(child);
    const answers: any[] = [];
    let wake = () => {};
    let ended = false;
    void (async () => {
      let rest = '';
      const decode = new TextDecoder();
      for await (const chunk of child.stdout) {
        const parts = (rest + decode.decode(chunk, { stream: true })).split('\n');
        rest = parts.pop()!;
        for (const part of parts) if (part.startsWith('@@')) answers.push(JSON.parse(part.slice(2)));
        wake();
      }
      ended = true;
      wake();
    })();
    const next = async () => {
      while (answers.length === 0) {
        if (ended) throw new HostLost(`the Host process ended: ${readFileSync(join(root, 'host.log'), 'utf8').slice(-2000)}`);
        await new Promise<void>(done => { wake = done; });
      }
      return answers.shift();
    };
    const ready = (await next()).ready as Seen;
    const send = async <T = Seen>(command: string, rest: object = {}): Promise<T> => {
      try {
        child.stdin.write(`${JSON.stringify({ command, ...rest })}\n`);
        await child.stdin.flush();
      } catch (error) {
        // The Host ended before its output did: `next` says so (HostLost), once that has ended too.
        if ((error as { code?: string }).code !== 'EPIPE') throw error;
      }
      const answer = await next();
      if (answer.error) throw new Error(answer.error);
      return answer.ok as T;
    };
    /** Only looks, until it holds or `ms` have passed. */
    const until = async (holds: (seen: Seen) => boolean, ms = LOOKS_MS) => {
      const end = Date.now() + ms;
      let seen = await send('observe');
      while (!holds(seen) && Date.now() < end) {
        await Bun.sleep(50);
        seen = await send('observe');
      }
      return seen;
    };
    return {
      pid: child.pid, ready, send, until, exited: child.exited,
      settled: (ms = LOOKS_MS) => until(seen => !isHeld(seen), ms),
      /** What the next Review will do. Before the turn: AF starts a Review by itself once one is due. */
      arm: (updates: readonly unknown[]) => send('arm', { updates }),
      say: (name: string) => send('say', { text: `Fictional harbor news about notes/${name}.` }),
      /** The Review with this number (from 1) has ended. */
      reviewed: (count: number, ms = LOOKS_MS) => until(seen => seen.outcomes.length >= count, ms),
      stop: async () => { await send('stop'); await child.exited; },
    };
  }
  type Host = Awaited<ReturnType<typeof startHost>>;

  /** One turn about `name`, and the Review that AF then starts by itself. */
  async function review(host: Host, name: string, updates: readonly unknown[]) {
    const { outcomes } = await host.send('observe');
    await host.arm(updates);
    await host.say(name);
    await host.reviewed(outcomes.length + 1);
    return host.settled();
  }

  /** JSON-RPC over the stdio of an OKFy of its own, as any other client uses it. */
  async function client(extra: Record<string, string> = {}) {
    const child = Bun.spawn([launcher, 'serve', bundle], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { ...env, ...extra } });
    children.push(child);
    const waiting = new Map<number, (value: any) => void>();
    void (async () => {
      let rest = '';
      const decode = new TextDecoder();
      for await (const chunk of child.stdout) {
        const parts = (rest + decode.decode(chunk, { stream: true })).split('\n');
        rest = parts.pop()!;
        for (const part of parts) { const m = JSON.parse(part); waiting.get(m.id)?.(m); }
      }
    })();
    let id = 0;
    const say = (message: object) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); child.stdin.flush(); };
    const send = (method: string, params: object) => new Promise<any>(done => { waiting.set(++id, done); say({ id, method, params }); });
    await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    say({ method: 'notifications/initialized' });
    return {
      call: async (name: string, args: object) => JSON.parse((await send('tools/call', { name, arguments: args })).result.content[0].text) as Record<string, any>,
      end: async () => { child.stdin.end(); await child.exited; },
    };
  }
  /** Files a proposal through OKFy, as another client: its row. */
  async function propose(id: string) {
    const okfy = await client();
    const answer = await okfy.call('okfy_propose', { target_id: `notes/${id}`, action: 'create', note: 'Synthetic.', actor: 'fixture/1',
      content: doc(id, `Proposed fictional ${id}, a text of its own about ${id}.`), evidence: { kind: 'owner-decision', ref: 'fixture' } });
    await okfy.end();
    expect(answer.error).toBeUndefined();
    return lines(read(LEDGER).trimEnd()).at(-1)!;
  }

  /** The review lock, held as another OKFy client holds it while it writes, until the function returned is called. */
  async function holdLock() {
    const lock = join(bundle, lines(git('ls-files', '--others', '--ignored', '--exclude-standard')).find(f => f.endsWith('review.lock'))!);
    const child = Bun.spawn(['/usr/bin/flock', '-x', '-n', lock, '/bin/sh', '-c', 'echo held; exec cat'], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env });
    children.push(child);
    expect(new TextDecoder().decode((await child.stdout.getReader().read()).value)).toBe('held\n');
    return async () => { child.stdin.end(); await child.exited; };
  }

  const files = (dir = ''): string[] => readdirSync(join(bundle, dir), { withFileTypes: true }).flatMap(entry => {
    const rel = join(dir, entry.name);
    if (rel === '.git' || rel === '.okfy-cache') return [];
    return entry.isDirectory() ? files(rel) : [rel];
  }).sort();
  /** All of the bundle: what HEAD names, every ref, the committed tree, the index, and every live file, byte for byte. */
  const state = () => ({
    head: git('symbolic-ref', 'HEAD'), refs: lines(git('for-each-ref', '--format=%(refname) %(objectname)')).filter(ref => !ref.startsWith('refs/okfy/')),
    tree: lines(git('ls-tree', '-r', 'HEAD')), index: lines(git('ls-files', '-s')), files: Object.fromEntries(files().map(f => [f, read(f)])),
  });

  return {
    root, bundle, env, faultFile, scratch, git, read, tip, write, seed, startHost, review, client, propose, holdLock, state,
    epoch: () => JSON.parse(git('cat-file', 'blob', 'refs/okfy/epoch')) as { attempt: string; epoch: string; outcome: string; commit: string | null },
    exists: (rel: string) => existsSync(join(bundle, rel)),
    append: (rel: string, text: string) => appendFileSync(join(bundle, rel), text),
    arm: (at: Point, act: Act, hostPid = 0) => writeFileSync(faultFile, JSON.stringify({ at, act, hostPid, seconds: 0 })),
    /** Until the armed point is reached. Once. */
    hit: async (ms = 20_000) => {
      for (const end = Date.now() + ms; !existsSync(`${faultFile}.hit`) && Date.now() < end;) await Bun.sleep(20);
      const hit = existsSync(`${faultFile}.hit`);
      rmSync(`${faultFile}.hit`, { force: true });
      return hit;
    },
    /** Lets a `wait` go on. */
    go: () => writeFileSync(`${faultFile}.go`, ''),
    /** What the Review connections opened, published and settled so far, in order. */
    calls: () => existsSync(`${faultFile}.calls`) ? lines(readFileSync(`${faultFile}.calls`, 'utf8').trimEnd()) : [],
    clones: () => existsSync(scratch) ? readdirSync(scratch).sort() : [],
    scratchMode: () => statSync(scratch).mode & 0o7777,
    /** `Okfy-Operation` of every commit since `from`, oldest first; "" for one that is not OKFy's. */
    operations: (from: string) => lines(git('log', '--reverse', '--first-parent', '--format=%H %(trailers:key=Okfy-Operation,valueonly,separator=%x2C)', `${from}..master`)).map(l => l.split(' ')[1] ?? ''),
    end: async () => {
      for (const child of children.splice(0)) { child.kill(9); await child.exited; }
      rmSync(root, { recursive: true, force: true });
    },
  };
}
export type World = ReturnType<typeof makeWorld>;
export type Host = Awaited<ReturnType<World['startHost']>>;

/**
 * Another start over what is on disk now, for a state that is settled: nothing is held, nothing is asked of the model, and both
 * the bundle and what the Host has stored are as they were.
 */
export async function reopens(w: World, seen: Seen) {
  const were = w.state();
  const host = await w.startHost();
  const again = await host.settled();
  expect(again).toMatchObject({ stop: null, planHeld: false, outstanding: 0, fault: null, paused: false, reviews: 0 });
  const stored = (s: Seen) => ({ attempts: s.attempts, reviewed: s.reviewed, gaps: s.gaps, pending: s.pending?.tag, generation: confirmed(s) });
  expect(stored(again)).toEqual(stored(seen));
  expect(w.state()).toEqual(were);
  await host.stop();
}
