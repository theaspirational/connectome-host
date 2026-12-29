/**
 * The connection between the Review writer and OKFy's Git publication
 * (`publication.py`): the same OKFy child, the same stdio, and the attempts in
 * Chronicle (publication-journal.ts). Used only under the extension's
 * `gitPublication` option.
 *
 * What OKFy's MCP adapter must do, and only when it is started with
 * `OKFY_PUBLICATION_SCRATCH` (an absolute private directory of mode 0700 outside the bundle, the same after a restart):
 *
 *  0. `okfy_plan_begin` first removes each clone of this bundle that a killed process left there, and none that somebody
 *     still holds by its lock. It refuses a ledger that a killed client left in the middle of a row.
 *  1. Every change is a step of one open plan, and a plan is published as one
 *     commit (publication-plan.ts). There is no write outside a plan on this
 *     connection. One plan at a time.
 *  2. While `okfy_plan_publish` runs it sends requests on the same stdio: method
 *     PUBLICATION_READY, params `{ ready }`,
 *     answered `{ attempt }`; then PUBLICATION_RECORD, params `{ intent }`, answered `{ stored: true }` once the intent is
 *     on disk. An error, any other result, the end of the input or a deadline
 *     ends the publication, and no later answer is taken. Input is read while the tool runs.
 *  3. `okfy_publication_recover` `{ intent }` answers
 *     `publication.recover(bundle, intent)` as it is.
 *  4. `okfy_publication_ledger` `{}` answers `publication.ledger_state(bundle)`
 *     as it is (a35033eb).
 *  5. `okfy_publication_reconcile` `{ expected }` answers
 *     `publication.reconcile(bundle, expected)` as it is (1cb44a8a). `expected` is one
 *     complete, unmodified answer of (4). It gives a ledger that is only a shorter
 *     first part of HEAD's the rest of it, or moves a fragment at its end into
 *     log.md, and names what was not recorded. Asked only once no attempt is
 *     outstanding (`recover` first: a ledger behind HEAD may be that publication's own, with proposals filed after it). It restores no proposal.
 *     It also moves the lock files of a dead git aside, and names in `locks` those that would stop a publication now.
 *  6. `okfy_publication_status` `{ intent }` reads what is known of a stored
 *     intent and changes nothing. It and (3) name the leftover Git lock files of
 *     an uncertain answer in `locks`.
 *
 * Both are OKFy's own methods. Agent-framework hands them to this private
 * connection alone (`answerRequests`), which its framework does not know, and
 * answers any other on it as unknown.
 *
 * The Host asks for no `okfy_propose`.
 *
 *  7. `okfy_publication_rebase` `{ epoch, main }` answers `publication.rebase(bundle, epoch, main)` as it is: once main
 *     was rewritten below the last published commit, it puts an epoch that says nothing is published over the one that
 *     names that commit, so that writes go on. Asked only where every attempt is settled. An OKFy that lacks it still
 *     refuses every write then, and the Host keeps Review writes stopped and looks again (`epochFault`).
 *
 * No request is kept or sent again: recovery needs the stored intent only.
 */
import { randomUUID } from 'node:crypto';
import { MEMORY_LEDGER, type BundleStore } from './bundle-store.js';
import { digest, GIT_ID_RE, SHA256_RE } from './digests.js';
import type { OkfyProcessOwner } from './okfy-process.js';
import { OkfyWriteRefusedError } from './okfy.js';
import type { PublicationContradiction, PublicationIntent, PublicationJournal } from './publication-journal.js';
import { PLAN_BEGIN_TOOL, PLAN_DISCARD_TOOL, PLAN_PUBLISH_TOOL, PublicationPlan, fields, hasExactly, type Fields } from './publication-plan.js';
import { REVIEW_ACTOR } from './write-origin.js';

export const PUBLICATION_READY = 'okfy/publication-ready';
export const PUBLICATION_RECORD = 'okfy/publication-record';
export const PUBLICATION_RECOVER_TOOL = 'okfy_publication_recover';
export const PUBLICATION_STATUS_TOOL = 'okfy_publication_status';
export const PUBLICATION_LEDGER_TOOL = 'okfy_publication_ledger';
export const PUBLICATION_RECONCILE_TOOL = 'okfy_publication_reconcile';
export const PUBLICATION_REBASE_TOOL = 'okfy_publication_rebase';
export const PUBLICATION_SCRATCH_ENV = 'OKFY_PUBLICATION_SCRATCH';

