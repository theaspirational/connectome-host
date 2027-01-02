/**
 * gitPublication: which Git branch of the memory folder each branch of the conversation has its memory on.
 *
 * A command such as `/branchto` takes the conversation back to an earlier message, on a branch of Chronicle. The memory is in
 * another store, so without this it stayed where it was: the agent went on with rules and notes made from messages
 * that it can no longer see. Here the memory goes along:
 *
 *  - A new branch of the conversation gets the memory as it was before the first Review that read a row which the new branch
 *    does not have (`forkPoint`). The rows a Review read are in its commit (`Okfy-Span`; `Okfy-Review-Seq` before rc.7), and two
 *    branches number the rows they share alike (`partAt`). Only a write that this conversation published counts, since a memory
 *    that was taken over has the numbers of another one; it is known by its `Okfy-Operation`, which a rewrite of the history
 *    keeps. A person's commit before that point stays in, a later one does not.
 *  - Where nothing would be left behind, no file is touched: the conversation in use goes on on the Git branch that is
 *    checked out, and of the other one only the commit is remembered. So a cut of rows that no Review has read, a
 *    suppression and a repair of the record leave the memory on `main`.
 *  - Going back to a branch of the conversation checks out its Git branch as it was left.
 *  - What is no memory (dna/, protocols/, the bundle's purpose and settings) belongs to the agent, not to a conversation. It is
 *    carried along in a commit of its own where the two differ: the next window of either has the agent's DNA as it is now.
 *
 * What is kept is plain records of Chronicle (`appendJson`), as in publication-journal.ts: they are read over all of its branches,
 * and no cut of the conversation takes them back. Three rules make them safe to be wrong or old:
 *
 *  1. HEAD is the truth for the conversation that was used last. A person who checks out another branch by hand moves
 *     that conversation's memory there, as before.
 *  2. A move is recorded before Git is touched. After a crash in the middle of it the files are of one of its two commits, which is
 *     checked byte by byte before they are put right.
 *  3. A Git branch or commit that is not there any more is as if it had never been recorded: where the memory was is worked out again.
 *
 * Nothing is moved over a change that nobody committed, beside a publication that is not settled, or beside a git at work.
 * Review writes then wait (strategy.ts, `memory-branch`), and it is tried again. Nothing is ever deleted here: every Git
 * branch stays.
 *
 * Branches of the conversation from before this file are taken as they are found: the memory they share at the first start is the
 * memory each of them goes on from.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { JsStore } from '@animalabs/chronicle';
import { MEMORY_LEDGER, type BundleStore } from './bundle-store.js';
import { BRANCH_REF_RE, GIT_ID_RE } from './digests.js';
import { TURNED_ON } from './facts-turn-on.js';
import type { StoredStates } from './host-api.js';
import { REVIEW_ACTOR } from './write-origin.js';

const HEADS = 'refs/heads/';
/** Of the bundle's root, what holds memory; of meta/ only the receipt ledger does. Everything else is the agent's own. */
const MEMORY = new Set(['core', 'notes', 'proposals', 'index', 'index.md', 'log.md']);
const LEDGER_NAME = MEMORY_LEDGER.slice('meta/'.length);
/** The subject of the commit that carries the agent's own files along. */
const CARRIED = "Carry the agent's own files along to the memory of another conversation branch";
/** How many paths a refusal names. */
const SHOWN_PATHS = 5;

/** What of a Chronicle branch is read here. */
export interface ConversationBranch { id: string; name: string; parentId?: string | null; branchPoint?: number | null }

/**
 * The last sequence two branches of one store share: up to the point where they part both hold the same rows under the same
 * numbers, and past it each one's numbers are its own. Infinity for one branch, -Infinity where the store knows of no shared
 * history. The same rule as agent-framework's own (`branchesPartAt`, which is private there).
 */
export function partAt(branches: readonly ConversationBranch[], a: string, b: string): number {
  if (a === b) return Number.POSITIVE_INFINITY;
  const byId = new Map(branches.map(branch => [branch.id, branch]));
  /** `id` and each branch it descends from, with the last sequence it shares with that one. */
  const line = (id: string) => {
    const shared = new Map<string, number>();
    let through = Number.POSITIVE_INFINITY;
    for (let at = byId.get(id); at && !shared.has(at.id); at = at.parentId != null ? byId.get(at.parentId) : undefined) {
      shared.set(at.id, through);
      if (at.branchPoint == null) break;
      through = Math.min(through, at.branchPoint);
    }
    return shared;
  };
  const ofA = line(a);
  for (const [id, through] of line(b)) {
    const shared = ofA.get(id);
    if (shared !== undefined) return Math.min(shared, through);
  }
  return Number.NEGATIVE_INFINITY;
}

