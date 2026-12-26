// A4.6: interrupted Git publications, end to end. The Host is a process of its own (fixtures/publication-host-process.ts:
// product recipe, AF, Chronicle, native Review runner, scripted model) and is lost by SIGKILL; OKFy is its real MCP
// adapter on the real SDK over private stdio (fixtures/okfy-mcp-faults.py only ends or delays it), on a fictional bundle
// in a real Git repository. After every loss a new Host starts over what is on disk, and nobody repairs anything: the only
// things that happen to it are ordinary turns and the framework's own maintenance tick.
//
// A Review publishes its whole plan as one commit (OKFy 213d8aee). Pending proposals are not part of that commit: their rows
// follow it in the live ledger, each once, however often a Review publishes.
//
// Runs only with OKFY_PUBLICATION_PYTHON: an executable that runs Python with OKFy's core/src, adapters/mcp/src and the
// adapter's locked dependencies on its path. No provider, network or credentials.
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { PublicationAttempt } from '../extensions/bundle-memory/publication-journal.js';
import type { V1TimelineEntry, V1UnreviewedGap } from '../extensions/bundle-memory/types.js';
import { publicationScratchPath } from '../extensions/bundle-memory/okfy.js';
import { provisionBundleMemory } from '../extensions/bundle-memory/scripts/provision-bundle-memory.js';

const PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';
const HAS_OKFY = PYTHON !== '' && existsSync(PYTHON);
const FAULTS = join(import.meta.dir, 'fixtures/okfy-mcp-faults.py');
const HOST = join(import.meta.dir, 'fixtures/publication-host-process.ts');
const BUN = [process.execPath, '--no-install', '--no-env-file'];
const LEDGER = 'meta/memory.jsonl';

let root: string;
let bundle: string;
let launcher: string;
let recipe: string;
let faultFile: string;
let env: Record<string, string>;
const children: Array<{ kill(signal?: number): void; exited: Promise<number> }> = [];

const git = (...args: string[]) => execFileSync('git', ['-C', bundle, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
const lines = (text: string) => text === '' ? [] : text.split('\n');
const main = () => git('rev-parse', 'refs/heads/main');
const read = (rel: string) => readFileSync(join(bundle, rel), 'utf8');
const doc = (title: string, body: string) => `---\ntype: Memory\ntitle: ${title}\ndescription: Synthetic.\n---\n${body}\n`;
const epoch = () => JSON.parse(git('cat-file', 'blob', 'refs/okfy/epoch')) as { attempt: string; outcome: string; commit: string | null };
/** The operations main has since `from`, oldest first: one trailer a published plan. */
const operations = (from: string) => lines(git('log', '--reverse', '--first-parent', '--format=%(trailers:key=Okfy-Operation,valueonly,separator=%x2C)', `${from}..main`));

/** JSON-RPC over the stdio of a child, one line a message. */
function rpc(command: string[], extra: Record<string, string> = {}) {
  const child = Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { ...env, ...extra } });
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
  const send = (method: string, params: object) => new Promise<any>(done => {
    waiting.set(++id, done);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    child.stdin.flush();
  });
  return {
    send,
    initialize: async () => {
      await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      child.stdin.flush();
    },
    call: async (name: string, args: object) => JSON.parse((await send('tools/call', { name, arguments: args })).result.content[0].text) as Record<string, any>,
    end: async () => { child.stdin.end(); await child.exited; },
  };
}

interface Seen {
  pid: number; outcomes: string[]; notices: string[]; rows: string[]; reviews: number; ordinary: number; attempts: PublicationAttempt[]; outstanding: number;
  fault: string | null; stop: { publication?: string } | null; planHeld: boolean; paused: boolean; reviewed: number; gaps: V1UnreviewedGap[];
  timeline: { timelinePageMissing?: string; fault: unknown }; entries: V1TimelineEntry[];
  last: number; writer: { epoch: number } | null; active: unknown; pending: unknown; reader: { command: string; args: string[] };
}
/** Why the Host says Review writes stay stopped. */
const heldCodes = (seen: Seen) => seen.notices.filter(n => n.startsWith('bundle-publication-held:')).map(n => /\(([a-z-]+)\)/.exec(n)![1]!);
class HostLost extends Error {}

async function startHost() {
  const child = Bun.spawn([...BUN, HOST, recipe, join(root, 'store')], { stdin: 'pipe', stdout: 'pipe', stderr: Bun.file(join(root, 'host.log')),
    cwd: root, env: { ...env, MEMORY_BUNDLE_PATH: bundle, OKFY_MEMORY_COMMAND: launcher } });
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
  const host = {
    pid: child.pid, ready, send, exited: child.exited,
    /**
     * A turn that gives Review something to read, then one tick with a Review that writes `updates`, until that Review has
     * ended. A turn that is held for a Review makes AF tick by itself: then this tick may find the Review begun already,
     * and return before it has ended. It is only looked at from there on, with no other tick; if none ends, the last look says so.
     */
    write: async (updates: Array<{ path: string; content: string }>) => {
      const { outcomes } = await send('observe');
      await send('arm', { updates });
      await send('say', { text: `Fictional harbor news about ${updates.map(u => u.path).join(', ')}.` });
      let seen = await send('tick');
      for (const end = Date.now() + 20_000; seen.outcomes.length === outcomes.length && Date.now() < end;) {
        await Bun.sleep(100);
        seen = await send('observe');
      }
      return seen;
    },
    /** Until nothing is held, or what still is after `ms`: with the framework's tick each second, whose first look again is after 15 s. */
    settled: async (ms = 20_000) => {
      const until = Date.now() + ms;
      let seen = await send('observe');
      for (let i = 1; (seen.stop || seen.outstanding || seen.planHeld) && Date.now() < until; i++) {
        await Bun.sleep(100);
        // Not at once: a tick just after a stop was lifted starts the next Review, which no case has scripted yet.
        seen = await send(i >= 50 && i % 10 === 0 ? 'tick' : 'observe');
      }
      return seen;
    },
    stop: async () => { await send('stop'); await child.exited; },
  };
  return host;
}
type Host = Awaited<ReturnType<typeof startHost>>;

