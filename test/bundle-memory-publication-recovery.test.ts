// A4.6, second part: the same real processes as bundle-memory-publication-interruptions.test.ts, but nothing here drives
// the Host's maintenance: AF's own timer starts every Review and every look at what is held. Beside the ordinary losses
// (on `main`, and on the `master` that provisioning leaves): a detached HEAD, another branch checked out, several pending
// proposals, a last row without its LF, a row that OKFy was killed over while it appended it, and a salvage lost midway.
//
// A row torn while no publication of the Host is interrupted is settled by OKFy, at the Host's request, before the next
// Review writes (OKFy 1cb44a8a): that Review itself publishes and is credited, and nobody is asked.
//
// A Review publishes its whole plan as one commit (OKFy 213d8aee). Pending proposals are not part of it: their rows follow it in
// the live ledger, each once and byte for byte. The salvage record of a torn row in log.md does go along.
//
// Runs only with OKFY_PUBLICATION_PYTHON (see there). All data is fictional. No provider, network or credentials.
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MemoryReads } from '../extensions/bundle-memory/memory-tools.js';
import type { PublicationAttempt } from '../extensions/bundle-memory/publication-journal.js';
import type { V1UnreviewedGap } from '../extensions/bundle-memory/types.js';
import { provisionBundleMemory } from '../extensions/bundle-memory/scripts/provision-bundle-memory.js';
import { memoryTools } from './fixtures/memory-tools.js';

const PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';
const HAS_OKFY = PYTHON !== '' && existsSync(PYTHON);
const FAULTS = join(import.meta.dir, 'fixtures/okfy-mcp-faults.py');
const HOST = join(import.meta.dir, 'fixtures/publication-host-process.ts');
const LEDGER = 'meta/memory.jsonl';
/** AF's timer. What is held is looked at again after 15 s, then 30 s (strategy.ts), whatever this is. */
const MAINTENANCE_MS = 500;
const LOOKS_MS = 60_000;

let root: string;
let bundle: string;
let launcher: string;
let recipe: string;
let faultFile: string;
let branch: string;
let env: Record<string, string>;
const children: Array<{ kill(signal?: number): void; exited: Promise<number> }> = [];

const git = (...args: string[]) => execFileSync('git', ['-C', bundle, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
const lines = (text: string) => text === '' ? [] : text.split('\n');
const tip = () => git('rev-parse', `refs/heads/${branch}`);
const read = (rel: string) => readFileSync(join(bundle, rel), 'utf8');
const doc = (title: string, body: string) => `---\ntype: Memory\ntitle: ${title}\ndescription: Synthetic.\n---\n${body}\n`;
const page = (name: string) => [{ path: `notes/${name}`, content: doc(name, `Fictional ${name}.`) }];
const epoch = () => JSON.parse(git('cat-file', 'blob', 'refs/okfy/epoch')) as { epoch: string; outcome: string; commit: string | null };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const times = (text: string, part: string) => text.split(part).length - 1;

interface Seen {
  outcomes: string[]; notices: string[]; rows: string[]; reviews: number; ordinary: number; attempts: PublicationAttempt[]; outstanding: number;
  fault: string | null; stop: { publication?: string } | null; planHeld: boolean; paused: boolean; reviewed: number; gaps: V1UnreviewedGap[];
  last: number; active: unknown; pending: unknown; reads: MemoryReads;
}
const isHeld = (seen: Seen) => seen.stop !== null || seen.outstanding > 0 || seen.planHeld;
const heldCodes = (seen: Seen) => seen.notices.filter(n => n.startsWith('bundle-publication-held:')).map(n => /\(([a-z-]+)\)/.exec(n)![1]!);
class HostLost extends Error {}

async function startHost() {
  const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', HOST, recipe, join(root, 'store')], {
    stdin: 'pipe', stdout: 'pipe', stderr: Bun.file(join(root, 'host.log')), cwd: root,
    env: { ...env, MEMORY_BUNDLE_PATH: bundle, OKFY_MEMORY_COMMAND: launcher, PUBLICATION_HOST_MAINTENANCE_MS: String(MAINTENANCE_MS) } });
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
  const until = async (holds: (seen: Seen) => boolean, ms: number) => {
    const end = Date.now() + ms;
    let seen = await send('observe');
    while (!holds(seen) && Date.now() < end) {
      await Bun.sleep(100);
      seen = await send('observe');
    }
    return seen;
  };
  return {
    pid: child.pid, ready, send, until, exited: child.exited,
    settled: (ms = LOOKS_MS) => until(seen => !isHeld(seen), ms),
    /** What the next Reviews will write, one after the other. Before the turn: AF starts a Review by itself once one is due. */
    arm: async (...names: string[]) => { for (const name of names) await send('arm', { updates: page(name) }); },
    say: (name: string) => send('say', { text: `Fictional harbor news about notes/${name}.` }),
    /** The Review with this number (from 1) has ended. */
    reviewed: (count: number, ms = LOOKS_MS) => until(seen => seen.outcomes.length >= count, ms),
    stop: async () => { await send('stop'); await child.exited; },
  };
}
type Host = Awaited<ReturnType<typeof startHost>>;
/** One turn, and the Review that AF then starts by itself. */
async function publish(host: Host, name: string) {
  const { outcomes } = await host.send('observe');
  await host.arm(name);
  await host.say(name);
  await host.reviewed(outcomes.length + 1);
  return host.settled();
}

