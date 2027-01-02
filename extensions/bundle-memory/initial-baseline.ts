/**
 * Acceptance of a bundle's existing `main` as the initial confirmed baseline
 * (EQN70 A4.3).
 *
 * Called only under `gitPublication` (strategy.ts, validateMain): at a start
 * ahead of the session's first publication, and before a contradictory attempt
 * is closed. It is a read-only check that returns a value. It writes no bundle byte, ref or
 * index, no memory state and no new store, and it activates, stages or
 * credits nothing: the active and the pending generation stay as stored, and
 * a pending one is still activated only by a real rollover.
 *
 * `main` below is the bundle's own branch, whatever its name: the local branch
 * HEAD names (as OKFy takes it), which must be the one the prior names.
 *
 * Interface for the caller (A4.2)
 *
 *  1. The caller supplies the confirmed prior: the branch, and the commit and
 *     tree of it that it already holds as confirmed. This module never picks, repairs or
 *     advances it. A prior that is not exactly what `main` is now is refused.
 *  2. The caller excludes every other writer of the bundle repository, its
 *     working tree and the memory state from before it read the prior until it
 *     has made its own durable use of the result, without a break, and says so
 *     with `writersExcluded: true`. No lock is taken here. Every mutable input
 *     is read twice and a difference is refused, but that only detects a broken
 *     exclusion; it does not replace it. If the exclusion ends, the result is
 *     void: exclude again and call again.
 *  3. The caller says whether a memory state must exist (`expect`). "Fresh" is
 *     never inferred from a missing state: a state that should exist and does
 *     not is reported as lost.
 *  4. An accepted baseline says what `main` holds and which stored generation
 *     that is. It proves no operation: a commit (or its `Okfy-Operation` line)
 *     does not show that a write was confirmed, may be replayed or can be
 *     recovered, so nothing here names one. A recorded write journal is refused
 *     whatever the bundle holds; it is settled only by the existing explicit
 *     reconciliation. Older debt that does not block (`unconfirmed`) is handed
 *     on as unconfirmed and must stay so.
 *  5. `refused`: the inputs were read and do not qualify. `unavailable`: a
 *     needed read gave no answer, so nothing is known; retry it, and never
 *     treat it as absence. `lost`: the storage that must hold a confirmed
 *     record was read and does not have it; retrying does not help. None of the
 *     three may be turned into a fresh baseline.
 *
 * Compared with the working tree: `core/`, `dna/` and the memory ledger only.
 * `notes/` must be taken from the commit, not from disk. An uncommitted file under
 * `core/` that the memory never reads (`core/.DS_Store`) does not stand in the way
 * and is named in the result (`stray`).
 */