/** The open store's journal, or null while no store is open. */
export type PublicationJournalSource = () => PublicationJournal | null;

/**
 * Asked ahead of every plan and again ahead of its publication: the code of what in the ledger stands against it, after OKFy settled what it can, or null.
 * Another OKFy client may have been killed in the middle of a row since the last look, also during this Review.
 */
export type LedgerBeforeWrite = () => Promise<string | null>;

export const ledgerStandsText = (code: string): string => `the memory ledger stands against a publication (${code}); nothing was sent`;

/** What a Review client that publishes by Git refs offers the reconciliation. */
export interface PublicationClient {
  /** Whether the connected OKFy adapter does the things above. Rejects when it could not be asked. */
  supported(): Promise<boolean>;
  /** The child ended under a plan, or a write got no answer: it is to be drained, and this client replaced. */
  lost(): boolean;
  /** `publication.recover` for a stored intent: OKFy's answer. It never applies the operation. */
  recover(intent: PublicationIntent): Promise<unknown>;
  /** `okfy_publication_status` for a stored intent: OKFy's answer. Read-only. */
  status(intent: PublicationIntent): Promise<unknown>;
  /** `publication.ledger_state`: read-only. Rejects when there is no answer of the known form. */
  ledger(): Promise<PublicationLedger>;
  /**
   * `publication.reconcile` for this very answer. `refused`: this request changed nothing. Rejects when it is not known
   * what it did; look again (`ledger`) before anything is asked again, also the same.
   */
  reconcile(expected: PublicationLedger): Promise<LedgerReconciliation | 'refused'>;
  /** `publication.rebase`: publications may go on over a main that lost the last published commit. Read the epoch again afterwards. */
  rebase?(epoch: string, main: string): Promise<void>;
  /**
   * Once for this client, and only where a clone is there: have OKFy remove what killed processes left in its private
   * directory. OKFy does that at the start of a plan, so an empty one is begun and discarded. Never rejects.
   */
  removeLeftClones?(): Promise<void>;
}

/** What OKFy did to the ledger, and what it names as not recorded: a path and a status, never any text. */
export interface LedgerReconciliation {
  effect: 'completed' | 'salvaged' | 'unchanged';
  /** The ledger as OKFy left it. */
  ledger: PublicationLedger;
  /** Proposal files that HEAD has and the working tree lacks. Not why: a file somebody deleted looks the same. */
  missingProposals: ReadonlyArray<{ path: string; decision: MissingProposalDecision }>;
  /** Git's own lock files that would stop a publication now: OKFy moved a dead git's aside, and waited for a live one's. */
  locks: string[];
}
const MISSING_PROPOSAL_DECISIONS = ['not-recorded', 'recorded', 'unknown'] as const;
type MissingProposalDecision = typeof MISSING_PROPOSAL_DECISIONS[number];

/** A stretch of the ledger, in bytes. */
interface LedgerExtent { length: number; sha256: string }

/** OKFy's answer about `meta/memory.jsonl`, field for field and never changed here: a reconciliation sends it back whole. */
export type PublicationLedger = Readonly<{ version: 1; path: typeof MEMORY_LEDGER }> & (
  | { state: 'valid'; reason: null; head: string; file: LedgerExtent; committed: LedgerExtent; pending: LedgerExtent & { rows: number }; torn: null }
  | { state: 'torn'; reason: string; head: string; file: LedgerExtent; committed: LedgerExtent; pending: LedgerExtent & { rows: number };
      torn: LedgerExtent & { kind: 'proposal' | 'fragment' | 'other' } }
  | { state: 'invalid' | 'changed'; reason: string; head: string; file: LedgerExtent; committed: LedgerExtent; pending: null; torn: null }
  | { state: 'unknown'; reason: string; head: null; file: null; committed: null; pending: null; torn: null });

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const EMPTY_SHA256 = digest('');