const interrupt = (at: string, act: 'host' | 'child', hostPid = 0) => writeFileSync(faultFile, JSON.stringify({ at, act, hostPid }));
/** Once: that the armed point was reached. */
function wasHit() {
  const hit = existsSync(`${faultFile}.hit`);
  rmSync(`${faultFile}.hit`, { force: true });
  return hit;
}

/** One call to an OKFy of its own, as any other client makes it: the answer, or null when that OKFy ended first. */
async function okfy(command: string[], name: string, args: object): Promise<Record<string, any> | null> {
  const child = Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env });
  children.push(child);
  const say = (message: object) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); child.stdin.flush(); };
  say({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } });
  let rest = '';
  let answer: Record<string, any> | null = null;
  const decode = new TextDecoder();
  for await (const chunk of child.stdout) {
    const parts = (rest + decode.decode(chunk, { stream: true })).split('\n');
    rest = parts.pop()!;
    for (const message of parts.map(part => JSON.parse(part))) {
      if (message.id === 1) { say({ method: 'notifications/initialized' }); say({ id: 2, method: 'tools/call', params: { name, arguments: args } }); }
      if (message.id === 2) { answer = message.result; child.stdin.end(); }
    }
  }
  await child.exited;
  return answer;
}
const proposal = (id: string, body = `Proposed fictional ${id}, a text of its own about ${id}.`) => ({ target_id: `notes/${id}`, action: 'create',
  note: 'Synthetic.', actor: 'fixture/1', content: doc(id, body), evidence: { kind: 'owner-decision', ref: 'fixture' } });
/** Files a proposal through OKFy; its row. */
async function propose(id: string) {
  const answer = await okfy([launcher, 'serve', bundle], 'okfy_propose', proposal(id));
  expect(JSON.parse(answer!.content[0].text).error).toBeUndefined();
  return lines(read(LEDGER).trimEnd()).at(-1)!;
}
/** OKFy is killed after `bytes` bytes of the row it appends; what is there of it. */
async function tear(id: string, bytes = 70) {
  const before = read(LEDGER);
  writeFileSync(faultFile, JSON.stringify({ at: 'propose-row', bytes }));
  expect(await okfy([launcher, 'serve', bundle], 'okfy_propose', proposal(id))).toBeNull();
  expect(existsSync(faultFile)).toBe(false);
  expect(read(LEDGER).startsWith(before)).toBe(true);
  const fragment = read(LEDGER).slice(before.length);
  expect(fragment).toHaveLength(bytes);
  expect(() => JSON.parse(fragment)).toThrow();
  return fragment;
}

/** Every byte of what is nobody's to change here: the owner's drafts, staged or not, and the proposals. */
function keeps() {
  const files = () => (existsSync(join(bundle, 'proposals')) ? readdirSync(join(bundle, 'proposals'), { recursive: true }) : []).map(name => `proposals/${name}`).filter(f => statSync(join(bundle, f)).isFile()).sort();
  const state = () => ({ index: git('ls-files', '-s', 'notes/draft.md'), edited: git('diff', '--name-only', '--', 'notes'),
    untracked: git('ls-files', '--others', '--exclude-standard', 'notes/loose.md'), files: ['notes/draft.md', 'notes/tea.md', 'notes/loose.md', ...files()].map(f => [f, read(f)]) });
  const before = state();
  return () => expect(state()).toEqual(before);
}
function makeDrafts() {
  appendFileSync(join(bundle, 'notes/draft.md'), 'A staged draft.\n');
  git('add', 'notes/draft.md');
  appendFileSync(join(bundle, 'notes/tea.md'), 'An unstaged draft.\n');
  writeFileSync(join(bundle, 'notes/loose.md'), doc('Loose', 'Never added.'));
}
const everything = () => [git('for-each-ref'), git('status', '--porcelain'), read(LEDGER), read('log.md')];