import { accessSync, constants, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { JsStore } from '@animalabs/chronicle';
import { digest, GIT_ID_RE, SHA256_RE } from './digests.js';
import { BundleGitError, inventoryDifference, MEMORY_LEDGER, strayCoreFiles, type BundleStore, type CoreFileBytes } from './bundle-store.js';
import { samePath } from './files.js';
import { isPlainObject as isObject, memoryStateId, readStoredMemoryState, storedStateFault } from './strategy.js';
import type { BundleGenerationRecord, PendingGeneration, PersistedBundleStrategyState } from './types.js';

/** What the caller already holds as confirmed (interface, points 1 and 2). */
export interface ConfirmedMainPrior {
  /** The branch without `refs/heads/`, exactly as Git has it. */
  branch: string;
  /** Full object IDs. */
  commit: string;
  tree: string;
  /** The caller's statement that every other writer is excluded, without a break. */
  writersExcluded: true;
}

/** Where the memory state is read, and whether one must exist (interface, point 3). */
export interface InitialBaselineState {
  expect: 'fresh' | 'existing';
  /** Throws when the store cannot answer: that is never read as "no state". */
  read(): { registered: boolean; value: unknown; currentSequence: number };
  /** A running Host only: why its in-process memory work is not settled, or null. */
  unsettled?(stored: unknown): string | null;
}

/** The state of a stopped Host, or of one not started yet, read from its open Chronicle store. */
export function storedBaselineState(
  store: Pick<JsStore, 'listStates' | 'getStateJson' | 'currentSequence'>,
  namespace: string,
  expect: 'fresh' | 'existing',
): InitialBaselineState {
  return { expect, read: () => readStoredMemoryState(store, memoryStateId(namespace)) };
}

/** A stored generation, as stored, with where its core was found committed. */
export interface BaselineGeneration {
  gen: number;
  tag: `gen.${number}`;
  coreSha256: string;
  reviewedThroughSequence: number;
  /** The commit the state records (null: the first generation, which records none). */
  gitCommit: string | null;
  /** A commit of `main`'s first-parent history whose core is this generation's. Not evidence of any operation. */
  /** Null: the history was rewritten, and it is not asked for. */
  coreFoundAt: string | null;
}

export interface InitialBaseline {
  version: 1;
  branch: string;
  commit: string;
  tree: string;
  /** Null: the recipe pins none. */
  dnaSha256: string | null;
  /** The core `main` holds, and its complete committed file list (sha256 of the raw bytes). */
  core: { sha256: string; files: ReadonlyArray<{ relativePath: string; sha256: string }> };
  /** Files on disk under core/ that are not committed and no part of the memory (strayCoreFiles). They stay where they are. */
  stray: readonly string[];
  origin: 'fresh' | 'existing';
  /** The stored generation `main`'s core is: the pending one when there is one. Null: fresh, no generation exists. */
  confirmedBy: 'active' | 'pending' | null;
  active: BaselineGeneration | null;
  pending: BaselineGeneration | null;
  /** The stored state this was accepted against. Null: fresh. */
  state: { sha256: string; reviewedThroughSequence: number } | null;
  /** Old debt found in the state: carried on, confirmed by nothing here. */
  unconfirmed: {
    /** Stretches the window passed over with a Review write unconfirmed. */
    writeUnconfirmedGaps: ReadonlyArray<{ fromSequence: number; throughSequence: number }>;
    /** Other stretches passed over without Review credit. */
    unreviewedGaps: number;
    pressureEpisode: boolean;
    windowMoveOwed: boolean;
    timelineEntriesOwed: number;
  };
}

const TEXT = {
  refused: {
    'prior-invalid': 'The confirmed prior is not a branch with a full commit and tree ID and writers excluded',
    'repository-ambiguous': 'The bundle repository can show other history than its own (grafts, shallow, partial or shared objects)',
    'repository-busy': 'A Git operation is unfinished in the bundle repository',
    'not-on-branch': 'The bundle repository does not have the confirmed branch checked out',
    'main-moved': 'The branch has commits after the confirmed prior',
    'main-diverged': 'The branch does not contain the confirmed prior',
    'tree-mismatch': 'The confirmed commit does not have the confirmed tree',
    'bundle-invalid': 'The bundle holds an entry that cannot be part of a baseline',
    'dna-invalid': 'The DNA on disk is not the pinned DNA',
    'dna-mismatch': 'The committed DNA or the stored DNA binding is not the pinned DNA',
    'core-mismatch': 'The core on disk or of the confirmed generation is not the core the branch holds',
    'ledger-uncommitted': 'The memory ledger on disk is not the committed one',
    'state-present': 'A fresh baseline was asked for and a memory state exists',
    'state-invalid': 'The stored memory state is malformed',
    'state-unsettled': 'The running Host has unsettled memory work',
    'unresolved-write': 'A Review write is recorded as unresolved; reconcile it first',
    'generation-unproven': 'A stored generation is not proven by the history of the branch',
    'changed': 'An input changed during the check; the writers were not excluded',
  },
  unavailable: {
    'bundle-unavailable': 'The bundle could not be read',
    'git-unavailable': 'The bundle repository gave no usable answer',
    'state-unavailable': 'The memory state store could not be read',
  },
  lost: {
    'main-lost': 'The bundle repository is readable and does not have the confirmed branch',
    'commit-lost': 'The bundle repository is readable and a confirmed commit, or part of its tree, is not in it',
    'state-lost': 'The memory state store is readable and the state that must exist is not in it',
  },
} as const;

type Failure = { [S in keyof typeof TEXT]: { status: S; code: keyof (typeof TEXT)[S]; reason: string } }[keyof typeof TEXT];
export type InitialBaselineResult = { status: 'accepted'; baseline: Readonly<InitialBaseline> } | Failure;

class Stop extends Error {
  constructor(readonly failure: Failure) { super(failure.reason); }
}
function stop<S extends keyof typeof TEXT>(status: S, code: keyof (typeof TEXT)[S] & string, detail?: string): never {
  const text = (TEXT[status] as Record<string, string>)[code]!;
  throw new Stop({ status, code, reason: detail ? `${text} (${detail})` : text } as Failure);
}

const NOTE_RE = /^notes(?:\/[a-z0-9][a-z0-9_-]*)+$/;
/** How many core versions back a generation that records no commit is looked for. */
const MAX_CORE_VERSIONS = 256;
const isMissing = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) === undefined;