type Named = { id: string; name: string };
type At = { ref: string; commit: string };
type MemoryBranchRecord =
  /** `branch` is in use and has its memory on `ref`, which is checked out. `parted`: others, whose memory is at this commit and has no branch of its own. */
  | { kind: 'bind'; branch: Named; ref: string; parted?: Array<Named & { commit: string }> }
  /** Git is about to be moved for `branch`. */
  | { kind: 'move'; branch: Named; from: At; to: At };

/** What of the memory is left on the other branch, for the person who moved the conversation. */
export interface LeftBehind { ref: string; reviews: number; byHand: number; pages: number }
export type MemoryBranchResult =
  | { status: 'here' }
  | { status: 'moved'; ref: string; left: LeftBehind | null }
  | ({ status: 'held' } & MemoryObstacle);
/**
 * Why Git is not moved now. `proposals`: all that is not committed is proposals that nobody decided on. `detached`: no branch
 * is checked out, so somebody looks at an old commit. `refused`: Git would not, in its own words.
 */
export type MemoryObstacle = { why: 'uncommitted' | 'proposals'; paths: string[] } | { why: 'refused'; said: string }
  | { why: 'detached' | 'publication' | 'git' };
/**
 * What is known of a write by its `Okfy-Operation`: where in the store its last attempt was opened, so that what the model had
 * read lies before that; null for one that this conversation did not publish.
 */
export type OpenedAt = (operationId: string) => number | null;

type BranchStore = Pick<JsStore, 'appendJson' | 'getRecordIdsByType' | 'sync'> & {
  getRecords(ids: string[]): ReturnType<StoredStates['records']>;
  currentBranch(): Named;
  listBranches(): ConversationBranch[];
};
type MemoryGit = Pick<BundleStore, 'gitAnswer' | 'rootPath'>;

const named = (value: unknown): value is Named => typeof (value as Named | null)?.id === 'string' && typeof (value as Named).name === 'string';
const at = (value: unknown): value is At => BRANCH_REF_RE.test(String((value as At | null)?.ref)) && GIT_ID_RE.test(String((value as At).commit));

/** One stored record, or null where it says nothing that is known here: the rules above do without it. */
function readRecord(value: unknown): MemoryBranchRecord | null {
  const v = value as Record<string, unknown> | null;
  if (v === null || typeof v !== 'object' || !named(v.branch)) return null;
  if (v.kind === 'move') return at(v.from) && at(v.to) ? v as MemoryBranchRecord : null;
  if (v.kind !== 'bind' || !BRANCH_REF_RE.test(String(v.ref))) return null;
  const { parted } = v;
  return parted === undefined || (Array.isArray(parted) && parted.every(one => named(one) && GIT_ID_RE.test(String((one as { commit?: unknown }).commit))))
    ? v as MemoryBranchRecord : null;
}

/** The Chronicle record type of one resident's memory branches. */
export function memoryBranchRecordType(namespace: string): string {
  return `${namespace}/bundle-memory:memory-branch`;
}

/** One per open store and resident, and the only one that moves the bundle's HEAD. */
export class MemoryBranches {
  private readonly type: string;
  /** By the ID of a conversation's branch: the Git branch of its memory, or the commit it is at where it has none of its own. */
  private readonly known = new Map<string, Named & ({ ref: string } | { commit: string })>();
  /** The conversation that was used last. */
  private active: (Named & { ref: string }) | null = null;
  /** A move that is recorded and not known to be done. */
  private moving: Extract<MemoryBranchRecord, { kind: 'move' }> | null = null;

  constructor(private readonly store: BranchStore, namespace: string, private readonly bundle: MemoryGit) {
    this.type = memoryBranchRecordType(namespace);
    for (const record of store.getRecords(store.getRecordIdsByType(this.type))) {
      let read: MemoryBranchRecord | null = null;
      try {
        read = record ? readRecord(JSON.parse(record.payload.toString('utf8'))) : null;
      } catch { /* as one that is not known here */ }
      if (read) this.apply(read);
    }
  }