/** What an ordinary turn's memory tools, set up as the Host sets them up, say of the notes. */
const reading = ({ reads }: Seen) => memoryTools(reads).raw('okfy_overview', { listing: true, max_items: 200 });
async function readsTheTip(seen: Seen) {
  const { isError, text } = await reading(seen);
  expect(isError).toBe(false);
  expect(JSON.parse(text)).toMatchObject({ commit: tip(), epoch: { status: 'on-main' } });
  const notes = lines(git('ls-tree', '-r', '--name-only', tip(), 'notes/')).map(p => p.slice(0, -3)).sort();
  expect([...new Set(text.match(/notes\/[a-z0-9-]+(?=")/g) ?? [])].sort()).toEqual(notes);
}

/** Another start over what is on disk now: nothing is held, asked of the model or written, and what is stored is the same. */
async function reopens(seen: Seen) {
  const were = everything();
  const host = await startHost();
  const again = await host.settled();
  expect(again).toMatchObject({ stop: null, planHeld: false, outstanding: 0, fault: null, reviews: 0 });
  expect({ attempts: again.attempts, reviewed: again.reviewed, gaps: again.gaps, active: again.active, pending: again.pending })
    .toEqual({ attempts: seen.attempts, reviewed: seen.reviewed, gaps: seen.gaps, active: seen.active, pending: seen.pending });
  expect(everything()).toEqual(were);
  await host.stop();
}

/**
 * `names` were published on the branch since `from`, each once and in this order, and nothing else was. `pending`: the
 * proposals' rows, exactly what the live ledger has after the committed one; `end` is the last one's line end, if it has one.
 */
function coherent(from: string, names: string[], seen: Seen, pending: string[] = [], end = '\n') {
  const ops = lines(git('log', '--reverse', '--first-parent', '--format=%(trailers:key=Okfy-Operation,valueonly,separator=%x2C)', `${from}..${branch}`));
  expect(ops).toEqual(seen.attempts.filter(a => a.unclear !== undefined || a.intent?.outcome === 'published').map(a => a.operationId));
  expect(lines(git('log', '--reverse', '--first-parent', '--diff-filter=A', '--name-only', '--format=', `${from}..${branch}`, '--', 'notes')))
    .toEqual(names.map(name => `notes/${name}.md`));
  for (const name of names) {
    expect(read(`notes/${name}.md`)).toBe(`${git('show', `${branch}:notes/${name}.md`)}\n`);
    expect(read(`notes/${name}.md`)).toEndWith(`\n---\nFictional ${name}.\n`);
  }
  const committed = `${git('show', `${branch}:${LEDGER}`)}\n`;
  for (const op of ops) expect(lines(committed.trimEnd()).filter(row => row.includes(op))).toHaveLength(1);
  expect(read(LEDGER)).toBe(committed + (pending.length > 0 ? pending.join('\n') + end : ''));
  for (const row of pending) expect(committed).not.toContain(row);
  expect(git('ls-tree', '-r', '--name-only', branch, 'proposals/')).toBe(git('ls-tree', '-r', '--name-only', from, 'proposals/'));
  expect(git('symbolic-ref', 'HEAD')).toBe(`refs/heads/${branch}`);
  // No case here writes core: it is the seed's, live and committed.
  expect([read('core/standing.md'), `${git('show', `${branch}:core/standing.md`)}\n`]).toEqual(Array(2).fill(`${git('show', `${from}:core/standing.md`)}\n`));
  // Nothing of a publication is left staged or missing in the index: the owner's draft alone.
  expect(git('diff', '--cached', '--name-only')).toBe('notes/draft.md');
  expect(epoch()).toMatchObject({ outcome: 'published', commit: tip() });
  git('fsck', '--no-dangling');
}

beforeEach(() => {
  if (!HAS_OKFY) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-recovery-')));
  for (const dir of ['home', 'tmp']) mkdirSync(join(root, dir));
  env = { ...PROGRAMS, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), LANG: 'C.UTF-8',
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
  git('add', '-A');
  git('commit', '--no-verify', '-qm', 'Synthetic seed');
  // The name Git gives a new repository without configuration. No case renames it but those that say `main`.
  branch = 'master';
  expect(git('symbolic-ref', 'HEAD')).toBe('refs/heads/master');
});
afterEach(async () => {
  for (const child of children.splice(0)) { child.kill(9); await child.exited; }
  if (root) rmSync(root, { recursive: true, force: true });
});

/** One credited Review, the owner's drafts, and then a Host that is lost with OKFy at `at`, in the Review about `four`. */
async function lost(at: string, before: () => Promise<unknown> = async () => {}) {
  const host = await startHost();
  const from = tip();
  const seen = await publish(host, 'one');
  expect(seen).toMatchObject({ outcomes: ['credited'], stop: null, outstanding: 0, reviewed: seen.last });
  makeDrafts();
  await before();
  const old = tip();
  interrupt(at, 'host', host.pid);
  await host.arm('four');
  await expect(host.say('four').then(() => host.reviewed(2))).rejects.toBeInstanceOf(HostLost);
  await host.exited;
  expect(wasHit()).toBe(true);
  return { from, before: seen, old };
}
/** After `stands`, whose turn made a Review due: once the stop is lifted, AF starts it by itself. */
async function resumed(host: Host, before: Seen) {
  const seen = await host.reviewed(1, 90_000);
  expect(seen.outcomes).toEqual(['credited']);
  expect(seen.reviewed).toBeGreaterThan(before.reviewed);
  return host.settled();
}
/** The Host that starts now is held with `code`, changes nothing, and its ordinary turns go on. */
async function stands(host: Host, before: Seen, code: string) {
  await host.until(seen => heldCodes(seen).includes(code), 10_000);
  const were = everything();
  let seen = await host.send('say', { text: 'A fictional ordinary turn.' });
  expect(heldCodes(seen)).toContain(code);
  await Bun.sleep(4 * MAINTENANCE_MS);
  seen = await host.send('observe');
  expect(seen.stop).not.toBeNull();
  expect(seen).toMatchObject({ ordinary: 1, reviews: 0, paused: false, reviewed: before.reviewed, gaps: [] });
  expect(everything()).toEqual(were);
  return seen;
}

const POINTS = [['before-intent', false], ['after-intent', false], ['after-refs', true], ['page-forwarded', true], ['files-forwarded', true],
  ['index-forwarded', true], ['before-outcome', true], ['after-outcome', true]] as const;

describe.skipIf(!HAS_OKFY)('an ordinary loss, with only AF\'s own timer', () => {
  for (const name of ['main', 'master']) {
    for (const act of ['host', 'child'] as const) {
      for (const [at, lands] of POINTS) {
        test(`${name}, ${act === 'host' ? 'Host and OKFy' : 'OKFy alone'} lost ${at}: ${lands ? 'landed once' : 'no effect'}, no credit, and the next Review writes once`, async () => {
          if (name === 'main') { git('branch', '-M', 'main'); branch = 'main'; }
          let host = await startHost();
          const from = tip();
          const before = await publish(host, 'one');
          expect(before).toMatchObject({ outcomes: ['credited'], stop: null, outstanding: 0, reviewed: before.last });
          makeDrafts();
          const kept = keeps();
          interrupt(at, act, host.pid);
          let seen: Seen;
          if (act === 'host') {
            await host.arm('four');
            await expect(host.say('four').then(() => host.reviewed(2))).rejects.toBeInstanceOf(HostLost);
            await host.exited;
            expect(wasHit()).toBe(true);
            await readsTheTip(before);
            host = await startHost();
            seen = await host.settled();
            // Before anything else happens to it: nothing asked of the model, sent again or credited.
            expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, fault: null, paused: false, reviews: 0, reviewed: before.reviewed, gaps: [] });
            kept();
            seen = await publish(host, 'five');
            expect(seen).toMatchObject({ outcomes: ['credited'], reviews: 2 });
          } else {
            // The Host goes on alone: once the stop is lifted, AF starts the next Review over what the lost one had read.
            await host.arm('four', 'five');
            await host.say('four');
            seen = await host.reviewed(2);
            expect(wasHit()).toBe(true);
            // Without an intent nothing can have been published, and the Host says so.
            expect(seen.outcomes[1]).toBe(at === 'before-intent' ? 'write-refused' : 'write-unconfirmed');
            expect(seen.reviewed).toBe(before.reviewed);
            // A refusal is no interruption: the same rows are not reviewed again before something new is said.
            if (at === 'before-intent') { await host.settled(); await host.say('five'); }
            await host.reviewed(3);
            seen = await host.settled();
            expect(seen.outcomes.slice(0, 3)).toEqual(['credited', at === 'before-intent' ? 'write-refused' : 'write-unconfirmed', 'credited']);
            // The second turn, held for that Review and then let go, may make one more due; nothing is armed for it, so it writes nothing.
            if (at === 'before-intent') expect(seen.outcomes.slice(3).filter(code => code !== 'invalid-decision')).toEqual([]);
            else expect(seen).toMatchObject({ outcomes: { length: 3 }, reviews: 6 });
          }
          expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, fault: null, gaps: [] });
          expect(seen.reviewed).toBeGreaterThanOrEqual(Number(seen.rows.find(row => row.includes('news about notes/four'))!.split(' ')[0]));
          expect(seen.attempts).toHaveLength(3);
          if (at === 'before-intent') expect(seen.attempts[1]).toMatchObject({ withdrawn: true, because: 'lost', intent: null });
          else expect(seen.attempts[1]!.intent).toMatchObject({ ref: `refs/heads/${name}`, ...(lands ? { phase: 'settled', outcome: 'published' } : { phase: 'fenced', outcome: 'not-published' }) });
          coherent(from, ['one', ...(lands ? ['four'] : []), 'five'], seen);
          kept();
          await readsTheTip(seen);
          seen = await host.send('observe');
          await host.stop();
          await reopens(seen);
        }, 120_000);
      }
    }
  }
});

describe.skipIf(!HAS_OKFY)('pending proposals at a loss, with only AF\'s own timer', () => {
  for (const [at, lands] of POINTS.filter(([at]) => ['before-intent', 'after-intent', 'after-refs', 'files-forwarded', 'index-forwarded'].includes(at))) {
    for (const end of ['whole', 'without its LF']) {
      test(`${at}: two before and two after it, the last ${end}, are kept byte for byte, and stay pending once each after the next write`, async () => {
        const rows: string[] = [];
        const { from, before } = await lost(at, async () => { rows.push(await propose('idea-one'), await propose('idea-two')); });
        rows.push(await propose('idea-three'), await propose('idea-four'));
        if (end !== 'whole') writeFileSync(join(bundle, LEDGER), read(LEDGER).slice(0, -1));
        const kept = keeps();
        const host = await startHost();
        let seen = await host.settled();
        expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, reviewed: before.reviewed, reviews: 0, gaps: [] });
        // No plan takes a pending row along, whether it landed or not, and whether the row was there before it or not.
        const last = end === 'whole' ? '\n' : '';
        expect(read(LEDGER)).toBe(`${git('show', `${branch}:${LEDGER}`)}\n${rows.join('\n')}${last}`);
        kept();
        seen = await publish(host, 'five');
        expect(seen.outcomes).toEqual(['credited']);
        coherent(from, ['one', ...(lands ? ['four'] : []), 'five'], seen, rows, last);
        expect(read('log.md')).not.toContain('salvage:');
        kept();
        await host.stop();
      }, 120_000);
    }
  }
});