/** Settled by this start's own work (`starts` 0), or only by one more start: the caller refuses that last, after what must hold either way. */
async function settledOrRestarted(host: Host): Promise<{ host: Host; seen: Seen; starts: number }> {
  let seen = await host.settled();
  if (!seen.stop && !seen.outstanding && !seen.planHeld) return { host, seen, starts: 0 };
  await host.stop();
  host = await startHost();
  seen = await host.settled();
  return { host, seen, starts: 1 };
}

type Point = 'before-publish' | 'before-intent' | 'after-intent' | 'after-refs' | 'page-forwarded' | 'files-forwarded' | 'index-forwarded' | 'before-outcome' | 'after-outcome';
type Act = 'host' | 'child' | 'orphan' | 'stall';
const interrupt = (host: Host, at: Point, act: Act, seconds = 0) => writeFileSync(faultFile, JSON.stringify({ at, act, hostPid: host.pid, seconds }));
const wasHit = () => existsSync(`${faultFile}.hit`);
const page = (name: string, body = `Fictional ${name}.`) => [{ path: `notes/${name}`, content: doc(name, body) }];

async function okfy(name: string, args: object) {
  const client = rpc([launcher, 'serve', bundle]);
  await client.initialize();
  const answer = await client.call(name, args);
  await client.end();
  return answer;
}
/** A proposal as any other OKFy client files it: an uncommitted row at the end of the live ledger, and a file. */
async function propose(id: string) {
  const answer = await okfy('okfy_propose', { target_id: `notes/${id}`, action: 'create', note: 'Synthetic.', actor: 'fixture/1',
    content: doc(id, `Proposed fictional ${id}, a text of its own about ${id}.`), evidence: { kind: 'owner-decision', ref: 'fixture' } });
  expect(answer.error).toBeUndefined();
  return lines(read(LEDGER).trimEnd()).at(-1)!;
}

const reviewLock = () => join(bundle, lines(git('ls-files', '--others', '--ignored', '--exclude-standard')).find(f => f.endsWith('review.lock'))!);

/** What the owner has in the tree, committed by nobody: one page staged, one edited, one never added. */
function makeDrafts() {
  appendFileSync(join(bundle, 'notes/draft.md'), 'A staged draft.\n');
  git('add', 'notes/draft.md');
  appendFileSync(join(bundle, 'notes/tea.md'), 'An unstaged draft.\n');
  writeFileSync(join(bundle, 'notes/loose.md'), doc('Loose', 'Never added.'));
  const state = () => ({
    staged: git('diff', '--cached', '--name-only'), index: git('ls-files', '-s', 'notes/draft.md'), edited: git('diff', '--name-only', '--', 'notes'),
    texts: ['notes/draft.md', 'notes/tea.md', 'notes/loose.md'].map(read), untracked: git('ls-files', '--others', '--exclude-standard', 'notes'),
  });
  const before = state();
  expect(before).toMatchObject({ staged: 'notes/draft.md', edited: 'notes/tea.md', untracked: 'notes/loose.md' });
  return () => expect(state()).toEqual(before);
}