/**
 * Check that the bundle's `main` is the caller's confirmed prior and is what
 * the DNA pin, the working tree and the memory state say it is. Synchronous
 * and read-only. Never throws for an input it can classify.
 */
export function acceptInitialBaseline(request: {
  prior: ConfirmedMainPrior;
  /** Bound to the recipe's DNA pin, or to none (gitPublication): then nothing is asked of dna/, which no Review writes. */
  bundle: BundleStore;
  state: InitialBaselineState;
  /**
   * gitPublication only: whether this commit and the ledger now on disk are the ones OKFy itself answered for
   * (publication-link.ts). Absent: the ledger on disk must be the committed one, byte for byte.
   */
  ledgerAnswered?: (commit: string) => boolean;
  /**
   * gitPublication, ahead of a session's first publication: Git's lock files do not stand in the way. They say that a git
   * runs or was killed, not that `main` is in question, and OKFy, which moves a dead git's aside, is asked only by a plan.
   */
  locksAllowed?: boolean;
  /**
   * The owner rewrote the history of a version this session had confirmed: the generations before the present core are
   * not asked of it. The core, the DNA, the ledger and the state are, as ever.
   */
  rewritten?: boolean;
}): InitialBaselineResult {
  const { prior, bundle, state } = request;
  try {
    if (!isObject(prior) || typeof prior.branch !== 'string' || prior.branch === '' || prior.writersExcluded !== true ||
        typeof prior.commit !== 'string' || !GIT_ID_RE.test(prior.commit) ||
        typeof prior.tree !== 'string' || !GIT_ID_RE.test(prior.tree) || prior.tree.length !== prior.commit.length) {
      stop('refused', 'prior-invalid');
    }
    const { branch, commit, tree } = prior;
    const repo = new MainHistory(bundle, branch, request.locksAllowed === true);
    const before = readMutable(bundle, repo, state);
    const history = repo.confirm(before.main, commit, tree);

    const dna = bundle.dnaSha256 === undefined ? null : bundle.loadVerifiedDna();
    if (dna && !dna.ok) return dna.code === 'unreadable' ? stop('unavailable', 'bundle-unavailable') : stop('refused', 'dna-invalid', dna.code);
    const dnaDiffers = dna && inventoryDifference(bundle.committedFiles(commit, 'dna'), before.dna);
    if (dnaDiffers) stop('refused', 'dna-mismatch', dnaDiffers);

    const files = bundle.committedCoreFiles(commit);
    const stray = strayCoreFiles(files, before.core);
    const coreDiffers = inventoryDifference(files, new Map([...before.core].filter(([path]) => !stray.includes(path))));
    if (coreDiffers) stop('refused', 'core-mismatch', coreDiffers);
    const coreAt = (at: string): string =>
      bundle.coreSnapshotOfFiles(at === commit ? files : repo.coreFiles(at), dna?.text).sha256;
    const core = coreAt(commit);
    if (request.ledgerAnswered ? !request.ledgerAnswered(commit)
      : before.ledger !== bundle.committedFileDigest(commit, MEMORY_LEDGER)) stop('refused', 'ledger-uncommitted');

    const stored = before.state;
    const generations = stored === null ? null : acceptState(stored, before.currentSequence, dna?.sha256 ?? null, core, history, repo, coreAt, request.rewritten === true);

    const after = readMutable(bundle, repo, state);
    const dnaAfter = dna && bundle.loadVerifiedDna();
    // Unrelated history may be stored meanwhile; the memory state itself may not change.
    if (!isDeepStrictEqual({ ...after, currentSequence: 0 }, { ...before, currentSequence: 0 }) ||
        (dnaAfter && (!dnaAfter.ok || dnaAfter.sha256 !== dna!.sha256))) stop('refused', 'changed');

    const gaps = stored?.v1Gaps ?? [];
    const unconfirmedGaps = gaps.filter(g => g.reason === 'write-unconfirmed');
    return {
      status: 'accepted',
      baseline: deepFreeze({
        version: 1,
        branch,
        commit,
        tree,
        dnaSha256: dna?.sha256 ?? null,
        core: { sha256: core, files: files.map(f => ({ relativePath: f.relativePath, sha256: digest(f.bytes) })) },
        stray,
        origin: stored ? 'existing' : 'fresh',
        confirmedBy: generations ? (generations.pending ? 'pending' : 'active') : null,
        active: generations?.active ?? null,
        pending: generations?.pending ?? null,
        state: stored ? { sha256: digest(JSON.stringify(stored)), reviewedThroughSequence: stored.reviewedThroughSequence } : null,
        unconfirmed: {
          writeUnconfirmedGaps: unconfirmedGaps.map(g => ({ fromSequence: g.fromSequence, throughSequence: g.throughSequence })),
          unreviewedGaps: gaps.length - unconfirmedGaps.length,
          pressureEpisode: stored?.v1Pressure != null,
          windowMoveOwed: stored?.v1WindowMove != null,
          timelineEntriesOwed: stored?.v1Timeline?.owed.length ?? 0,
        },
      } satisfies InitialBaseline),
    };
  } catch (err) {
    if (err instanceof Stop) return err.failure;
    return classify(err);
  }
}