  /**
   * Bring the memory to the conversation branch in use. Safe to repeat: what is done already is found done. `ready`: no
   * publication is under way, so that Git may be moved; without it only what needs no move is done. Throws where Git gives no
   * answer; nothing is then known to have moved, and the next call goes on from what it finds.
   */
  settle(ready: boolean, openedAt: OpenedAt): MemoryBranchResult {
    const head = this.head();
    const now = this.store.currentBranch();
    // Under a person who looks at an old commit nothing is moved. The conversation used last has its memory as soon as they are back.
    if (head === null) return this.elsewhere() ? { status: 'held', why: 'detached' } : { status: 'here' };
    const branches = this.store.listBranches();
    if (this.moving) {
      const { from, to, branch } = this.moving;
      const whole = this.repair(this.moving, head);
      if (to.ref === head.ref) this.write({ kind: 'bind', branch, ref: head.ref });
      // Back where it came from, and nobody wants it any more: over, so that no later start takes a person's files for its own.
      else if (this.active?.id === now.id && (whole || head.ref !== from.ref || head.commit !== from.commit)) this.write({ kind: 'bind', branch: this.active, ref: head.ref });
    }
    if (!this.active) {
      // The first start with this file: each conversation goes on from the memory they had together.
      this.bind(now, head, branches.filter(({ id }) => id !== now.id));
      return { status: 'here' };
    }
    if (this.active.ref !== head.ref) {
      // Rule 3: the memory folder came back without the branch (an older copy, or a clone of one branch), and HEAD is on the
      // memory of another conversation. Else rule 1.
      const { id } = this.active;
      const owner = this.commitOf(this.active.ref) !== null ? undefined
        : [...this.known.values()].find(one => one.id !== id && 'ref' in one && one.ref === head.ref);
      this.write({ kind: 'bind', branch: owner ?? this.active, ref: head.ref });
    }
    if (this.active.id === now.id) return { status: 'here' };

    const own = this.known.get(now.id);
    let target: { ref: string | null; commit: string } | null = null;
    let left: LeftBehind | null = null;
    if (own) {
      const commit = this.commitOf('ref' in own ? own.ref : own.commit);
      if (commit !== null) target = { ref: 'ref' in own ? own.ref : null, commit };
    }
    if (!target) {
      const base = this.nearest(branches, now.id);
      if (base) {
        const commit = this.forkPoint(base.commit, base.shared, openedAt);
        if (commit !== base.commit) left = this.leftBehind(commit, base);
        target = { ref: null, commit };
      }
    }
    // Nothing to go by (a store whose branches share no history): the memory stays, as it did before this file.
    if (!target || target.ref === head.ref) {
      this.bind(now, head, []);
      return { status: 'here' };
    }
    if (target.ref === null && target.commit === head.commit) {
      this.bind(now, head, [...this.known.values()].filter(one => one.id !== now.id && 'ref' in one && one.ref === head.ref));
      return { status: 'here' };
    }

    if (!ready) return { status: 'held', why: 'publication' };
    const obstacle = this.obstacle();
    if (obstacle) return { status: 'held', ...obstacle };
    // Tried before and refused, or cut off: the same branch and commit again, not another of each.
    const again = target.ref === null && this.moving?.branch.id === now.id && isDeepStrictEqual(this.moving.from, head) &&
      this.commitOf(this.moving.to.ref) === this.moving.to.commit ? this.moving.to : null;
    const commit = again?.commit ?? this.withAgentFiles(target.commit, head.commit);
    const ref = again?.ref ?? target.ref ?? this.freeName(now, commit);
    const move = { kind: 'move' as const, branch: { id: now.id, name: now.name }, from: head, to: { ref, commit } };
    // One that Git refuses is tried again and again, and recorded once.
    if (!isDeepStrictEqual(this.moving, move)) this.write(move);
    const was = this.commitOf(ref);
    if (was !== commit) this.git('update-ref', '-m', 'memory of another conversation branch', ref, commit, was ?? '0'.repeat(commit.length));
    // It refuses, and changes nothing, where it would lose a change made since the look above, or a file that .gitignore hides.
    const { status, stderr } = this.bundle.gitAnswer(['-c', 'core.hooksPath=/dev/null', 'switch', '--quiet', '--no-guess',
      '--no-recurse-submodules', '--no-overwrite-ignore', ref.slice(HEADS.length)]);
    if (status !== 0) return { status: 'held', why: 'refused', said: stderr.replace(/\s+/g, ' ').trim().slice(0, 300) };
    this.write({ kind: 'bind', branch: { id: now.id, name: now.name }, ref });
    return { status: 'moved', ref, left };
  }