/** The reader process exactly as the Host starts it for ordinary turns, and what one version of the notes says in it. */
async function readVersion(reader: { command: string; args: string[] }) {
  const client = rpc([reader.command, '--no-install', ...reader.args]);
  await client.initialize();
  const first = await client.call('okfy_overview', { listing: true, max_items: 2 });
  const next = await client.call('okfy_overview', { listing: true, max_items: 200, offset: 2, commit: first.commit });
  const stale = await client.call('okfy_overview', { listing: true, max_items: 2, offset: 2, commit: git('rev-parse', `${first.commit}^`) });
  await client.end();
  expect(stale).toMatchObject({ status: 'restart', reason: 'commit-not-current' });
  return { commit: first.commit as string, epoch: first.epoch as { status: string }, text: JSON.stringify([first, next]), same: next.commit === first.commit };
}
/** What that reader answers for one page. */
async function shows(reader: { command: string; args: string[] }, concept_id: string) {
  const client = rpc([reader.command, '--no-install', ...reader.args]);
  await client.initialize();
  const answer = await client.call('okfy_show', { concept_id });
  await client.end();
  return String(answer.content);
}
/** The notes of one commit, by Git alone. */
const notesAt = (commit: string) => lines(git('ls-tree', '-r', '--name-only', commit, 'notes/')).map(p => p.slice(0, -3)).sort();
const idsIn = (text: string) => [...new Set(text.match(/notes\/[a-z0-9-]+(?=")/g) ?? [])].sort();

/** Another start over what is on disk now: nothing is held, asked of the model or written, and what is stored is the same. */
async function reopens(seen: Seen) {
  const refs = git('for-each-ref');
  const ledger = read(LEDGER);
  const host = await startHost();
  const again = await host.settled();
  expect(again).toMatchObject({ stop: null, planHeld: false, outstanding: 0, fault: null, reviews: 0 });
  expect({ attempts: again.attempts, reviewed: again.reviewed, gaps: again.gaps, active: again.active, pending: again.pending })
    .toEqual({ attempts: seen.attempts, reviewed: seen.reviewed, gaps: seen.gaps, active: seen.active, pending: seen.pending });
  expect([git('for-each-ref'), read(LEDGER)]).toEqual([refs, ledger]);
  await host.stop();
}

/** The notes and timeline pages that one commit changed, sorted. */
const changed = (commit: string) => lines(git('diff-tree', '-r', '--no-commit-id', '--name-only', commit, '--', 'notes/')).sort();
/** The bundle holds what main says for the published pages, and each operation once. `rows`: the pending proposals, in order. */
function coherent(from: string, count: number, published: string[], rows: string[] = []) {
  const ops = operations(from);
  expect(ops).toHaveLength(count);
  expect(new Set(ops).size).toBe(count);
  expect(ops.every(op => /^[0-9a-f-]{36}$/.test(op))).toBe(true);
  for (const id of published) {
    expect(read(`${id}.md`)).toBe(`${git('show', `main:${id}.md`)}\n`);
    expect(git('diff', '--cached', '--name-only', '--', `${id}.md`)).toBe('');
  }
  const committed = `${git('show', `main:${LEDGER}`)}\n`;
  // One receipt for each page that the plan's commit changed, and after the committed ledger only the rows nobody has committed yet.
  const plans = lines(git('rev-list', '--reverse', '--first-parent', `${from}..main`));
  for (const [i, op] of ops.entries()) {
    const targets = lines(committed.trimEnd()).filter(row => row.includes(op)).map(row => `${(JSON.parse(row) as { target: string }).target}.md`);
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.sort()).toEqual(changed(plans[i]!));
  }
  expect(read(LEDGER)).toBe(committed + rows.map(row => `${row}\n`).join(''));
  for (const row of rows) expect(committed).not.toContain(row);
  expect(git('ls-tree', '-r', '--name-only', 'main', 'proposals/')).toBe(git('ls-tree', '-r', '--name-only', from, 'proposals/'));
  expect(git('symbolic-ref', 'HEAD')).toBe('refs/heads/main');
  // No case here writes core: it is the seed's, live and committed.
  expect([read('core/standing.md'), `${git('show', 'main:core/standing.md')}\n`]).toEqual(Array(2).fill(`${git('show', `${from}:core/standing.md`)}\n`));
  expect(epoch()).toMatchObject({ outcome: 'published', commit: main() });
  git('fsck', '--no-dangling');
  return ops;
}

beforeEach(() => {
  if (!HAS_OKFY) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-interrupted-')));
  for (const dir of ['home', 'tmp']) mkdirSync(join(root, dir));
  env = { PATH: '/usr/bin:/bin', HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', BUN_OPTIONS: '--no-install --no-env-file' };
  const made = provisionBundleMemory({ targetDir: join(root, 'agent'), okfyPython: PYTHON, hostEnv: env });
  bundle = made.bundleDir;
  recipe = made.recipePath;
  faultFile = join(root, 'fault');
  launcher = join(root, 'okfy-mcp-faults');
  writeFileSync(launcher, `#!/bin/bash\nexec '${PYTHON}' -B '${FAULTS}' '${faultFile}' "$@"\n`);
  chmodSync(launcher, 0o755);
  for (const [id, body] of [['core/standing', 'The fictional crew meets on Tuesdays.'], ['notes/tea', 'Tea.'], ['notes/draft', 'Draft.']] as const) {
    mkdirSync(join(bundle, id.split('/')[0]!), { recursive: true });
    writeFileSync(join(bundle, `${id}.md`), doc(id.split('/')[1]!, body));
  }
  // Provisioning leaves the branch name to Git's configuration (`master` here); the exact reader serves `main` alone.
  git('branch', '-M', 'main');
  git('add', '-A');
  git('commit', '--no-verify', '-qm', 'Synthetic seed'); // the operator's own seed, as in fixtures/okfy-publication-stdio.py
  expect(git('status', '--porcelain')).toBe('');
});
afterEach(async () => {
  for (const child of children.splice(0)) { child.kill(9); await child.exited; }
  if (root) rmSync(root, { recursive: true, force: true });
});

/** Three Reviews in a row that each publish one page, as every case starts. */
async function threeWrites(host: Host) {
  const from = main();
  let seen = host.ready;
  for (const [i, name] of ['one', 'two', 'three'].entries()) {
    seen = await host.write(page(name));
    expect(seen.outcomes).toEqual(Array(i + 1).fill('credited'));
    expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, reviewed: seen.last });
    expect(seen.attempts.at(-1)?.intent).toMatchObject({ phase: 'settled', outcome: 'published', new: main() });
  }
  const ops = coherent(from, 3, ['notes/one', 'notes/two', 'notes/three']);
  expect(seen.attempts.map(a => a.operationId)).toEqual(ops);
  return { from, seen };
}

const POINTS: Array<{ at: Point; lands: boolean }> = [
  { at: 'before-intent', lands: false }, { at: 'after-intent', lands: false }, { at: 'after-refs', lands: true },
  { at: 'page-forwarded', lands: true }, { at: 'files-forwarded', lands: true }, { at: 'index-forwarded', lands: true },
  { at: 'before-outcome', lands: true }, { at: 'after-outcome', lands: true },
];

describe.skipIf(!HAS_OKFY)('an interrupted publication, real Host, Chronicle, OKFy MCP and Git', () => {
  for (const act of ['host', 'child'] as const) {
    for (const { at, lands } of POINTS) {
      test(`${act === 'host' ? 'Host and OKFy' : 'OKFy alone'} lost ${at}: ${lands ? 'landed once' : 'no effect'}, no credit, and the next independent write lands once`, async () => {
        let host = await startHost();
        const { from, seen: before } = await threeWrites(host);
        const kept = makeDrafts();
        interrupt(host, at, act);
        const tip = main();
        let seen: Seen;
        if (act === 'host') {
          await expect(host.write(page('four'))).rejects.toBeInstanceOf(HostLost);
          await host.exited;
          expect(wasHit()).toBe(true);
          // With nobody running, what ordinary turns read is already one version, whatever the files are.
          const version = await readVersion(before.reader);
          expect(version).toMatchObject({ commit: main(), same: true, epoch: { status: 'on-main' } });
          expect(idsIn(version.text)).toEqual(notesAt(main()));
          host = await startHost();
          expect(host.ready.reviews).toBe(0);
        } else {
          await host.write(page('four'));
          expect(wasHit()).toBe(true);
        }
        seen = await host.settled();
        expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, fault: null, paused: false });
        // Nothing was asked of the model again, nothing sent again, and the interrupted stretch has no credit and no invented gap.
        expect(seen.reviews).toBe(act === 'host' ? 0 : before.reviews + 2);
        expect(seen).toMatchObject({ reviewed: before.reviewed, gaps: [] });
        expect(seen.attempts).toHaveLength(4);
        const fourth = seen.attempts[3]!;
        if (at === 'before-intent') expect(fourth).toMatchObject({ withdrawn: true, because: 'lost', intent: null });
        else expect(fourth.intent).toMatchObject(lands ? { phase: 'settled', outcome: 'published', old: tip, new: main() } : { phase: 'fenced', outcome: 'not-published', old: tip });
        expect(git('rev-list', '--count', `${tip}..main`)).toBe(lands ? '1' : '0');
        expect(existsSync(join(bundle, 'notes/four.md'))).toBe(lands);
        kept();

        // The row the interrupted pass was about: read again by the next pass, not credited before.
        const unread = Number(seen.rows.find(row => row.includes('news about notes/four'))!.split(' ')[0]);
        expect(unread).toBeGreaterThan(before.reviewed);
        seen = await host.write(page('five'));
        expect(seen.outcomes.at(-1)).toBe('credited');
        expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, gaps: [] });
        // The credit is this pass's own, and takes in the stretch the interrupted one had read.
        expect(seen.reviewed).toBeGreaterThanOrEqual(unread);
        const published = ['notes/one', 'notes/two', 'notes/three', ...(lands ? ['notes/four'] : []), 'notes/five'];
        const ops = coherent(from, published.length, published);
        expect(ops.at(-1)).toBe(seen.attempts[4]!.operationId);
        expect(ops.includes(fourth.operationId)).toBe(lands);
        kept();
        // What an ordinary turn reads is the version just published.
        const version = await readVersion(before.reader);
        expect(version).toMatchObject({ commit: main(), same: true, epoch: { status: 'on-main' } });
        expect(idsIn(version.text)).toEqual(notesAt(main()));
        if (act === 'host') {
          // Also through AF. (Without a new start the scripted, nearly full window may hold that turn for a Review first.)
          const own = await host.send<{ content: unknown }>('tool', { name: 'okfy_show', input: { concept_id: 'notes/five' } });
          expect(JSON.stringify(own.content)).toContain(main());
          expect(JSON.stringify(own.content)).toContain('Fictional five.');
        }
        seen = await host.send('observe');
        await host.stop();
        await reopens(seen);
      }, 120_000);
    }
  }

  // OKFy keeps a proposal as an uncommitted row at the end of the live ledger. No published plan takes it along.
  for (const { at, when } of [
    { at: 'before-intent', when: 'before' }, { at: 'after-intent', when: 'before' }, { at: 'after-refs', when: 'before' }, { at: 'after-refs', when: 'after' },
    { at: 'index-forwarded', when: 'after' },
  ] as const) {
    test(`a proposal filed ${when} the loss (${at}) is kept, and writes go on`, async () => {
      let host = await startHost();
      const { from, seen: before } = await threeWrites(host);
      const early = when === 'before' ? await propose('idea') : null;
      const lands = at !== 'before-intent' && at !== 'after-intent';
      interrupt(host, at, 'host');
      await expect(host.write(page('four'))).rejects.toBeInstanceOf(HostLost);
      await host.exited;
      const row = early ?? await propose('idea');
      const files = readdirSync(join(bundle, 'proposals'), { recursive: true }).map(String).sort();
      host = await startHost();
      let seen = await host.settled();
      expect(lines(read(LEDGER).trimEnd()).filter(r => r === row)).toHaveLength(1);
      expect(readdirSync(join(bundle, 'proposals'), { recursive: true }).map(String).sort()).toEqual(files);
      expect(seen.reviewed).toBe(before.reviewed);
      expect(seen.attempts).toHaveLength(4);
      // What OKFy says of the attempt, and what the Host still holds: also after one more start, and for an operator who asks.
      const verdict = { attempt: seen.attempts[3]!.intent?.phase ?? 'withdrawn', planHeld: seen.planHeld, held: heldCodes(seen), later: [] as string[], operator: '' };
      if (seen.planHeld) {
        await host.stop();
        host = await startHost();
        seen = await host.settled(3_000);
        verdict.later = heldCodes(seen);
        verdict.operator = (await host.send<{ code: string }>('reconcile')).code;
      }
      expect(verdict).toEqual({ attempt: lands ? 'settled' : at === 'before-intent' ? 'withdrawn' : 'fenced', planHeld: false, held: [], later: [], operator: '' });
      seen = await host.write(page('five'));
      expect(seen.outcomes).toEqual(['credited']);
      // `coherent`: the row is in no commit, and in the live ledger once, whole, after the rows of every plan.
      coherent(from, lands ? 5 : 4, ['notes/five', ...(lands ? ['notes/four'] : [])], [row]);
      expect(readdirSync(join(bundle, 'proposals'), { recursive: true }).map(String).sort()).toEqual(files);
      await host.stop();
    }, 120_000);
  }

  for (const at of ['before-intent', 'after-intent', 'after-refs'] as const) {
    test(`an OKFy that outlives its Host ${at} stays the only writer until it ends; its write is settled once`, async () => {
      let host = await startHost();
      const { from, seen: before } = await threeWrites(host);
      const kept = makeDrafts();
      const lands = at !== 'before-intent';
      interrupt(host, at, 'orphan', 5);
      await expect(host.write(page('four'))).rejects.toBeInstanceOf(HostLost);
      await host.exited;
      // OKFy's review lock itself: the late child holds it exactly as long as it can still write.
      const locked = () => Bun.spawnSync(['flock', '-n', reviewLock(), 'true']).exitCode !== 0;
      host = await startHost();
      const during = await host.send('observe');
      expect(locked()).toBe(true);
      // An attempt with an intent waits for OKFy's own lock; one without is closed at once, since no intent of it can be stored any more.
      if (lands) expect(during).toMatchObject({ outstanding: 1, planHeld: true, reviews: 0, paused: false });
      const end = await settledOrRestarted(host);
      host = end.host;
      let seen = end.seen;
      expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, reviewed: before.reviewed, gaps: [], reviews: 0 });
      if (lands) expect(locked()).toBe(false);
      seen = await host.write(page('five'));
      expect(seen.outcomes).toEqual(['credited']);
      // That write itself took the lock, so the late child has none. The Host's own OKFy takes it again, for moments, to look
      // at the ledger after the Review: between those, or after them, it is seen free. Once is enough, and is asked only once.
      let free = !locked();
      for (const end = Date.now() + 2_000; !free && Date.now() < end; free = !locked()) await Bun.sleep(50);
      expect(free).toBe(true);
      expect(seen.attempts).toHaveLength(5);
      expect(seen.attempts[3]).toMatchObject(lands ? { intent: { phase: 'settled', outcome: 'published' } } : { withdrawn: true, because: 'lost', intent: null });
      const ops = coherent(from, lands ? 5 : 4, ['notes/five', ...(lands ? ['notes/four'] : [])]);
      expect(ops).toEqual(seen.attempts.filter((_, i) => lands || i !== 3).map(a => a.operationId));
      kept();
      await host.stop();
      expect({ furtherStartsNeeded: end.starts }).toEqual({ furtherStartsNeeded: 0 });
    }, 120_000);
  }

  test('while a publication is under way, every read is of one commit of main, and a next page of the version before starts again', async () => {
    const host = await startHost();
    const { from, seen: before } = await threeWrites(host);
    const hit = async () => { for (let i = 0; i < 200 && !wasHit(); i++) await Bun.sleep(50); expect(wasHit()).toBe(true); rmSync(`${faultFile}.hit`); };
    const old = main();
    interrupt(host, 'after-intent', 'stall', 3);
    let writing = host.write(page('four'));
    await hit();
    const first = await readVersion(before.reader);
    expect(first).toMatchObject({ commit: old, same: true });
    expect(idsIn(first.text)).toEqual(notesAt(old));
    expect((await writing).outcomes.at(-1)).toBe('credited');
    interrupt(host, 'after-refs', 'stall', 3);
    writing = host.write(page('five'));
    await hit();
    // The refs have moved, the files have not: the reader already has the new page, and only from Git.
    expect(existsSync(join(bundle, 'notes/five.md'))).toBe(false);
    const second = await readVersion(before.reader);
    expect(second).toMatchObject({ commit: main(), same: true, epoch: { status: 'on-main' } });
    expect(idsIn(second.text)).toEqual(notesAt(main()));
    expect(second.text).toContain('notes/five');
    const client = rpc([before.reader.command, '--no-install', ...before.reader.args]);
    await client.initialize();
    expect(await client.call('okfy_overview', { listing: true, max_items: 2, offset: 2, commit: first.commit })).toMatchObject({ status: 'restart', reason: 'commit-not-current' });
    await client.end();
    expect((await writing).outcomes.at(-1)).toBe('credited');
    coherent(from, 5, ['notes/four', 'notes/five']);
    await host.stop();
  }, 120_000);

  test('the publication contract is on the Review connection alone; an ordinary turn cannot write or recover', async () => {
    const host = await startHost();
    const { from, seen } = await threeWrites(host);
    const tip = main();
    const args = { concept_id: 'notes/six', expect_sha256: 'absent', content: doc('six', 'Six.'), actor: 'resident/1',
      operation_id: crypto.randomUUID(), evidence: { kind: 'external-source', ref: 'x' }, attempt: crypto.randomUUID() };
    expect(await host.send('tool', { name: 'okfy_write', input: args })).toMatchObject({ isError: true });
    const client = rpc([seen.reader.command, '--no-install', ...seen.reader.args]);
    await client.initialize();
    const { tools } = (await client.send('tools/list', {})).result as { tools: Array<{ name: string }> };
    expect(tools.map(t => t.name)).not.toContain('okfy_publication_recover');
    expect(tools.map(t => t.name).filter(name => /^okfy_(plan|publication)_/.test(name))).toEqual([]);
    for (const word of ['"attempt"', '"plan_id"']) expect(JSON.stringify(tools)).not.toContain(word);
    const { attempt: _, ...change } = args;
    const plan_id = crypto.randomUUID();
    for (const [name, input] of [['okfy_write', args], ['okfy_write', change], ['okfy_write', { ...change, plan_id }],
      ['okfy_plan_begin', { plan_id, actor: 'resident/1' }], ['okfy_plan_publish', { plan_id, steps: [args.operation_id] }],
      ['okfy_publication_recover', { intent: seen.attempts[0]!.intent }]] as const) {
      await expect(client.call(name, input)).rejects.toThrow(); // a refusal in plain words, no OKFy answer
    }
    await client.end();
    expect(main()).toBe(tip);
    expect((await host.send('observe')).attempts).toHaveLength(3);
    // The one private directory of the clones is in the Host's temporary directory, not in the session store, and outlives the
    // Host; no clone is left in it, or beside it.
    const name = basename(publicationScratchPath(bundle));
    const scratch = join(root, 'tmp', name);
    const clones = () => [statSync(scratch).mode & 0o7777, readdirSync(scratch), readdirSync(join(root, 'tmp')).filter(entry => entry.startsWith('okfy-')),
      existsSync(join(root, 'store/okfy-publication'))];
    expect(clones()).toEqual([0o700, [], [name], false]);
    await host.stop();
    expect(clones()).toEqual([0o700, [], [name], false]);
    coherent(from, 3, []);
  }, 120_000);
});