/** A failure no check named. Only an error that is neither Git's nor the file system's speaks about the bundle's content. */
function classify(err: unknown): Failure {
  const named = (fn: () => never): Failure => {
    try { return fn(); } catch (s) { return (s as Stop).failure; }
  };
  if (err instanceof BundleGitError) return named(() => stop('unavailable', 'git-unavailable'));
  const code = (err as NodeJS.ErrnoException | null)?.code;
  // A path that was listed and is gone when it is read.
  if (code === 'ENOENT') return named(() => stop('refused', 'changed'));
  if (code !== undefined) return named(() => stop('unavailable', 'bundle-unavailable'));
  return named(() => stop('refused', 'bundle-invalid'));
}

/** Everything outside immutable commits, read in full on each call. */
function readMutable(bundle: BundleStore, repo: MainHistory, source: InitialBaselineState) {
  const root = bundle.rootPath;
  try {
    // Listed first: `existsSync`, which the bundle reads use, calls an unreadable directory absent.
    // A bundle or .git that is not there at all may be an unmounted one, so it is not called lost.
    for (const dir of ['', '.git', 'core', ...(bundle.dnaSha256 === undefined ? [] : ['dna']), 'meta']) {
      const path = join(root, dir);
      const entry = lstatSync(path, { throwIfNoEntry: dir === '' || dir === '.git' });
      if (!entry?.isDirectory()) continue;
      readdirSync(path);
      accessSync(path, constants.X_OK);
    }
  } catch {
    stop('unavailable', 'bundle-unavailable');
  }
  const main = repo.readMain();
  const disk = { core: bundle.rawInventory('core'), dna: bundle.dnaSha256 === undefined ? new Map<string, string>() : bundle.rawInventory('dna'), ledger: bundle.worktreeFileDigest(MEMORY_LEDGER) };

  let read: ReturnType<InitialBaselineState['read']>;
  try {
    read = source.read();
  } catch {
    return stop('unavailable', 'state-unavailable');
  }
  const { registered, value, currentSequence } = read;
  const absent = value === null || value === undefined;
  // A registered state always has a value: the Host saves one in the start that registers it.
  if (absent && (registered || source.expect !== 'fresh')) stop('lost', 'state-lost');
  if (!absent && source.expect !== 'existing') stop('refused', 'state-present');
  const unsettled = absent ? null : source.unsettled?.(value) ?? null;
  if (unsettled !== null) stop('refused', 'state-unsettled', unsettled);
  return { main, ...disk, state: absent ? null : structuredClone(value) as PersistedBundleStrategyState, currentSequence };
}