/** `{ length, sha256, ...extra }` with nothing else in it, or null. */
function extent(value: unknown, ...extra: string[]): (LedgerExtent & Fields) | null {
  const v = fields(value);
  return hasExactly(v, ['length', 'sha256', ...extra]) && isCount(v.length) && typeof v.sha256 === 'string' &&
    SHA256_RE.test(v.sha256) && (v.length === 0) === (v.sha256 === EMPTY_SHA256) ? v as LedgerExtent & Fields : null;
}

/**
 * The answer of `okfy_publication_ledger`, itself and not a copy, or a throw.
 * Its form and measurements are checked, not the rows: what a pending row may
 * be is OKFy's to say.
 */
export function readPublicationLedger(value: unknown): PublicationLedger {
  const v = fields(value);
  const measured = ['head', 'file', 'committed', 'pending', 'torn'];
  const known = (): boolean => {
    if (!hasExactly(v, ['version', 'path', 'state', 'reason', ...measured]) || v.version !== 1 || v.path !== MEMORY_LEDGER) return false;
    if (v.state === 'valid' ? v.reason !== null : typeof v.reason !== 'string') return false;
    if (v.state === 'unknown') return measured.every(key => v[key] === null);
    const [file, committed] = [extent(v.file), extent(v.committed)];
    if (typeof v.head !== 'string' || !GIT_ID_RE.test(v.head) || !file || !committed) return false;
    if (v.state === 'invalid' || v.state === 'changed') return v.pending === null && v.torn === null;
    if (v.state !== 'valid' && v.state !== 'torn') return false;
    const pending = extent(v.pending, 'rows');
    if (!pending || !isCount(pending.rows) || (pending.length === 0 && pending.rows !== 0)) return false;
    const torn = v.state === 'torn' ? extent(v.torn, 'kind') : null;
    if (v.state === 'torn' ? !torn || torn.length === 0 || !['proposal', 'fragment', 'other'].includes(torn.kind as string) : v.torn !== null) return false;
    const added = pending.length + (torn?.length ?? 0);
    return file.length === committed.length + added && (added > 0 || file.sha256 === committed.sha256);
  };
  if (!known()) throw new Error('OKFy gave no ledger answer of the known form');
  return v as unknown as PublicationLedger;
}

/**
 * What of the ledger stands against a settlement, or null. Pending proposals do
 * not, and neither does a whole one that lacks only its LF: OKFy keeps it and
 * ends the line with its next append. Null for `ledger`: there is no answer that
 * fits the bundle as it is now.
 */
export function ledgerFault(
  ledger: PublicationLedger | null,
): 'ledger-unknown' | 'ledger-changed' | 'ledger-invalid' | 'ledger-short' | 'ledger-fragment' | null {
  if (!ledger || ledger.state === 'unknown') return 'ledger-unknown';
  // Whether it is a first part of HEAD's, byte for byte, OKFy checks before it completes it.
  if (ledger.state === 'changed' && ledger.file.length < ledger.committed.length) return 'ledger-short';
  if (ledger.state === 'torn') return { proposal: null, fragment: 'ledger-fragment' as const, other: 'ledger-invalid' as const }[ledger.torn.kind];
  return ledger.state === 'valid' ? null : `ledger-${ledger.state}`;
}

/** The faults OKFy can end itself (`reconcile`). Every other is the owner's, or asked about again. */
export const isLedgerMendable = (fault: string | null): fault is 'ledger-short' | 'ledger-fragment' =>
  fault === 'ledger-short' || fault === 'ledger-fragment';

/** Whether the answer is about the bundle as it is at `head` and on disk now. */
export function ledgerIsOf(ledger: PublicationLedger, head: string, bundle: Pick<BundleStore, 'worktreeFileDigest' | 'committedFileDigest'>): boolean {
  const same = (digest: string, measured: LedgerExtent) => (digest === 'absent' ? EMPTY_SHA256 : digest) === measured.sha256;
  return ledger.head === head && same(bundle.committedFileDigest(head, MEMORY_LEDGER), ledger.committed) &&
    same(bundle.worktreeFileDigest(MEMORY_LEDGER), ledger.file);
}