/** The fragment is in log.md, whole and once, also in the last commit; the rows before it are whole, once each, and still pending. */
function salvagedOnce(fragment: string, rows: string[]) {
  const encoded = [...Buffer.from(fragment)].map(b => /[A-Za-z0-9_.~-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');
  for (const log of [read('log.md'), git('show', `${branch}:log.md`)]) {
    expect(times(log, 'salvage: torn last row')).toBe(1);
    expect(times(log, `fragment sha256 ${sha256(fragment)}, percent-encoded: \`${encoded}\``)).toBe(1);
  }
  const [live, committed] = [lines(read(LEDGER).trimEnd()), lines(git('show', `${branch}:${LEDGER}`))];
  for (const row of rows) expect([live, committed].map(all => all.filter(r => r === row).length)).toEqual([1, 0]);
  expect([...live, ...committed].every(row => { JSON.parse(row); return true; })).toBe(true);
}

/**
 * After a Review that wrote nothing, with `five` armed: who gets the next one written. The Host has 20 s and an ordinary
 * turn; then there is a new start, with as much; then an operator is asked. `check` runs before that start.
 */
async function goesOn(host: Host, count: number, check: () => void) {
  let seen = await host.settled(20_000);
  const verdict = { goesOnBy: 'itself', held: heldCodes(seen), operator: '' };
  // Not the last outcome: the turn that was held may make one more Review due, for which nothing is armed.
  const credited = () => seen.outcomes.slice(count).includes('credited');
  const written = async (ms: number) => {
    if (isHeld(seen)) return false;
    if (!credited()) await host.say('five');
    seen = await host.until(s => s.outcomes.slice(count).includes('credited'), ms);
    seen = await host.settled(2_000);
    return credited();
  };
  if (await written(15_000)) return { host, seen, verdict };
  check();
  await host.stop();
  host = await startHost();
  count = 0;
  await host.arm('five');
  seen = await host.settled(20_000);
  verdict.goesOnBy = 'a new start';
  if (await written(15_000)) return { host, seen, verdict };
  verdict.goesOnBy = 'nothing';
  if (seen.planHeld) {
    verdict.operator = (await host.send<{ code: string }>('reconcile')).code;
    seen = await host.send('observe');
    if (await written(15_000)) verdict.goesOnBy = 'an operator';
  }
  return { host, seen, verdict };
}
const ITSELF = { goesOnBy: 'itself', held: [], operator: '' };

describe.skipIf(!HAS_OKFY)('a proposal row that OKFy was killed over, with only AF\'s own timer', () => {
  for (const [at, lands] of POINTS.filter(([at]) => ['before-intent', 'after-intent', 'after-refs', 'index-forwarded'].includes(at))) {
    test(`after two whole ones and a loss ${at}: OKFy moves the fragment to log.md, the whole rows stay, and the next Review writes once`, async () => {
      const { from, before } = await lost(at);
      const rows = [await propose('idea-one'), await propose('idea-two')];
      const fragment = await tear('idea-torn');
      const kept = keeps();
      const host = await startHost();
      let seen = await host.settled();
      expect({ held: heldCodes(seen), planHeld: seen.planHeld, outstanding: seen.outstanding }).toEqual({ held: [], planHeld: false, outstanding: 0 });
      expect(seen).toMatchObject({ stop: null, reviewed: before.reviewed, reviews: 0, gaps: [] });
      kept();
      seen = await publish(host, 'five');
      expect(seen.outcomes).toEqual(['credited']);
      coherent(from, ['one', ...(lands ? ['four'] : []), 'five'], seen, rows);
      salvagedOnce(fragment, rows);
      kept();
      await host.stop();
    }, 120_000);
  }

  for (const act of ['host', 'child'] as const) {
    for (const point of ['salvage-begun', 'salvage-saved', 'salvage-cut']) {
      test(`${act === 'host' ? 'Host and OKFy' : 'OKFy alone'} lost again at ${point}: the fragment is in log.md once, and the next Review writes once`, async () => {
        const { from, before } = await lost('after-outcome');
        const rows = [await propose('idea-one'), await propose('idea-two')];
        const whole = read(LEDGER);
        const fragment = await tear('idea-torn');
        const kept = keeps();
        interrupt(point, act);
        let host: Host;
        if (act === 'host') {
          await expect(startHost().then(started => started.settled())).rejects.toBeInstanceOf(HostLost);
          expect(wasHit()).toBe(true);
          // Never neither in the ledger nor in the log.
          expect(read(LEDGER)).toBe(point === 'salvage-cut' ? whole : whole + fragment);
          expect(times(read('log.md'), sha256(fragment))).toBe(point === 'salvage-begun' ? 0 : 1);
          host = await startHost();
        } else {
          host = await startHost();
        }
        let seen = await host.settled();
        if (act === 'child') {
          expect(wasHit()).toBe(true);
          expect(heldCodes(seen)).toEqual(['ledger-fragment']);
        }
        expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, reviewed: before.reviewed, reviews: 0, gaps: [] });
        expect(read(LEDGER)).toBe(whole);
        kept();
        seen = await publish(host, 'five');
        expect(seen.outcomes).toEqual(['credited']);
        coherent(from, ['one', 'four', 'five'], seen, rows);
        salvagedOnce(fragment, rows);
        kept();
        await host.stop();
      }, 120_000);
    }
  }

  test('with no loss of the Host: OKFy moves the fragment to log.md before the next Review, which writes once and is credited for that alone; so is a later one', async () => {
    const host = await startHost();
    const from = tip();
    const before = await publish(host, 'one');
    makeDrafts();
    const old = tip();
    const rows = [await propose('idea-one'), await propose('idea-two')];
    const fragment = await tear('idea-torn');
    const kept = keeps();
    await host.arm('five');
    await host.say('five');
    await host.reviewed(2);
    let seen = await host.settled();
    // No stop was needed on the way, and nothing was refused, sent twice or closed as unclear.
    expect(seen).toMatchObject({ outcomes: ['credited', 'credited'], reviews: 4, stop: null, planHeld: false, outstanding: 0, fault: null, paused: false, gaps: [] });
    expect(heldCodes(seen)).toEqual([]);
    expect(seen.notices.filter(n => n.startsWith('bundle-ledger-row-incomplete:'))).toHaveLength(1);
    // The credit is no false one: it stands for exactly one write, on the branch and settled, and for the rows read for it.
    expect(seen.attempts).toHaveLength(2);
    expect(seen.attempts[1]).toMatchObject({ withdrawn: false, intent: { ref: `refs/heads/${branch}`, phase: 'settled', outcome: 'published', old, new: tip() } });
    expect(git('rev-list', '--count', `${old}..${branch}`)).toBe('1');
    expect(seen.reviewed).toBeGreaterThan(before.reviewed);
    expect(seen.reviewed).toBeGreaterThanOrEqual(Number(seen.rows.find(row => row.includes('news about notes/five'))!.split(' ')[0]));
    coherent(from, ['one', 'five'], seen, rows);
    salvagedOnce(fragment, rows);
    kept();
    seen = await publish(host, 'six');
    expect(seen).toMatchObject({ outcomes: ['credited', 'credited', 'credited'], stop: null, outstanding: 0, gaps: [] });
    expect(seen.attempts).toHaveLength(3);
    coherent(from, ['one', 'five', 'six'], seen, rows);
    salvagedOnce(fragment, rows);
    kept();
    await readsTheTip(seen);
    await host.stop();
  }, 120_000);

  // Fictional, of the form alone, and put together here so that no scanner takes this file for a leak.
  const SECRET = `ghp_${'Fictional0'.repeat(4).slice(0, 36)}`;
  /** The files under `dir` that hold the value. */
  const holders = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String)
    .filter(name => statSync(join(dir, name), { throwIfNoEntry: false })?.isFile() && readFileSync(join(dir, name)).includes(SECRET)).sort();

  test('a fragment with a secret-shaped value (put there by hand): not salvaged, said nowhere, held until its owner takes it out', async () => {
    const { from, before } = await lost('after-refs');
    const rows = [await propose('idea-one'), await propose('idea-two')];
    const torn = `{"action": "create", "actor": "fixture/1", "note": "${SECRET}`;
    appendFileSync(join(bundle, LEDGER), torn);
    const kept = keeps();
    const host = await startHost();
    let seen = await stands(host, before, 'ledger-fragment');
    // The files of what landed were brought up to date in front of it; the rest is as it was.
    const settled = `${git('show', `${branch}:${LEDGER}`)}\n${rows.join('\n')}\n`;
    expect(read(LEDGER)).toBe(`${settled}${torn}`);
    expect(holders(root)).toEqual([`agent/bundle/${LEDGER}`]);
    expect(JSON.stringify(seen)).not.toContain(SECRET);
    await host.arm('five');
    writeFileSync(join(bundle, LEDGER), settled);
    seen = await resumed(host, before);
    expect(seen.gaps).toEqual([]);
    coherent(from, ['one', 'four', 'five'], seen, rows);
    expect(holders(root)).toEqual([]);
    kept();
    await host.stop();
  }, 120_000);

  test('a proposal with a secret-shaped value is refused whole, also beside a held publication, and the next Review writes once', async () => {
    const { from } = await lost('after-refs');
    const were = everything();
    const answer = await okfy([launcher, 'serve', bundle], 'okfy_propose', proposal('idea-secret', `Fictional ${SECRET}.`));
    expect(answer!.content[0].text).toContain('E_PROPOSAL_SECRET');
    expect(answer!.content[0].text).not.toContain(SECRET);
    expect(everything()).toEqual(were);
    expect(holders(root)).toEqual([]);
    const host = await startHost();
    await host.settled();
    const seen = await publish(host, 'five');
    expect(seen.outcomes).toEqual(['credited']);
    coherent(from, ['one', 'four', 'five'], seen);
    await host.stop();
  }, 120_000);
});