  /** What in the memory folder stands against a move, whichever it is, or null. */
  obstacle(): MemoryObstacle | null {
    if (this.head() === null) return { why: 'detached' };
    // First: files that a killed git left half written are told as its lock, not as a person's change.
    if (this.locked()) return { why: 'git' };
    const paths = this.uncommitted();
    if (paths.length === 0) return null;
    const proposals = paths.filter(path => path.startsWith('proposals/'));
    return proposals.length > 0 && paths.every(path => proposals.includes(path) || path === MEMORY_LEDGER || path === 'log.md')
      ? { why: 'proposals', paths: proposals } : { why: 'uncommitted', paths };
  }

  /** Whether the memory is the one of another conversation branch than the one in use. */
  elsewhere(): boolean { return this.active !== null && this.active.id !== this.store.currentBranch().id; }

  /** Whether it is not known yet which conversation the memory is of: no start of this version found a branch checked out. */
  get unbound(): boolean { return this.active === null; }

  /** Whether the memory in use is the one of this branch of the conversation, so that going there moves nothing. */
  isOf(branch: string): boolean { return this.active?.name === branch; }

  /** Files with a change that nobody committed, a new one included. What .gitignore leaves out is not looked at. */
  private uncommitted(): string[] {
    const rows = this.git('status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames').split('\0').filter(Boolean);
    return rows.map(row => row.slice(3));
  }

  /** Whether a git is at work in the bundle, or a killed one left its lock. */
  private locked(): boolean {
    return ['index.lock', 'HEAD.lock'].some(name => lstatSync(join(this.bundle.rootPath, '.git', name), { throwIfNoEntry: false }) !== undefined);
  }

  private bind(branch: Named, head: At, parted: readonly Named[]): void {
    this.write({ kind: 'bind', branch: { id: branch.id, name: branch.name }, ref: head.ref,
      ...(parted.length > 0 ? { parted: parted.map(({ id, name }) => ({ id, name, commit: head.commit })) } : {}) });
  }

  private write(record: MemoryBranchRecord): void {
    this.store.appendJson(this.type, record);
    this.store.sync();
    this.apply(record);
  }

  private apply(record: MemoryBranchRecord): void {
    if (record.kind === 'move') {
      this.moving = record;
      return;
    }
    const { branch: { id, name }, ref, parted } = record;
    for (const one of parted ?? []) this.known.set(one.id, { id: one.id, name: one.name, commit: one.commit });
    this.active = { id, name, ref };
    this.known.set(id, this.active);
    this.moving = null;
  }

  /**
   * Files that a move left half written: each differs between the commit it came from and the one it went to, and is as in one of
   * them, or none is touched. Only while HEAD is still at one of the two. Whether nothing is left uncommitted.
   */
  private repair({ from, to }: { from: At; to: At }, head: At): boolean {
    const paths = this.uncommitted();
    if (paths.length === 0) return true;
    if (this.locked() || ![from, to].some(end => end.ref === head.ref && end.commit === head.commit)) return false;
    const ours = paths.every(path => {
      const [old, next] = [from, to].map(({ commit }) => this.blobOf(commit, path));
      const file = lstatSync(join(this.bundle.rootPath, path), { throwIfNoEntry: false });
      if (old === next || (file && !file.isFile())) return false;
      const there = file ? this.git('hash-object', '--no-filters', '--', path).trim() : null;
      return there === old || there === next;
    });
    if (ours) this.git('reset', '--quiet', '--hard', 'HEAD');
    return ours;
  }

  /** The known conversation that shares the longest stretch with `id`, with its memory; the one in use where two share as much. */
  private nearest(branches: readonly ConversationBranch[], id: string): { ref: string | null; commit: string; shared: number } | null {
    let best: { ref: string | null; commit: string; shared: number } | null = null;
    const first = this.active?.id;
    for (const one of [...this.known.values()].sort((a, b) => Number(b.id === first) - Number(a.id === first))) {
      const shared = partAt(branches, one.id, id);
      if (shared === Number.NEGATIVE_INFINITY || (best && shared <= best.shared)) continue;
      const ref = 'ref' in one ? one.ref : null;
      const commit = this.commitOf(ref ?? (one as { commit: string }).commit);
      if (commit !== null) best = { ref, commit, shared };
    }
    return best;
  }

