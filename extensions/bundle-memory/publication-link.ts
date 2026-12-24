/**
 * The connection between the Review writer and OKFy's Git publication
 * (`publication.py`, b6ed8e2f): the same OKFy child, the same stdio, and the
 * attempts in Chronicle (publication-journal.ts). Used only under the
 * extension's `gitPublication` option.
 *
 * What OKFy's MCP adapter must do, and only when it is started with
 * `OKFY_PUBLICATION_SCRATCH` (a private directory):
 *
 *  1. `okfy_write` and `okfy_reorganize` list a string property `attempt`.
 *     Given one, the write runs with an `okfy.publication.Host` of that attempt
 *     and that scratch directory.
 *     No proposal is filed in place of a refused write of an attempt.
 *  2. `Host.record(intent)` sends one request on the same stdio while the call
 *     is open: method `host/command`, params `{ command, intent }` with
 *     PUBLICATION_RECORD_COMMAND and the intent unchanged. It returns only on
 *     the result `{ stored: true }`; an error, any other result, the end of the
 *     input or a deadline raises. Input is read while the tool runs.
 *  3. `okfy_publication_recover` `{ intent }` answers
 *     `publication.recover(bundle, intent)` as it is.
 *  4. `okfy_publication_ledger` `{}` answers `publication.ledger_state(bundle)`
 *     as it is (a35033eb).
 *  5. `okfy_publication_reconcile` `{ expected }` answers
 *     `publication.reconcile(bundle, expected)` as it is (1cb44a8a). `expected` is one
 *     complete, unmodified answer of (4). It gives a ledger that is only a shorter
 *     first part of HEAD's the rest of it, or moves a fragment at its end into
 *     log.md, and names what was not recorded. Asked only once no attempt is
 *     outstanding (`recover` first). It restores no proposal.
 *  6. A write or reorganize with an `attempt` that finds, before any intent, that
 *     the uncommitted rows of the ledger cannot be read answers `{ error:
 *     'E_PUBLICATION_LEDGER_UNREADABLE', effect: 'uncertain', operation_id,
 *     message, way_out }`. An OKFy without this code (1cb44a8a) is still used; such
 *     a write is then the operator's to settle.
 *
 * `host/command` is agent-framework's existing server-to-host request; its
 * authority (`allowHostCommands`) is given to this private connection alone,
 * which AF does not know, and only this one command is answered on it.
 *
 * The Host asks for no `okfy_propose`, and `attempt` may be nullable.
 *
 * Not in OKFy yet, and needed for writes to go on after the owner rewrote main
 * below the last published commit: `publish` refuses every write while the
 * epoch names a commit that main lacks, and the Host moves no ref. The least
 * that would do is one call, `okfy_publication_rebase` `{ epoch, main }`: under
 * the review lock, only while the epoch ref is `epoch`, says "published" and
 * names a commit outside the first-parent history of the branch, and the branch
 * is `main`, replace it in one transaction (update the epoch, verify the branch)
 * by `{ attempt: <fresh>, epoch: <the old one>, outcome: "not-published",
 * commit: null }`; anything else is refused. Until then the Host keeps Review
 * writes stopped and looks again (`epochFault`).
 *
 * No request is kept or sent again: recovery needs the stored intent only.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { McplServerConnection } from '@animalabs/agent-framework';
import { MEMORY_LEDGER, type BundleStore } from './bundle-store.js';
import type { PublicationContradiction, PublicationIntent, PublicationJournal } from './publication-journal.js';

export const PUBLICATION_RECORD_COMMAND = 'okfy/publication-record';
export const PUBLICATION_RECOVER_TOOL = 'okfy_publication_recover';
export const PUBLICATION_LEDGER_TOOL = 'okfy_publication_ledger';
export const PUBLICATION_RECONCILE_TOOL = 'okfy_publication_reconcile';
export const PUBLICATION_SCRATCH_ENV = 'OKFY_PUBLICATION_SCRATCH';

/** The open store's journal, or null while no store is open. */
export type PublicationJournalSource = () => PublicationJournal | null;

/**
 * Asked ahead of every write: the code of what in the ledger stands against it, after OKFy settled what it can, or null.
 * Another OKFy client may have been killed in the middle of a row since the last look, also during this Review.
 */
export type LedgerBeforeWrite = () => Promise<string | null>;