describe.skipIf(!HAS_OKFY)('a HEAD that names no branch, or another one, with only AF\'s own timer', () => {
  /** HEAD alone changes: no file, index entry or branch. */
  const detach = () => git('update-ref', '--no-deref', 'HEAD', tip());
  const attach = (name = branch) => git('symbolic-ref', 'HEAD', `refs/heads/${name}`);

  for (const [at, lands] of [['after-intent', false], ['after-refs', true], ['before-outcome', true]] as const) {
    test(`detached after a loss ${at}: held, nothing changed or credited; with the branch back the next Review writes once`, async () => {
      const { from, before } = await lost(at);
      const kept = keeps();
      // OKFy killed between the refs and the index leaves git's index.lock, so that no git commits the old index. A person
      // who does not wait for the Host removes it, as git says.
      expect(existsSync(join(bundle, '.git/index.lock'))).toBe(at === 'after-refs');
      rmSync(join(bundle, '.git/index.lock'), { force: true });
      git('checkout', '-q', '--detach');
      const host = await startHost();
      let seen = await host.until(s => heldCodes(s).length > 0, 10_000);
      expect(heldCodes(seen)).not.toEqual([]);
      seen = await stands(host, before, heldCodes(seen)[0]!);
      const during = await reading(seen);
      expect(during.isError).toBe(true);
      expect(during.text).toContain('detached');
      kept();
      await host.arm('five');
      attach();
      seen = await resumed(host, before);
      expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0, gaps: [] });
      coherent(from, ['one', ...(lands ? ['four'] : []), 'five'], seen);
      kept();
      await readsTheTip(seen);
      await host.stop();
    }, 150_000);
  }

  test('detached with no loss: a Review writes nothing and gets no credit; with the branch back a later one writes once', async () => {
    let host = await startHost();
    const from = tip();
    const before = await publish(host, 'one');
    makeDrafts();
    const kept = keeps();
    detach();
    const were = everything();
    await host.arm('five', 'five');
    await host.say('five');
    const during = await host.reviewed(2, 10_000);
    expect(during.outcomes.slice(1)).not.toContain('credited');
    expect(during).toMatchObject({ reviewed: before.reviewed, gaps: [] });
    expect(everything()).toEqual(were);
    expect(git('rev-parse', 'HEAD')).toBe(tip());
    attach();
    const end = await goesOn(host, 2, () => expect(everything()).toEqual(were));
    host = end.host;
    kept();
    coherent(from, ['one', 'five'], end.seen);
    expect(end.verdict).toEqual(ITSELF);
    await host.stop();
  }, 120_000);

  for (const torn of [false, true]) {
    test(`the branch has the commit, the epoch does not, and another branch is checked out${torn ? ', beside a torn row' : ''}: held; back on it, closed as unclear with a gap`, async () => {
      const { from, before } = await lost('before-outcome');
      git('update-ref', 'refs/okfy/epoch', epoch().epoch);
      const rows = [await propose('idea-one'), await propose('idea-two')];
      const whole = read(LEDGER);
      const fragment = torn ? await tear('idea-torn') : '';
      const kept = keeps();
      git('branch', 'other');
      attach('other');
      let host = await startHost();
      let seen = await host.until(s => heldCodes(s).length > 0, 10_000);
      seen = await stands(host, before, heldCodes(seen)[0] ?? 'main-not-validated');
      expect(seen.attempts[1]!.unclear).toBeUndefined();
      expect(read(LEDGER)).toBe(whole + fragment);
      expect(read('log.md')).not.toContain('salvage:');
      await host.arm('five');
      attach();
      seen = await resumed(host, before);
      expect(seen).toMatchObject({ stop: null, planHeld: false, outstanding: 0 });
      expect(seen.attempts[1]).toMatchObject({ unclear: 'commit-without-epoch' });
      expect(seen.gaps).toHaveLength(1);
      expect(seen.gaps[0]).toMatchObject({ reason: 'write-unconfirmed', cause: 'publication-unclear' });
      coherent(from, ['one', 'four', 'five'], seen, rows);
      if (torn) salvagedOnce(fragment, rows);
      expect(git('rev-parse', 'other')).toBe(git('rev-parse', `${branch}^`)); // never written to
      kept();
      await host.stop();
    }, 150_000);
  }
});