// No process loss leaves these: the refs are changed by hand after the loss.
describe.skipIf(!HAS_OKFY)('injected ref states', () => {
  async function lost(at: Point) {
    const host = await startHost();
    const { from, seen: before } = await threeWrites(host);
    const tip = main();
    interrupt(host, at, 'host');
    await expect(host.write(page('four'))).rejects.toBeInstanceOf(HostLost);
    await host.exited;
    return { from, before, tip };
  }
  /** Stopped visibly, with nothing written, credited or asked of the model, while an ordinary turn goes on. */
  async function stands(host: Host, before: Seen, code: string) {
    let seen = await host.settled(3_000);
    const refs = git('for-each-ref');
    expect(seen.stop).not.toBeNull();
    expect(heldCodes(seen)).toContain(code);
    seen = await host.send('say', { text: 'A fictional ordinary turn.' });
    expect(seen).toMatchObject({ ordinary: 1, reviews: 0, paused: false, reviewed: before.reviewed });
    seen = await host.send('tick');
    expect(seen).toMatchObject({ reviews: 0, reviewed: before.reviewed });
    expect(seen.stop).not.toBeNull();
    expect(git('for-each-ref')).toBe(refs);
    return seen;
  }

  test('main has the commit, the epoch does not (files done): closed as unclear with a gap, no credit, no replay, and the next write lands', async () => {
    const { from, before } = await lost('before-outcome');
    git('update-ref', 'refs/okfy/epoch', epochBefore());
    let host = await startHost();
    let seen = await host.settled();
    expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, reviewed: before.reviewed, reviews: 0 });
    expect(seen.attempts[3]).toMatchObject({ unclear: 'commit-without-epoch', intent: { phase: 'intent', outcome: 'unknown' } });
    expect(seen.gaps).toHaveLength(1);
    expect(seen.gaps[0]).toMatchObject({ reason: 'write-unconfirmed', cause: 'publication-unclear' });
    expect(seen.gaps[0]!.fromSequence).toBeGreaterThan(before.reviewed);
    seen = await host.write(page('five'));
    expect(seen.outcomes).toEqual(['credited']);
    expect(seen.gaps).toHaveLength(1);
    coherent(from, 5, ['notes/four', 'notes/five']);
    await host.stop();
    // The gap and the unclear attempt outlive another start.
    host = await startHost();
    seen = await host.settled();
    expect(seen.gaps).toHaveLength(1);
    expect(seen.attempts[3]).toMatchObject({ unclear: 'commit-without-epoch' });
    await host.stop();
  }, 120_000);
  /** The epoch the current one replaced. */
  const epochBefore = () => (epoch() as unknown as { epoch: string }).epoch;

  test('main has the commit, the epoch does not, and the files are still old: Review stays stopped, nothing is changed', async () => {
    const { before } = await lost('after-refs');
    git('update-ref', 'refs/okfy/epoch', epochBefore());
    const status = git('status', '--porcelain');
    const host = await startHost();
    const seen = await stands(host, before, 'diverged');
    expect(seen).toMatchObject({ planHeld: true, gaps: [] });
    expect(git('status', '--porcelain')).toBe(status);
    await host.stop();
  }, 120_000);

  test('the epoch says published, main does not have it: held; once main has the commit again a new start settles it', async () => {
    const { from, before, tip } = await lost('after-refs');
    const published = main();
    git('update-ref', 'refs/heads/main', tip);
    let host = await startHost();
    expect(await stands(host, before, 'publication-unsettled')).toMatchObject({ outstanding: 1, planHeld: true, gaps: [] });
    await host.stop();
    git('update-ref', 'refs/heads/main', published);
    host = await startHost();
    let seen = await host.settled();
    expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, gaps: [] });
    seen = await host.write(page('five'));
    expect(seen.outcomes.at(-1)).toBe('credited');
    coherent(from, 5, ['notes/four', 'notes/five']);
    await host.stop();
  }, 120_000);

  test('main rewound below a settled publication: taken as it is, nothing sent again, and writes go on from there', async () => {
    let host = await startHost();
    const { seen: before } = await threeWrites(host);
    await host.stop();
    const at = git('rev-parse', `${main()}^`);
    git('reset', '-q', '--hard', at);
    host = await startHost();
    // Without timeline pages nothing says what the lost Review had read, so its credit stands.
    expect(await host.settled()).toMatchObject({ stop: null, planHeld: false, outstanding: 0, reviewed: before.reviewed, gaps: [] });
    expect([main(), epoch()]).toMatchObject([at, { outcome: 'not-published', commit: null }]);
    expect((await host.write(page('five'))).outcomes.at(-1)).toBe('credited');
    expect(git('rev-parse', 'main^')).toBe(at);
    await host.stop();
  }, 120_000);

  test('a ref lock of somebody else is never removed: held while it is there, settled by a later tick once its owner took it away', async () => {
    const { from, before } = await lost('after-intent');
    const lock = join(bundle, '.git/refs/okfy/epoch.lock');
    writeFileSync(lock, 'foreign');
    let host = await startHost();
    expect(await stands(host, before, 'publication-unsettled')).toMatchObject({ outstanding: 1 });
    expect(readFileSync(lock, 'utf8')).toBe('foreign');
    renameSync(lock, join(root, 'taken-away'));
    const end = await settledOrRestarted(host);
    host = end.host;
    const { seen } = end;
    expect(seen).toMatchObject({ stop: null, outstanding: 0, planHeld: false, reviewed: before.reviewed });
    expect(seen.attempts[3]!.intent).toMatchObject({ phase: 'fenced', outcome: 'not-published' });
    expect((await host.write(page('five'))).outcomes.at(-1)).toBe('credited');
    coherent(from, 4, ['notes/five']);
    await host.stop();
    expect({ furtherStartsNeeded: end.starts }).toEqual({ furtherStartsNeeded: 0 });
  }, 120_000);
});