/**
 * A mutating tool's call. `mayStillSend`: asked once, after everything that is waited for ahead of the write, and with
 * nothing awaited between its answer and the send. False: nothing is sent and no attempt is opened.
 */
export type PublishingCall = (tool: string, input: Record<string, unknown>, mayStillSend?: () => boolean) => Promise<string>;

/** OKFy answered a write without an error, and the Host's own check of that answer failed: no interruption. */
export class AnswerCheckError extends Error {}

/** What a Review client that publishes by Git refs offers the reconciliation. */
export interface PublicationClient {
  /** Whether the connected OKFy adapter does the things above. Rejects when it could not be asked. */
  supported(): Promise<boolean>;
  /** The connection ended, or a write got no answer: the child is to be drained and replaced. */
  lost(): boolean;
  /** `publication.recover` for a stored intent: OKFy's answer. It never applies the operation. */
  recover(intent: PublicationIntent): Promise<unknown>;
  /** `publication.ledger_state`: read-only. Rejects when there is no answer of the known form. */
  ledger(): Promise<PublicationLedger>;
  /**
   * `publication.reconcile` for this very answer. `refused`: this request changed nothing. Rejects when it is not known
   * what it did; look again (`ledger`) before anything is asked again, also the same.
   */
  reconcile(expected: PublicationLedger): Promise<LedgerReconciliation | 'refused'>;
}