  /**
   * The last commit of `tip` before the first write of this conversation whose model read a row after `shared`; `tip` where there
   * is none. A Review names its rows. A write that names none, and the second step of an Idle Review, which names only the row
   * where the reviewed stretch ends, may have read everything up to where its attempt was opened.
   */
  private forkPoint(tip: string, shared: number, openedAt: OpenedAt): string {
    const late = this.history(['--reverse', tip]).find(({ operation, from, through }) => {
      const opened = operation === null ? null : openedAt(operation);
      return opened !== null && (from < through ? through : Math.max(through, opened)) > shared;
    });
    return late ? this.git('rev-parse', '--verify', `${late.commit}^1`).trim() : tip;
  }

  /** The commits of a first-parent history; `from` and `through`: the rows that a Review's own commit names, else 0. */
  private history(range: readonly string[]): Array<{ commit: string; from: number; through: number; operation: string | null; carried: boolean }> {
    return this.git('log', '--first-parent', '--format=%H%x02%B%x01', ...range).split('\x01').flatMap(entry => {
      const [commit = '', message = ''] = entry.trimStart().split('\x02');
      if (!GIT_ID_RE.test(commit)) return [];
      const lines = message.split('\n');
      const review = lines.includes(`Okfy-Actor: ${REVIEW_ACTOR}`);
      const rows = lines.flatMap(line => (review ? /^Okfy-(?:Review-Seq|Span): (\d+)-(\d+)$/ : /^Okfy-Review-Seq: (\d+)-(\d+)$/).exec(line)?.slice(1).map(Number) ?? []);
      return [{ commit, from: rows.length > 0 ? Math.min(...rows) : 0, through: Math.max(0, ...rows),
        operation: lines.find(line => line.startsWith('Okfy-Operation:'))?.slice('Okfy-Operation:'.length).trim() ?? null, carried: lines[0] === CARRIED || TURNED_ON.test(lines[0]!) }];
    });
  }

  private leftBehind(commit: string, base: { ref: string | null; commit: string }): LeftBehind {
    const made = this.history([`${commit}..${base.commit}`]);
    const pages = this.git('diff', '--name-only', '--no-renames', '-z', commit, base.commit, '--', 'core/', 'notes/').split('\0')
      .filter(path => path.endsWith('.md') && !path.startsWith('notes/timeline/'));
    return { ref: (base.ref ?? base.commit).replace(HEADS, ''), reviews: made.filter(one => one.operation !== null).length,
      byHand: made.filter(one => one.operation === null && !one.carried).length, pages: pages.length };
  }

  /** `commit`, or a child of it that has the agent's own files (all but the memory) as they are in `head`. */
  private withAgentFiles(commit: string, head: string): string {
    const top = this.entries(commit);
    const topNow = this.entries(head);
    const meta = mixed(this.entries(`${commit}:meta`), this.entries(`${head}:meta`), name => name === LEDGER_NAME);
    const root = mixed(top, topNow, name => MEMORY.has(name));
    root.delete('meta');
    if (meta.size > 0) root.set('meta', `040000 tree ${this.tree(meta)}`);
    const tree = this.tree(root);
    if (tree === this.git('rev-parse', '--verify', `${commit}^{tree}`).trim()) return commit;
    // The bundle's Git may find its author elsewhere: the last commit says whom.
    const [name = '', email = ''] = this.git('log', '-1', '--format=%an%n%ae', head).split('\n');
    const who = (key: string, value: string) => this.bundle.gitAnswer(['config', '--local', '--get', key]).status === 0 ? [] : ['-c', `${key}=${value}`];
    return this.git(...who('user.name', name), ...who('user.email', email), '-c', 'commit.gpgSign=false',
      'commit-tree', tree, '-p', commit, '-m', CARRIED).trim();
  }

  /** One level of a tree, by name: `mode type oid`. Empty where there is no such tree. */
  private entries(tree: string): Map<string, string> {
    const { status, stdout } = this.bundle.gitAnswer(['ls-tree', '-z', tree]);
    if (status !== 0) {
      if (tree.endsWith(':meta')) return new Map();
      throw new Error('git ls-tree failed in the memory folder');
    }
    // As bytes: Git gives them back as they came, whatever a name is written in.
    return new Map(stdout.toString('latin1').split('\0').filter(Boolean).map(row => {
      const cut = row.indexOf('\t');
      return [row.slice(cut + 1), row.slice(0, cut)];
    }));
  }