/** The stored generations, once the state is well formed, settled, bound to this DNA and proven by `main`'s history. */
function acceptState(
  state: PersistedBundleStrategyState,
  currentSequence: number,
  dnaSha256: string | null,
  mainCore: string,
  history: readonly string[],
  repo: MainHistory,
  coreAt: (commit: string) => string,
  rewritten: boolean,
): { active: BaselineGeneration; pending: BaselineGeneration | null } {
  if (!isObject(state) || state.version !== 3 || !Array.isArray(state.activeFiles)) stop('refused', 'state-invalid');
  // Before anything is compared: with a journal, main may hold a landed write no generation confirms.
  if (state.reviewWriteJournal !== undefined && state.reviewWriteJournal !== null) stop('refused', 'unresolved-write');
  if (dnaSha256 !== null && state.dnaSha256 !== dnaSha256) stop('refused', 'dna-mismatch', 'the state is bound to other DNA');
  let fault: string | null;
  try {
    fault = storedStateFault(state, currentSequence);
  } catch {
    fault = 'unreadable';
  }
  if (fault) stop('refused', 'state-invalid', fault);
  const { activeGeneration: active, pendingGeneration: pending } = state;
  if (!isDeepStrictEqual(state.generations.at(-1), active)) stop('refused', 'state-invalid', 'the active generation is not the last one');

  // Each generation: exact shape, numbered from 0, credit never falling, and only the first without a commit.
  const chain: Array<BundleGenerationRecord | PendingGeneration> = [...state.generations, ...(pending ? [pending] : [])];
  chain.forEach((g, i) => {
    if (!validGeneration(g, i) || (i > 0 && g.reviewedThroughSequence < chain[i - 1]!.reviewedThroughSequence) ||
        g.reviewedThroughSequence > state.reviewedThroughSequence) {
      stop('refused', 'state-invalid', `generation ${i} is malformed`);
    }
  });
  if (pending && !pending.provenance.every(p => isObject(p) && typeof p.id === 'string' &&
      ['chronicle-message', 'bundle-note', 'external'].includes(p.sourceType))) {
    stop('refused', 'state-invalid', 'pending provenance is malformed');
  }

  // Each recorded commit is in main's own history, no later generation at an older commit.
  if (!rewritten) {
    const depth = new Map(history.map((commit, i) => [commit, i]));
    let newestAllowed = history.length;
    for (const g of chain) {
      if (g.gitCommit === null) continue;
      const at = depth.get(g.gitCommit);
      if (at === undefined) {
        repo.requireCommit(g.gitCommit, 'generation-unproven');
        return stop('refused', 'generation-unproven', `${g.tag} records a commit outside the branch`);
      }
      if (at > newestAllowed) stop('refused', 'generation-unproven', `${g.tag} records an older commit than the one before it`);
      newestAllowed = at;
    }
  }

  // main and the disk hold the confirmed core: the pending one while a pending generation waits.
  if ((pending ?? active).coreSha256 !== mainCore) stop('refused', 'core-mismatch', `the state confirms ${(pending ?? active).tag}`);
  const found = (g: BundleGenerationRecord | PendingGeneration, within: () => readonly string[]): BaselineGeneration => {
    const at = rewritten ? null : g.gitCommit !== null ? (coreAt(g.gitCommit) === g.coreSha256 ? g.gitCommit : undefined)
      : within().find(commit => coreAt(commit) === g.coreSha256);
    if (at === undefined) stop('refused', 'generation-unproven', `the core of ${g.tag} is not in the branch's history where it must be`);
    return { gen: g.gen, tag: g.tag, coreSha256: g.coreSha256, reviewedThroughSequence: g.reviewedThroughSequence,
      gitCommit: g.gitCommit, coreFoundAt: at };
  };
  return {
    active: found(active, () => pending ? repo.coreVersions(pending.gitCommit!) : [history[0]!]),
    pending: pending ? found(pending, () => []) : null,
  };
}