/** What OKFy did to the ledger, and what it names as not recorded: a path and a status, never any text. */
export interface LedgerReconciliation {
  effect: 'completed' | 'salvaged' | 'unchanged';
  /** The ledger as OKFy left it. */
  ledger: PublicationLedger;
  /** Proposal files that HEAD has and the working tree lacks. Not why: a file somebody deleted looks the same. */
  missingProposals: ReadonlyArray<{ path: string; decision: MissingProposalDecision }>;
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

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : null;

const hasExactly = (value: Fields | null, keys: readonly string[]): value is Fields =>
  value !== null && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const EMPTY_SHA256 = createHash('sha256').digest('hex');

/** `{ length, sha256, ...extra }` with nothing else in it, or null. */
function extent(value: unknown, ...extra: string[]): (LedgerExtent & Fields) | null {
  const v = fields(value);
  return hasExactly(v, ['length', 'sha256', ...extra]) && isCount(v.length) && typeof v.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(v.sha256) && (v.length === 0) === (v.sha256 === EMPTY_SHA256) ? v as LedgerExtent & Fields : null;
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
    if (typeof v.head !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v.head) || !file || !committed) return false;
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
    if (!hasExactly(v, ['version', 'effect', 'replayed', 'reason', 'completed', 'fragment', 'ledger', 'interrupted']) || v.version !== 1 ||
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
  return { effect, ledger: v!.ledger as PublicationLedger, missingProposals: missing as LedgerReconciliation['missingProposals'] };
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
/** What `publish` of b6ed8e2f says, before any intent, when the epoch stops every write. */
const EPOCH_REFUSALS = [
  "mixed refs: the epoch names a commit the branch's first-parent history lacks", `${EPOCH} does not hold a readable epoch`,
];

/**
 * Whether OKFy would refuse every write over its epoch: the condition `publish`
 * checks first, read here (never changed) because OKFy has no call that says it
 * without a write, and a write costs a whole Review. `epoch-stale`: the last
 * published commit is not in main's first-parent history any more.
 */
export function epochFault(git: Pick<BundleStore, 'gitAnswer'>): 'epoch-stale' | 'publication-unsettled' | null {
  try {
    const read = (...args: string[]) => {
      const { status, stdout, stderr } = git.gitAnswer(args);
      if (status !== 0 || stderr !== '') throw new Error('unreadable');
      return stdout.toString('utf8').trim();
    };
    const oid = read('for-each-ref', '--format=%(objectname)', EPOCH);
    if (oid === '') return null;
    const last = fields(JSON.parse(read('cat-file', 'blob', oid)));
    if (!last || !['attempt', 'epoch', 'outcome', 'commit'].every(key => Object.hasOwn(last, key))) return 'publication-unsettled';
    if (last.outcome !== 'published') return null;
    return read('rev-list', '--first-parent', 'HEAD').split('\n').includes(String(last.commit)) ? null : 'epoch-stale';
  } catch {
    return 'publication-unsettled';
  }
}

/**
 * OKFy's code, to a write with an `attempt` only, for: before anything was planned or announced, the uncommitted end of
 * the ledger could not be read. Later than 1cb44a8a, which says E_MEMORY_UNCERTAIN for it, as for everything else: that
 * stays the operator's, and no text is read to tell it apart.
 */
const LEDGER_UNREADABLE = 'E_PUBLICATION_LEDGER_UNREADABLE';

/** Whether the answer is that code, for this very operation, in its whole form. Its texts are never compared. */
function metUnreadableRow(said: Fields | null, operationId: string): boolean {
  return hasExactly(said, ['error', 'effect', 'operation_id', 'message', 'way_out']) && said.error === LEDGER_UNREADABLE &&
    said.effect === 'uncertain' && said.operation_id === operationId &&
    typeof said.message === 'string' && typeof said.way_out === 'string';
}

/** True when a `tools/list` inventory shows the publication contract. */
export function okfyTakesPublication(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false;
  const named = (name: string) => fields(tools.find(t => fields(t)?.name === name));
  const takesAttempt = (name: string) => {
    const properties = fields(fields(named(name)?.inputSchema)?.properties);
    return properties !== null && Object.hasOwn(properties, 'attempt');
  };
  return takesAttempt('okfy_write') && takesAttempt('okfy_reorganize') &&
    [PUBLICATION_RECOVER_TOOL, PUBLICATION_LEDGER_TOOL, PUBLICATION_RECONCILE_TOOL].every(name => named(name) !== null);
}

/**
 * Bind one Review client. `write` takes the place of `callTool` for the
 * mutating tools and keeps its meaning: OKFy's answer as text, or a throw when
 * the effect is not known. Where the journal proves that nothing was
 * published, the answer is a refusal, also when the child or its answer was lost.
 */
export function linkPublications(
  connection: Pick<McplServerConnection, 'on' | 'ready'>,
  callTool: (tool: string, input: Fields) => Promise<string>,
  listTools: () => Promise<unknown>,
  journalOf: PublicationJournalSource,
  ledgerBeforeWrite: LedgerBeforeWrite = async () => null,
): { write: PublishingCall; client: PublicationClient } {
  const supported = async () => okfyTakesPublication(await listTools());
  /** The attempts this client was given; an intent for any other is not stored. */
  const mine = new Set<string>();
  let lost = false;
  connection.on('close', () => { lost = true; });
  connection.on('host-command', (params: unknown, responder?: {
    respond(result: unknown): void; respondError(code: number, message: string): void;
  }) => {
    if (!responder) return;
    try {
      const { command, intent, ...rest } = fields(params) ?? {};
      const attempt = fields(intent)?.attempt;
      const journal = journalOf();
      if (command !== PUBLICATION_RECORD_COMMAND || Object.keys(rest).length > 0 ||
          typeof attempt !== 'string' || !mine.has(attempt) || !journal) throw new Error('not a publication of this client');
      journal.record(attempt, intent);
    } catch {
      return responder.respondError(-32000, 'the intent was not stored');
    }
    responder.respond({ stored: true });
  });
  connection.ready();

  /** A definite refusal with no OKFy code (okfy.ts reads one without `effect` as uncoded). */
  const nothingPublished = (message: string) => JSON.stringify({ error: 'not-published', message });

  const write: PublishingCall = async (tool, input, mayStillSend = () => true) => {
    const operationId = String(input.operation_id);
    const journal = journalOf();
    if (!journal) return nothingPublished('the memory store is not open; nothing was sent');
    let takes: boolean;
    try {
      takes = await supported();
    } catch {
      return nothingPublished('OKFy could not be asked for its tools; nothing was sent');
    }
    if (!takes) return nothingPublished('the connected OKFy does not publish by Git refs; nothing was sent');
    const stands = await ledgerBeforeWrite().catch(() => 'ledger-unknown');
    // The look may have waited for seconds. From here to the send nothing is awaited.
    if (stands === null && !mayStillSend()) return nothingPublished('the Review was withdrawn ahead of this write; nothing was sent');
    const attempt = randomUUID();
    try {
      journal.open(attempt, operationId);
    } catch (err) {
      // Nothing was sent. What stands in the way is in the journal, and stops the next Review (strategy.ts).
      return nothingPublished(`${err instanceof Error ? err.message : err}; nothing was sent`);
    }
    if (stands !== null) {
      // On record, so that a plan stopped here in the middle is settled like an interrupted one, not by the operator.
      journal.withdraw(attempt, 'ledger-held');
      return nothingPublished(`the memory ledger stands against a write (${stands}); nothing was sent`);
    }
    mine.add(attempt);
    let answer: string | undefined;
    let failure: unknown;
    try {
      answer = await callTool(tool, { ...input, attempt });
    } catch (err) {
      // Not a cancellation: the child may still be at work, and may still ask for a record.
      failure = err;
      lost = true;
    }
    const intent = journal.get(attempt)?.intent ?? null;
    if (intent === null) {
      // From here on no intent of this attempt is stored, so OKFy, still running or not, moves no ref for it.
      if (answer === undefined) {
        journal.withdraw(attempt, 'lost');
        return nothingPublished('OKFy ended or gave no answer before it announced a publication');
      }
      let said: Fields | null = null;
      try { said = fields(JSON.parse(answer)); } catch { /* no answer at all: uncertain */ }
      const { error, effect, persisted, message } = said ?? {};
      const refused = typeof error === 'string' && error !== '' && error !== 'E_MEMORY_UNCERTAIN' && error !== LEDGER_UNREADABLE &&
        persisted !== true && (effect === undefined || effect === 'refused');
      if (refused || (said && !error && effect === 'no-op')) {
        journal.withdraw(attempt);
        return refused ? answer : nothingPublished('the page is already as requested');
      }
      // About the bundle, not about this attempt: it still stops the plan.
      journal.withdraw(attempt, error === 'E_MEMORY_UNCERTAIN' && EPOCH_REFUSALS.includes(String(message)) ? 'epoch-stale'
        : metUnreadableRow(said, operationId) ? 'ledger-met' : 'uncertain');
      // Also in a form that is not the known one, that code is no refusal.
      if (error === LEDGER_UNREADABLE) throw new Error('OKFy could not read the uncommitted end of the memory ledger');
      if (error) return answer;
      throw new Error('OKFy reported a write that it did not announce');
    }
    if (intent.outcome === 'not-published') return nothingPublished('the publication was fenced');
    if (intent.outcome !== 'published') throw failure ?? new Error('the publication is not settled');
    if (intent.phase !== 'settled') throw new Error(`published, but its files are ${intent.phase}`);
    if (answer === undefined) throw failure;
    if (fields(JSON.parse(answer))?.commit !== intent.new) throw new AnswerCheckError('the answer names another commit than the publication');
    return answer;
  };

  return {
    write,
    client: {
      supported,
      lost: () => lost,
      recover: async intent => JSON.parse(await callTool(PUBLICATION_RECOVER_TOOL, { intent })) as unknown,
      ledger: async () => readPublicationLedger(JSON.parse(await callTool(PUBLICATION_LEDGER_TOOL, {}))),
      reconcile: async expected => {
        let answer: string;
        try {
          answer = await callTool(PUBLICATION_RECONCILE_TOOL, { expected });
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
 * old writer is excluded. Exact texts of b6ed8e2f, which has no code for them.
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

/**
 * Close what the stored attempts' own evidence closes, without any request: an
 * attempt with no intent is withdrawn, one with an intent goes to `recover`,
 * which settles or fences it. Returns the attempts whose evidence contradicts
 * itself; they are still outstanding, and only the caller may close them. Not
 * while a write of this Host runs.
 */
export async function settlePublications(
  journal: PublicationJournal, client: PublicationClient,
): Promise<Map<string, PublicationContradiction>> {
  const contradicted = new Map<string, PublicationContradiction>();
  for (const { attempt, intent } of journal.outstanding()) {
    if (journal.fault !== null) break;
    if (intent === null) {
      journal.withdraw(attempt, 'lost');
      continue;
    }
    let answer: Fields | null;
    try {
      answer = fields(await client.recover(intent));
    } catch {
      continue;
    }
    if (answer?.outcome === 'published' || answer?.outcome === 'not-published') {
      try {
        journal.record(attempt, answer.intent);
      } catch {
        // Not this attempt's intent, or not stored: it stays outstanding.
      }
      continue;
    }
    const { error, operation_id: operationId, message } = answer ?? {};
    if (error !== 'E_MEMORY_UNCERTAIN' || operationId !== intent.operation_id || typeof message !== 'string') continue;
    const known = CONTRADICTIONS.find(([text]) => text.test(message));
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