  private tree(entries: ReadonlyMap<string, string>): string {
    const { status, stdout } = this.bundle.gitAnswer(['mktree', '-z'],
      Buffer.from([...entries].map(([name, entry]) => `${entry}\t${name}\0`).join(''), 'latin1'));
    if (status !== 0) throw new Error('git mktree failed in the memory folder');
    return stdout.toString('ascii').trim();
  }

  /** A branch for the memory of a conversation branch, named after it: a new one, or the one an interrupted move made at this commit. */
  private freeName({ id, name }: Named, commit: string): string {
    const plain = name.normalize('NFKD').replace(/[^A-Za-z0-9_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'conversation';
    const taken = new Set([...this.known.values()].flatMap(one => ('ref' in one && one.id !== id ? one.ref : [])));
    for (let i = 1; ; i++) {
      const ref = `${HEADS}memory-${plain}${i > 1 ? `-${i}` : ''}`;
      if (taken.has(ref)) continue;
      const there = this.commitOf(ref);
      if (there === null || there === commit) return ref;
    }
  }

  /** The branch that is checked out, and its commit; null when HEAD is on none. */
  private head(): At | null {
    const { status, stdout } = this.bundle.gitAnswer(['symbolic-ref', '-q', 'HEAD']);
    if (status === 1) return null;
    const ref = stdout.toString('utf8').replace(/\n$/, '');
    const commit = status === 0 ? this.commitOf(ref) : null;
    if (commit === null || !BRANCH_REF_RE.test(ref)) throw new Error('The memory folder has no readable HEAD');
    return { ref, commit };
  }

  private commitOf(revision: string): string | null {
    const { status, stdout } = this.bundle.gitAnswer(['rev-parse', '--verify', '--quiet', `${revision}^{commit}`]);
    const commit = stdout.toString('ascii').trim();
    return status === 0 && GIT_ID_RE.test(commit) ? commit : null;
  }

  private blobOf(commit: string, path: string): string | null {
    const { status, stdout } = this.bundle.gitAnswer(['rev-parse', '--verify', '--quiet', `${commit}:${path}`]);
    return status === 0 ? stdout.toString('ascii').trim() : null;
  }

  private git(...args: string[]): string {
    const { status, stdout } = this.bundle.gitAnswer(args);
    if (status !== 0) throw new Error(`git ${args.find(arg => /^[a-z]+(?:-[a-z]+)*$/.test(arg)) ?? ''} failed in the memory folder`);
    return stdout.toString('utf8');
  }
}

/** The entries of `then` that are memory, and those of `now` that are not. */
function mixed(then: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>, memory: (name: string) => boolean): Map<string, string> {
  return new Map([...[...then].filter(([name]) => memory(name)), ...[...now].filter(([name]) => !memory(name))]);
}

/** Why the memory did not follow the conversation, or can't now, for a person to read. */
export function obstacleText(held: MemoryObstacle): string {
  if ('paths' in held) {
    const more = held.paths.length - SHOWN_PATHS;
    return `the memory folder has ${held.why === 'proposals' ? 'proposals that nobody decided on' : 'changes that nobody committed'}: ${held.paths.slice(0, SHOWN_PATHS).map(path => JSON.stringify(path)).join(', ')}` +
      (more > 0 ? ` and ${more} more` : '');
  }
  if ('said' in held) return `Git would not check it out${held.said ? ` (${held.said})` : ''}`;
  return held.why === 'publication' ? 'a write to the memory is not settled yet'
    : held.why === 'detached' ? 'the memory folder has an old commit checked out, and no branch'
      : 'a git at work holds a lock file in the .git directory of the memory, or its Git gave no answer';
}

/** What a person is told of a move that left something behind, or null. */
export function leftBehindText(left: LeftBehind | null): string | null {
  if (!left || left.reviews + left.byHand === 0) return null;
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const made = [left.reviews > 0 ? count(left.reviews, 'memory write') : '', left.byHand > 0 ? count(left.byHand, 'change') + ' made by hand' : '']
    .filter(Boolean).join(' and ');
  return `The memory went back with it: ${made} (${count(left.pages, 'page')} of core and notes) stayed on the old branch, in Git as ${left.ref}.`;
}