/** The answer of `okfy_publication_reconcile` to `expected`, or a throw when it does not say what became of exactly that. */
export function readLedgerReconciliation(value: unknown, expected: PublicationLedger): LedgerReconciliation | 'refused' {
  const v = fields(value);
  // Only OKFy's own refusal says that nothing was written.
  if (v?.version === 1 && v.error === 'E_LEDGER_RECONCILE' && v.effect === 'refused') return 'refused';
  const interrupted = fields(v?.interrupted);
  const missing = interrupted?.missing_proposals;
  const fault = ledgerFault(expected);
  const effect = fault === 'ledger-short' ? 'completed' : fault === 'ledger-fragment' ? 'salvaged' : 'unchanged';
  const known = (): boolean => {
    const keys = ['version', 'effect', 'replayed', 'reason', 'completed', 'fragment', 'ledger', 'interrupted'];
    // An earlier OKFy does not look for locks.
    if (!hasExactly(v, v && Object.hasOwn(v, 'locks') ? [...keys, 'locks'] : keys) || !Array.isArray(v.locks ?? []) || v.version !== 1 ||
        v.effect !== effect || typeof v.replayed !== 'boolean' || (effect === 'unchanged' && v.replayed) || v.reason !== null) return false;
    const completed = extent(v.completed);
    if (effect === 'completed' ? completed?.length !== expected.committed!.length - expected.file!.length : v.completed !== null) return false;
    const fragment = extent(v.fragment);
    if (effect === 'salvaged' ? fragment?.length !== expected.torn!.length || fragment.sha256 !== expected.torn!.sha256
      : v.fragment !== null) return false;
    const ledger = readPublicationLedger(v.ledger);
    const pending = expected.pending ?? { length: 0, sha256: EMPTY_SHA256, rows: 0 };
    return ledger.state === 'valid' && ledger.head === expected.head &&
      ledger.committed.length === expected.committed!.length && ledger.committed.sha256 === expected.committed!.sha256 &&
      ledger.pending.length === pending.length && ledger.pending.sha256 === pending.sha256 && ledger.pending.rows === pending.rows &&
      hasExactly(interrupted, ['command', 'missing_proposals']) && interrupted.command === (effect === 'salvaged' ? 'not-recorded' : null) &&
      Array.isArray(missing) && missing.every(item => hasExactly(fields(item), ['path', 'decision']) &&
        typeof item.path === 'string' && (MISSING_PROPOSAL_DECISIONS as readonly unknown[]).includes(item.decision));
  };
  if (!known()) throw new Error('OKFy gave no answer of the known form about the ledger it was asked to reconcile');
  return { effect, ledger: v!.ledger as PublicationLedger, missingProposals: missing as LedgerReconciliation['missingProposals'],
    locks: shownLocks(v!.locks) };
}