/**
 * The nine cases of A3 (c3c960dc), written when every write of a plan was a commit of its own, over whole plans. Their names stay.
 *
 *  - "a page is published with its plan ...": the note and its page were two commits; they are one, and nothing is between them.
 *  - "... of a plan that has no page", after-intent and after-refs: was the first and only write of the plan, is the plan's one
 *    publication. The same moment: the intent is stored and no ref has moved; the refs have moved and no file has.
 *  - "... of the page itself", after-intent and after-refs: was the page's own write, reached alone by a `no_change` Review. Such a
 *    Review still publishes a plan of that one page, so the moment is the same.
 *  - The page's write as the second of a plan, with the note published before it, cannot be reached any more: there is one
 *    publication for both. In its place are the cases "of a note and its page", also with both staged and nothing announced
 *    (before-publish), and with the refs moved and one of the two files not there yet (page-forwarded).
 */
describe.skipIf(!HAS_OKFY)('v1TimelineFiles over Git publication, real Host, Chronicle, OKFy MCP and Git: why a Review left no timeline page', () => {
  const pages = () => lines(git('ls-tree', '-r', '--name-only', 'main', 'notes/timeline/'));
  const credits = (seen: Seen) => seen.entries.filter(e => e.kind === 'credited');
  /** What the Review connections asked OKFy for so far. */
  const calls = (name: string) => existsSync(`${faultFile}.calls`) ? lines(readFileSync(`${faultFile}.calls`, 'utf8').trimEnd()).filter(call => call === name).length : 0;
  beforeEach(() => {
    env.PUBLICATION_HOST_NATIVE = JSON.stringify({ v1Timeline: true, v1TimelineFiles: true });
    const plan = join(bundle, 'meta/extraction-plan.md');
    const before = readFileSync(plan, 'utf8');
    if (/^- timeline$/m.test(before)) return;
    writeFileSync(plan, before.replace(/^types:\n/m, 'types:\n- timeline\n'));
    git('commit', '--no-verify', '-qam', 'Synthetic: declare the timeline type');
  });

  test('a page is published with its plan and says nothing is missing; without a readable time only the plan is; a restart forgets the reason', async () => {
    let host = await startHost();
    const from = main();
    let seen = await host.write(page('one'));
    expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, planHeld: false, outstanding: 0, reviewed: seen.last });
    expect(seen.timeline).not.toHaveProperty('timelinePageMissing');
    expect(pages()).toHaveLength(1);
    expect(credits(seen).at(-1)!.writes.map(w => `${w.path}.md`)).toEqual(['notes/one.md', ...pages()]);
    // Both in the one commit of the one plan.
    coherent(from, 1, ['notes/one', pages()[0]!.slice(0, -3)]);
    expect(changed(main())).toEqual(['notes/one.md', ...pages()]);
    expect(git('rev-parse', 'main^')).toBe(from);
    expect(seen.attempts).toMatchObject([{ intent: { phase: 'settled', outcome: 'published', old: from, new: main() } }]);

    // A plan and a no_change, each with one unreadable end: credited as they are, and no page or commit for the time.
    await host.send('untime', { at: 'end' });
    seen = await host.write(page('two'));
    expect(seen).toMatchObject({ outcomes: ['credited', 'credited'], stop: null, planHeld: false, outstanding: 0, reviewed: seen.last,
      timeline: { timelinePageMissing: 'invalid-end', fault: null } });
    expect(credits(seen).at(-1)!.writes.map(w => w.path)).toEqual(['notes/two']);
    expect(changed(main())).toEqual(['notes/two.md']);
    const two = main();
    await host.send('untime', { at: 'start' });
    seen = await host.write([]);
    expect(seen).toMatchObject({ outcomes: Array(3).fill('credited'), reviewed: seen.last, timeline: { timelinePageMissing: 'invalid-start' } });
    expect(credits(seen).at(-1)!.writes).toEqual([]);
    expect(pages()).toHaveLength(1);
    expect([main(), seen.attempts.length]).toEqual([two, 2]);
    coherent(from, 2, ['notes/one', 'notes/two']);
    expect(JSON.stringify([seen.notices, seen.entries, seen.attempts])).not.toMatch(/invalid-(start|end)|timelinePageMissing/);

    const { reviewed } = seen;
    await host.stop();
    host = await startHost();
    expect(host.ready).toMatchObject({ reviewed, stop: null });
    expect(host.ready.timeline).not.toHaveProperty('timelinePageMissing');
    seen = await host.write([]);
    expect(seen.timeline).not.toHaveProperty('timelinePageMissing');
    expect(pages()).toHaveLength(2);
    coherent(from, 3, pages().map(p => p.slice(0, -3)));
  }, 120_000);

  for (const how of ['the bundle is put back from a copy', 'main is reset'] as const) {
    test(`a Review lost from main (${how}): its stretch is a gap again, the one main has stays credited, and writes go on`, async () => {
      let host = await startHost();
      let seen = await host.write(page('one'));
      const kept = seen.reviewed;
      const at = main();
      await host.stop();
      const copied = join(root, 'bundle-copy');
      cpSync(bundle, copied, { recursive: true });
      host = await startHost();
      seen = await host.write(page('two'));
      expect(seen.outcomes).toEqual(['credited']);
      const lost = seen.reviewed;
      await host.stop();
      if (how === 'main is reset') git('reset', '-q', '--hard', at);
      else {
        rmSync(bundle, { recursive: true, force: true });
        cpSync(copied, bundle, { recursive: true });
      }
      host = await startHost();
      await host.settled();
      seen = await host.write(page('three'));
      expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, planHeld: false, outstanding: 0, gaps: [{ throughSequence: lost, cause: 'memory-restored' }] });
      expect(seen.gaps[0]!.fromSequence).toBeGreaterThan(kept);
      expect(git('rev-parse', 'main^')).toBe(at);
      expect(lines(git('ls-tree', '--name-only', 'main', 'notes/'))).toEqual(expect.arrayContaining(['notes/one.md', 'notes/three.md']));
      expect(git('ls-tree', '--name-only', 'main', 'notes/two.md')).toBe('');
      git('fsck', '--no-dangling');
      await host.stop();
    }, 120_000);
  }

  const LOST = [
    { of: 'a plan that has no page', note: true, paged: false, points: [['after-intent', 0], ['after-refs', 1]] },
    { of: 'the page itself', note: false, paged: true, points: [['after-intent', 0], ['after-refs', 1]] },
    { of: 'a note and its page', note: true, paged: true, points: [['before-publish', 0], ['after-intent', 0], ['after-refs', 1], ['page-forwarded', 1]] },
  ] as const;
  for (const act of ['host', 'child'] as const) {
    for (const { of, note, paged, points } of LOST) {
      for (const [at, landed] of points) {
        test(`${act === 'host' ? 'Host and OKFy' : 'OKFy alone'} lost ${at} of ${of}: ${paged && landed ? 'credited from its page' : 'no credit'} and no reason, until a Review is saved`, async () => {
          const proven = paged && landed === 1;
          let host = await startHost();
          const from = main();
          const { reviewed, reader } = host.ready;
          if (!paged) await host.send('untime', { at: 'start' });
          interrupt(host, at, act);
          let seen: Seen;
          if (act === 'host') {
            await expect(host.write(note ? page('one') : [])).rejects.toBeInstanceOf(HostLost);
            await host.exited;
            // With nobody running: the files are the old ones, or some of the new, but main and every reader have all of the plan or none.
            const tip = main();
            expect(lines(git('rev-list', `${from}..main`))).toHaveLength(landed);
            const live = [existsSync(join(bundle, 'notes/one.md')), existsSync(join(bundle, 'notes/timeline'))];
            if (at === 'page-forwarded') expect(live.filter(Boolean)).toHaveLength(1);
            else expect(live).toEqual([false, false]);
            const version = await readVersion(reader);
            expect(version).toMatchObject({ commit: tip, same: true });
            expect(idsIn(version.text)).toEqual(['notes/draft', ...(note && landed ? ['notes/one'] : []), 'notes/tea']);
            // The listing leaves the timeline out; asked for by its name the page is there, though its file may not be.
            expect(pages()).toHaveLength(paged ? landed : 0);
            for (const rel of pages()) expect(await shows(reader, rel.slice(0, -3))).toContain('type: timeline');
            host = await startHost();
          } else {
            seen = await host.write(note ? page('one') : []);
            // Before the announcement nothing can have been published, and the Review says so by itself.
            expect(seen.outcomes[0]).toBe(at === 'before-publish' ? 'write-refused' : 'write-unconfirmed');
          }
          expect(wasHit()).toBe(true);
          seen = await host.settled();
          expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, fault: null, gaps: [], ...(proven ? {} : { reviewed }) });
          expect(seen.timeline).not.toHaveProperty('timelinePageMissing');
          // Main has the page: that Review is credited for its rows, with its writes, and is not made again.
          expect(credits(seen).map(e => [e.throughSequence, e.writes.map(w => `${w.path}.md`)]))
            .toEqual(proven ? [[seen.reviewed, [...(note ? ['notes/one.md'] : []), ...pages()]]] : []);
          expect(seen.reviewed > reviewed).toBe(proven);
          const settledAt = seen.reviewed;
          expect(operations(from)).toHaveLength(landed);
          expect(pages()).toHaveLength(paged ? landed : 0);
          // All of the plan is live, by one commit, or nothing of it; settled from the stored intent, and never sent again.
          const plan = landed ? [...(note ? ['notes/one.md'] : []), ...pages()] : [];
          expect(landed ? changed(main()) : []).toEqual(plan);
          expect(existsSync(join(bundle, 'notes/one.md'))).toBe(note && landed === 1);
          expect(existsSync(join(bundle, 'notes/timeline'))).toBe(paged && landed === 1);
          expect(git('status', '--porcelain')).toBe('');
          if (at === 'before-publish') expect(seen.attempts).toEqual([]);
          else expect(seen.attempts).toMatchObject([{ intent: landed ? { phase: 'settled', outcome: 'published', old: from, new: main() }
            : { phase: 'fenced', outcome: 'not-published', old: from } }]);
          expect([calls('publish'), calls('recover')]).toEqual([1, at === 'before-publish' ? 0 : 1]);
          const tip = main();

          // The next Review reads what is open and is the first this Host saves: what it reports is its own. (The same
          // Host's pressure Review stops before the newest row, so there the start is the end that can be spoiled.)
          const spoiled = act === 'host' ? 'end' : 'start';
          await host.send('untime', { at: paged ? null : spoiled });
          const before = pages();
          seen = await host.write(page('two'));
          expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0 });
          expect(seen.reviewed).toBeGreaterThan(settledAt);
          expect(seen.outcomes.at(-1)).toBe('credited');
          expect(credits(seen)).toHaveLength(proven ? 2 : 1);
          expect(seen.timeline.timelinePageMissing).toBe(paged ? undefined : `invalid-${spoiled}`);
          expect(pages()).toHaveLength(paged ? landed + 1 : 0);
          // One commit on top, with this Review's own pages alone.
          expect([git('rev-parse', 'main^'), calls('publish')]).toEqual([tip, 2]);
          expect(changed(main())).toEqual([...pages().filter(p => !before.includes(p)), 'notes/two.md'].sort());
          coherent(from, landed + 1, ['notes/two', ...(note && landed ? ['notes/one'] : []), ...pages().map(p => p.slice(0, -3))]);
          await host.stop();
        }, 120_000);
      }
    }
  }
});