function validGeneration(g: unknown, index: number): boolean {
  if (!isObject(g) || g.gen !== index || g.tag !== `gen.${index}`) return false;
  const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
  const note = g.sharedNote;
  return typeof g.coreSha256 === 'string' && SHA256_RE.test(g.coreSha256) && count(g.reviewedThroughSequence) &&
    (g.gitCommit === null ? index === 0 : typeof g.gitCommit === 'string' && GIT_ID_RE.test(g.gitCommit)) &&
    (note === undefined || (isObject(note) && typeof note.id === 'string' && NOTE_RE.test(note.id) &&
      typeof note.sha256 === 'string' && SHA256_RE.test(note.sha256)));
}

/** Read-only questions about `main`, each told apart from "no answer". */
class MainHistory {
  private readonly gitDir: string;
  /** The full name of `main`. */
  private readonly ref: string;
  constructor(private readonly bundle: BundleStore, branch: string, private readonly locksAllowed: boolean) {
    this.ref = `refs/heads/${branch}`;
    this.gitDir = join(resolve(bundle.rootPath), '.git');
  }

  /** The commit `main` names, with `main` checked out in a repository at rest whose history is its own. */
  readMain(): string {
    this.requireOwnHistory();
    for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply',
      ...(this.locksAllowed ? [] : ['index.lock', 'HEAD.lock', 'packed-refs.lock', `${this.ref}.lock`])]) {
      if (!isMissing(join(this.gitDir, name))) stop('refused', 'repository-busy', name);
    }
    const top = this.lines(['rev-parse', '--show-toplevel'])[0];
    if (top === undefined || !samePath(top, realpathSync(this.bundle.rootPath))) stop('unavailable', 'git-unavailable');
    const head = this.bundle.gitAnswer(['symbolic-ref', '-q', 'HEAD']);
    if (head.status === 1 && head.stderr === '') stop('refused', 'not-on-branch', 'detached');
    if (head.status !== 0) stop('unavailable', 'git-unavailable');
    // As bytes: a name that is not UTF-8 is no name the caller can have stated.
    if (!head.stdout.equals(Buffer.from(`${this.ref}\n`))) stop('refused', 'not-on-branch');
    const main = this.bundle.gitAnswer(['rev-parse', '-q', '--verify', this.ref]);
    const id = main.stdout.toString('ascii').trim();
    if (main.status === 0 && GIT_ID_RE.test(id)) return id;
    // No main: lost only when both places a ref can be were read and do not have it.
    if (main.stderr !== '' || !isMissing(join(this.gitDir, this.ref)) || !isMissing(join(this.gitDir, 'reftable'))) {
      stop('unavailable', 'git-unavailable');
    }
    readdirSync(join(this.gitDir, 'refs/heads'));
    if (!isMissing(join(this.gitDir, 'packed-refs'))) accessSync(join(this.gitDir, 'packed-refs'), constants.R_OK);
    return stop('lost', 'main-lost');
  }

  /** `main` is exactly the prior, whole. Returns its first-parent history, newest first. */
  confirm(main: string, commit: string, tree: string): string[] {
    this.requireCommit(main);
    this.requireCommit(commit);
    const history = this.firstParents(main);
    if (main !== commit) {
      const contained = this.bundle.gitAnswer(['merge-base', '--is-ancestor', commit, main]);
      if (contained.status > 1) stop('unavailable', 'git-unavailable');
      stop('refused', contained.status === 0 ? 'main-moved' : 'main-diverged', `the branch is at ${main}`);
    }
    if (this.lines(['rev-parse', '--verify', `${commit}^{tree}`])[0] !== tree) stop('refused', 'tree-mismatch');
    this.requireWhole(commit);
    return history;
  }

  /** First-parent history, newest first. Where the walk breaks off, the commit it needed next is asked for by name. */
  private firstParents(main: string): string[] {
    const answer = this.bundle.gitAnswer(['rev-list', '--first-parent', main]);
    const listed = answer.stdout.toString('ascii').split('\n').filter(Boolean);
    if (answer.status === 0) return listed;
    let at = listed.at(-1) ?? main;
    // Git may stop a commit or two before it prints the last one it read.
    for (let i = 0; i < 4; i++) {
      const parent = /^tree .+\nparent ([0-9a-f]+)\n/.exec(this.bundle.gitAnswer(['cat-file', 'commit', at]).stdout.toString('utf8'))?.[1];
      if (!parent) break;
      this.requireCommit(parent);
      at = parent;
    }
    return stop('unavailable', 'git-unavailable');
  }

  /** The object is a commit of this repository; otherwise `lost`, but only on proof (`requirePresent`). */
  requireCommit(commit: string, otherwise: 'prior-invalid' | 'generation-unproven' = 'prior-invalid'): void {
    const answer = this.bundle.gitAnswer(['cat-file', '--batch-check=%(objecttype)'], `${commit}\n`);
    const text = answer.stdout.toString('utf8').trim();
    if (answer.status !== 0 || answer.stderr !== '') stop('unavailable', 'git-unavailable');
    if (text === `${commit} missing`) this.lost(commit);
    if (text !== 'commit') stop('refused', otherwise, `${commit} is not a commit`);
  }

  /** Every tree and file object of the commit is there. */
  private requireWhole(commit: string, ...paths: string[]): void {
    const answer = this.bundle.gitAnswer(['rev-list', '--objects', '--no-walk', '--missing=print', commit, ...(paths.length ? ['--', ...paths] : [])]);
    if (answer.status !== 0) stop('unavailable', 'git-unavailable');
    const missing = answer.stdout.toString('utf8').split('\n').find(line => line.startsWith('?'));
    if (missing) this.lost(missing.slice(1));
  }

  /** An earlier commit's core files. */
  coreFiles(commit: string): CoreFileBytes[] {
    this.requireWhole(commit, 'core/');
    return this.bundle.committedCoreFiles(commit);
  }

  /** First-parent commits up to `from` holding each core `main` had, newest first, bounded. */
  coreVersions(from: string): string[] {
    const changed = this.lines(['rev-list', '--first-parent', `--max-count=${MAX_CORE_VERSIONS}`, from, '--', 'core/']);
    if (changed.length === 0) return [from];
    // Before the oldest change: the core main started with (usually none).
    const start = this.lines(['rev-list', '--first-parent', '--max-count=2', changed.at(-1)!])[1];
    return start ? [...changed, start] : changed;
  }

  /**
   * Git says the object is missing. It says the same of storage it could not
   * open, so `lost` needs every place it could be read here and found without it.
   */
  private lost(id: string): never {
    const objects = join(this.gitDir, 'objects');
    readdirSync(objects);
    const pack = join(objects, 'pack');
    const packs = isMissing(pack) ? [] : readdirSync(pack);
    for (const name of packs) {
      const other = name.endsWith('.pack') ? name.replace(/\.pack$/, '.idx') : name.endsWith('.idx') ? name.replace(/\.idx$/, '.pack') : null;
      if (other === null) continue;
      accessSync(join(pack, name), constants.R_OK);
      if (!packs.includes(other)) stop('unavailable', 'git-unavailable');
    }
    if (!isMissing(join(objects, id.slice(0, 2), id.slice(2)))) stop('unavailable', 'git-unavailable');
    return stop('lost', 'commit-lost', id);
  }

  private requireOwnHistory(): void {
    for (const name of ['shallow', 'info/grafts', 'objects/info/alternates']) {
      if (!isMissing(join(this.gitDir, name))) stop('refused', 'repository-ambiguous', name);
    }
    const pack = join(this.gitDir, 'objects/pack');
    // A partial clone: git could go to a remote for an object that is not here.
    if (!isMissing(pack) && readdirSync(pack).some(name => name.endsWith('.promisor'))) stop('refused', 'repository-ambiguous', 'partial clone');
  }

  private lines(args: readonly string[]): string[] {
    const answer = this.bundle.gitAnswer(args);
    if (answer.status !== 0) stop('unavailable', 'git-unavailable');
    return answer.stdout.toString('utf8').split('\n').filter(Boolean);
  }
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}