/** One path OKFy named, as a notice may show it: its file name comes from the bundle, so only a plain one is shown. */
const shownProposal = (path: string) => /^proposals\/[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.md$/.test(path) ? path : 'proposals/(name not shown)';
const MAX_SHOWN_PROPOSALS = 8;
const DECISION_TEXT: Record<MissingProposalDecision, string> = {
  'not-recorded': 'no decision recorded', recorded: 'a decision is recorded', unknown: 'the ledger cannot say whether it was decided',
};

/**
 * What a person is to know of tracked proposal files that are gone, or null: a file whose decision is recorded is as it
 * should be. It says what is there and what is not, and no cause.
 */
export function missingProposalsText(missing: LedgerReconciliation['missingProposals']): string | null {
  if (missing.every(item => item.decision === 'recorded')) return null;
  // Those that need a look first; the rest is counted.
  const order = [...missing.filter(item => item.decision !== 'recorded'), ...missing.filter(item => item.decision === 'recorded')];
  const shown = order.slice(0, MAX_SHOWN_PROPOSALS).map(item => `${shownProposal(item.path)} (${DECISION_TEXT[item.decision]})`);
  const more = order.length - shown.length;
  return `Proposal files that the bundle's HEAD has are missing in its working tree: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}. ` +
    'Why is not known. None was restored and no decision was made up; the owner looks at the file in HEAD and restores it, or decides anew';
}

const EPOCH = 'refs/okfy/epoch';

/** The object ID of OKFy's epoch with what it says of the last attempt, or null where nothing was published. Throws when it cannot be read. */
export function lastEpoch(git: Pick<BundleStore, 'gitAnswer'>): { epoch: string; attempt: string; outcome: unknown; commit: unknown } | null {
  const epoch = answerOf(git, 'for-each-ref', '--format=%(objectname)', EPOCH);
  if (epoch === '') return null;
  const last = fields(JSON.parse(answerOf(git, 'cat-file', 'blob', epoch)));
  if (!last || typeof last.attempt !== 'string' || !['epoch', 'outcome', 'commit'].every(key => Object.hasOwn(last, key))) throw new Error('unreadable');
  return { epoch, attempt: last.attempt, outcome: last.outcome, commit: last.commit };
}

function answerOf(git: Pick<BundleStore, 'gitAnswer'>, ...args: string[]): string {
  const { status, stdout, stderr } = git.gitAnswer(args);
  if (status !== 0 || stderr !== '') throw new Error('unreadable');
  return stdout.toString('utf8').trim();
}

/**
 * Whether OKFy would refuse every write over its epoch: the condition `publish`
 * checks first, read here (never changed) because OKFy has no call that says it
 * without a write, and a write costs a whole Review. `epoch-stale`: the last
 * published commit is not in main's first-parent history any more.
 */
export function epochFault(git: Pick<BundleStore, 'gitAnswer'>): 'epoch-stale' | 'publication-unsettled' | null {
  try {
    const last = lastEpoch(git);
    if (last?.outcome !== 'published') return null;
    return answerOf(git, 'rev-list', '--first-parent', 'HEAD').split('\n').includes(String(last.commit)) ? null : 'epoch-stale';
  } catch {
    return 'publication-unsettled';
  }
}

/**
 * Why no new conversation may begin over this bundle, or null. OKFy keeps `refs/okfy/epoch` from its first publication on,
 * so a bundle with one belongs to a conversation that is not here; a fresh install has none. Only read, never changed.
 * A bundle that gives no answer is not taken for a fresh one.
 */
export function lostConversation(git: Pick<BundleStore, 'gitAnswer' | 'rootPath'>): string | null {
  let epoch: string;
  try {
    const { status, stdout, stderr } = git.gitAnswer(['for-each-ref', '--format=%(objectname)', EPOCH]);
    if (status !== 0 || stderr !== '') throw new Error('unreadable');
    epoch = stdout.toString('utf8').trim();
  } catch {
    return `Bundle Memory: the memory bundle's Git repository could not be read (${git.rootPath}), so it is not known whether an earlier conversation ` +
      'published to it. No conversation was begun. Check the bundle and its mount, then start again.';
  }
  return epoch === '' ? null : `Bundle Memory: an earlier conversation published to this memory bundle (${EPOCH}), and its Chronicle is not here. ` +
    'No conversation was begun: an empty one could not go on from that memory. Check that the data directory is the right one and is mounted. ' +
    'If its data is lost, stop the Host and restore the data directory (sessions.json and sessions/) of the same resident from a backup ' +
    `that goes with this bundle, best one taken together with it. Leave the bundle, ${git.rootPath}, and ${EPOCH} as they are.`;
}

/** True when a `tools/list` inventory shows the publication contract: every tool of it, and a plan that shows the folders it is asked to watch. */
export function okfyTakesPublication(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false;
  const begin = fields(fields(tools.find(t => fields(t)?.name === PLAN_BEGIN_TOOL))?.inputSchema);
  return fields(begin?.properties)?.watch !== undefined && ['okfy_write', 'okfy_reorganize', PLAN_BEGIN_TOOL, PLAN_PUBLISH_TOOL, PLAN_DISCARD_TOOL, PUBLICATION_STATUS_TOOL,
    PUBLICATION_RECOVER_TOOL, PUBLICATION_LEDGER_TOOL, PUBLICATION_RECONCILE_TOOL].every(name => tools.some(t => fields(t)?.name === name));
}

/** What the publications of one Review client need of its OKFy process (OkfyProcess). */
export interface PublicationProcess {
  read(tool: string, input: Fields): Promise<string>;
  call(tool: string, input: Fields): Promise<string>;
  tools(): Promise<unknown>;
  alive(): boolean;
}

/**
 * Bind one Review client. `openPlan` is the only way to change anything over it (PublicationPlan); it, and every call of
 * the plan before its publication, throws OkfyWriteRefusedError where it fails: nothing was published.
 * `prepareScratch`: makes OKFy's private directory where it is gone, ahead of each plan, and throws over one that is not to be used.
 */
export function linkPublications(
  okfy: PublicationProcess,
  journalOf: PublicationJournalSource,
  ledgerBeforeWrite: LedgerBeforeWrite = async () => null,
  clonesLeft: () => boolean = () => false,
  prepareScratch: () => void = () => {},
): {
  openPlan(planId: string, input: Fields): Promise<PublicationPlan>; ledgerBeforePublication: LedgerBeforeWrite; client: PublicationClient;
  owner: Required<Omit<OkfyProcessOwner, 'starting'>>;
} {
  const supported = async () => okfyTakesPublication(await okfy.tools());
  /** The one plan of this client that may still be published. */
  let current: PublicationPlan | null = null;
  /** The attempts this client was given; an intent for any other is not stored. */
  const mine = new Set<string>();
  let lost = false;
  const answer = (method: unknown, params: unknown): Fields => {
    const said = fields(params);
    const journal = journalOf();
    if (!journal || !current) throw new Error('no publication of this client');
    if (method === PUBLICATION_READY && hasExactly(said, ['ready'])) {
      const attempt = current.ready(said.ready);
      mine.add(attempt);
      return { attempt };
    }
    const intent = fields(said?.intent);
    const attempt = intent?.attempt;
    if (method !== PUBLICATION_RECORD || !hasExactly(said, ['intent']) || !intent ||
        typeof attempt !== 'string' || !mine.has(attempt)) throw new Error('not a publication of this client');
    // An outcome may still come after its call was given up; a first intent may not.
    if (!journal.get(attempt)?.intent && !current.takes(attempt, intent)) throw new Error('not the announced publication');
    journal.record(attempt, intent);
    return { stored: true };
  };
  const owner: Required<Omit<OkfyProcessOwner, 'starting'>> = {
    started(connection) {
      connection.answerRequests([PUBLICATION_READY, PUBLICATION_RECORD]);
      connection.on('server-request', ({ method, params }: { method: string; params: unknown }, responder: {
        respond(result: unknown): void; respondError(code: number, message: string): void;
      }) => {
        let result: Fields;
        try {
          result = answer(method, params);
        } catch {
          return responder.respondError(-32000, 'refused: nothing was stored for this');
        }
        responder.respond(result);
      });
      connection.ready();
    },
    // A plan lives in the process that opened it.
    needed: () => current?.open === true,
    failed: () => { lost = true; },
  };

  const ledgerBeforePublication = () => ledgerBeforeWrite().catch(() => 'ledger-unknown');
  const plansOn = {
    call: async (tool: string, input: Fields) => {
      // To open a plan changes nothing: it is asked again where the process ended first. All that follows is of the process that has the plan.
      if (tool === PLAN_BEGIN_TOOL) return okfy.read(tool, input);
      if (!okfy.alive()) throw new Error('OKFy stopped');
      return okfy.call(tool, input);
    },
    journal: journalOf, lost: () => { lost = true; },
  };
  /** Its plan has OKFy's review lock: whatever else of this client needs the lock, or a plan, waits for it. */
  let cleaning: Promise<void> | undefined;
  const callLocked = async (tool: string, input: Fields) => { await cleaning; return okfy.call(tool, input); };
  const readLocked = async (tool: string, input: Fields) => { await cleaning; return okfy.read(tool, input); };
  const removeLeftClones = async (): Promise<void> => {
    try {
      if (!clonesLeft() || !await supported()) return;
      await (await PublicationPlan.begin(randomUUID(), { actor: REVIEW_ACTOR }, plansOn)).discard();
    } catch { /* refused, or the client is lost: the next plan or the next client does it */ }
  };

  const openPlan = async (planId: string, input: Fields): Promise<PublicationPlan> => {
    const refused = (why: string) => new OkfyWriteRefusedError(planId, `${why}; nothing was sent`);
    if (!journalOf()) throw refused('the memory store is not open');
    let takes: boolean;
    try {
      takes = await supported();
    } catch {
      throw refused('OKFy could not be asked for its tools');
    }
    if (!takes) throw refused('the connected OKFy does not publish by Git refs');
    // One plan at a time on this connection.
    await cleaning;
    // OKFy refuses the plan itself, not only its publication, over what a killed client left in the ledger.
    const stands = await ledgerBeforePublication();
    if (stands !== null) throw new OkfyWriteRefusedError(planId, ledgerStandsText(stands));
    // Last, with nothing awaited before the plan is sent: a temporary directory is cleaned while the Host runs.
    try {
      prepareScratch();
    } catch (err) {
      throw refused(err instanceof Error ? err.message : String(err));
    }
    return current = await PublicationPlan.begin(planId, input, plansOn);
  };

  return {
    openPlan,
    ledgerBeforePublication,
    owner,
    client: {
      removeLeftClones: () => cleaning ??= removeLeftClones(),
      supported,
      lost: () => lost,
      recover: async intent => JSON.parse(await callLocked(PUBLICATION_RECOVER_TOOL, { intent })) as unknown,
      status: async intent => JSON.parse(await readLocked(PUBLICATION_STATUS_TOOL, { intent })) as unknown,
      rebase: async (epoch, main) => { await callLocked(PUBLICATION_REBASE_TOOL, { epoch, main }); },
      ledger: async () => readPublicationLedger(JSON.parse(await readLocked(PUBLICATION_LEDGER_TOOL, {}))),
      reconcile: async expected => {
        let answer: string;
        try {
          answer = await callLocked(PUBLICATION_RECONCILE_TOOL, { expected });
        } catch (err) {
          // The child may still be at work on it: drained and replaced before anything is asked again.
          lost = true;
          throw err;
        }
        return readLedgerReconciliation(JSON.parse(answer), expected);
      },
    },
  };
}

/**
 * The reasons `publication.recover` gives for evidence that was read and
 * contradicts itself. It gives each only while it holds the review lock, which
 * an earlier OKFy, and any git child of it, holds until it has exited: so the
 * old writer is excluded. Exact texts of 213d8aee, which has no code for them.
 * Every other reason (a held lock, unreadable or missing objects, a text not
 * known here) proves neither, and the attempt stays outstanding. So does an
 * epoch that says "published" for a commit main lacks: OKFy itself then refuses
 * every write.
 */
const CONTRADICTIONS: ReadonlyArray<readonly [RegExp, PublicationContradiction]> = [
  [/^contradictory evidence: the reflog or a ledger names this commit or operation$/, 'commit-named-but-absent'],
  [/^contradictory evidence: the epoch names this attempt with another commit$/, 'epoch-names-other-commit'],
  [/^mixed refs: the branch has the commit, the epoch does not$/, 'commit-without-epoch'],
  [/^mixed refs: the branch has a commit whose attempt was fenced$/, 'commit-of-fenced-attempt'],
  [/^ambiguous receipt history$/, 'ambiguous-receipts'],
  [/^the branch's history no longer has the commit the attempt was based on$/, 'base-left-history'],
  [/^the epoch history does not reach this attempt$/, 'epoch-history-broken'],
  [/^the intent was recorded as published, but the refs now say (?:not-published|unresolved)$/, 'outcome-changed'],
];

/** Why an attempt is still not settled, as a notice or an operator may see it: closed values and plain lock names, never OKFy's text. */
export interface PublicationEvidence {
  /**
   * no-answer: OKFy gave none. mixed: the evidence contradicts itself. old-version: an experimental intent for one write,
   * which this OKFy does not take; it is neither asked about nor converted. uncertain: anything else.
   */
  state: 'no-answer' | 'mixed' | 'uncertain' | 'old-version';
  contradiction?: PublicationContradiction;
  /** Git lock files somebody left; nobody but their owner may take them away. */
  locks: string[];
}
const MAX_SHOWN_LOCKS = 8;

/** The lock files an answer names, relative to the Git directory; a name that is not a plain one is not shown. */
export function shownLocks(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((name) => {
    const path = typeof name === 'string' ? name.replace(/^.*\.git\//s, '') : '';
    return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}\.lock$/.test(path) && !path.includes('..') ? path : '(name not shown)';
  }))].slice(0, MAX_SHOWN_LOCKS);
}

export const publicationEvidenceText = ({ state, contradiction, locks }: PublicationEvidence): string =>
  [state === 'old-version' ? 'it was announced by an older experimental version (intent version 1) that OKFy does not take any more; ' +
    'it is not converted and not settled by itself, and needs its owner'
    : state === 'no-answer' ? 'OKFy gave no answer about it' : state === 'mixed' ? `its evidence contradicts itself${contradiction ? ` (${contradiction})` : ''}` : 'its evidence does not decide it',
    ...(locks.length > 0 ? [`Git lock files are left: ${locks.join(', ')}; only their owner may remove them`] : [])].join('; ');

/**
 * Close what the stored attempts' own evidence closes, without any request: an
 * attempt with no intent is withdrawn, one with an intent goes to `recover`,
 * which settles or fences it. Returns the attempts whose evidence contradicts
 * itself; they are still outstanding, and only the caller may close them. Not
 * while a publication of this Host runs. `evidence` is filled with what is known of each that stays open.
 */
export async function settlePublications(
  journal: PublicationJournal, client: PublicationClient, evidence: Map<string, PublicationEvidence> = new Map(),
): Promise<Map<string, PublicationContradiction>> {
  evidence.clear();
  const contradicted = new Map<string, PublicationContradiction>();
  for (const { attempt, intent } of journal.outstanding()) {
    if (journal.fault !== null) break;
    if (intent === null) {
      journal.withdraw(attempt, 'lost');
      continue;
    }
    if (intent.version === 1) {
      evidence.set(attempt, { state: 'old-version', locks: [] });
      continue;
    }
    let answer: Fields | null;
    try {
      answer = fields(await client.recover(intent));
    } catch {
      answer = null;
    }
    if (answer?.outcome === 'published' || answer?.outcome === 'not-published') {
      try {
        journal.record(attempt, answer.intent);
      } catch {
        // Not this attempt's intent, or not stored: it stays outstanding.
      }
      if (journal.outstanding().some(a => a.attempt === attempt)) evidence.set(attempt, { state: 'uncertain', locks: shownLocks(answer.locks) });
      continue;
    }
    const { error, operation_id: operationId, message } = answer ?? {};
    const said = error === 'E_MEMORY_UNCERTAIN' && operationId === intent.operation_id && typeof message === 'string';
    const known = said ? CONTRADICTIONS.find(([text]) => text.test(message)) : undefined;
    // The read-only look says what stands in the way where the recovery itself did not.
    const locks = Array.isArray(answer?.locks) ? answer.locks : fields(await client.status(intent).catch(() => null))?.locks;
    // Contradictory, also where only the owner of the branch can end it: a published epoch whose commit main lacks.
    const mixed = known !== undefined || (said && /^(?:mixed refs|contradictory evidence): /.test(message));
    evidence.set(attempt, { state: mixed ? 'mixed' : answer ? 'uncertain' : 'no-answer', ...(known ? { contradiction: known[1] } : {}), locks: shownLocks(locks) });
    if (known) contradicted.set(attempt, known[1]);
  }
  return contradicted;
}

/**
 * After OKFy completed the ledger: ask it again about the last attempt whose files it had found `diverged`. A ledger
 * that was cut short is one reason for that, a page somebody edited is another; only OKFy's own answer replaces the
 * stored one. It is only looked at: `recover` moves no file for an attempt recorded as diverged. An earlier attempt
 * needs no look, because no publication starts before the ledger is whole.
 */
export async function reviewDivergedPublication(journal: PublicationJournal, client: PublicationClient): Promise<void> {
  const last = journal.held().filter(a => a.intent?.phase === 'diverged').at(-1);
  if (!last || journal.fault !== null) return;
  const answer = fields(await client.recover(last.intent!));
  if (answer?.outcome === 'published') journal.record(last.attempt, answer.intent);
}
