/**
 * The Host's durable side of an OKFy publication (EQN70 A4): the `Host` of
 * OKFy's `publication.py` (213d8aee), kept in the resident's Chronicle store.
 *
 * Made only under the extension's `gitPublication` option (off by default). It
 * starts no process and reads no bundle; how an intent travels between OKFy and
 * this object is publication-link.ts.
 *
 * What is Chronicle's: the records themselves (`appendJson`), their order and
 * checksums, `sync()`, the one-process lock, and finding them again by type
 * after a reopen. Plain records and not a state, for two reasons: a state is
 * per branch, so a branch cut at an earlier sequence would forget an effect on
 * a Git repository that did not go back with it (`getRecordIdsByType` reads all
 * branches); and a state writes its whole value again, at each change
 * (snapshot) or at each delta snapshot (append_log).
 *
 * What is custom, because Chronicle does not know what a record means: the
 * strict reader and `step`, the one rule for which record may follow which.
 * Writing and reopening use the same rule, so nothing can be stored that a
 * reopen would not accept.
 *
 * Order of use, for one attempt
 *
 *  1. `open(attempt, planId)` while OKFy waits with the finished commit and the
 *     writer lock (`okfy/publication-ready`), before the Host answers with the
 *     attempt. One whole plan is one operation: its plan ID is the operation ID.
 *     Without a stored attempt of a plan nothing of it was or can be published.
 *  2. `record(attempt, intent)` is `Host.record`. It returns only when the
 *     intent is on disk; if it throws, OKFy must be told so, and moves no ref.
 *     The later call with the outcome goes the same way.
 *  3. If OKFy ended without announcing an intent, `withdraw(attempt)`. That is a
 *     fence and not a guess from a missing answer: OKFy moves a ref only after
 *     `record` returned, no `record` of this attempt has, and from here on none
 *     will.
 *
 * An attempt is held until its own evidence settles it: `published` and
 * `settled`, `not-published` and `fenced`, or withdrawn. `unclear` is the one
 * other end: OKFy, with every earlier writer excluded, found evidence that
 * contradicts itself, so no later look can settle it. It says neither
 * "published" nor "not published", keeps the intent as it was, and its
 * operation is never opened again. No time limit, later
 * attempt or restart ends a hold, and every attempt, unpublished ones included,
 * stays readable. A stored record that is not understood, or a write whose fate
 * is not known, stops all writes here (`fault`); a storage fault ends with a
 * reopen, which reads what is stored.
 *
 * No content is kept: an intent holds IDs, lengths and digests, never a page, a
 * path other than the branch ref, or a list of files. So `status` and `recover`
 * need the original request from the caller; it cannot be had from here.
 */
import { isDeepStrictEqual } from 'node:util';
import type { StoredStates } from './host-api.js';
import type { JsStore } from '@animalabs/chronicle';
import { BRANCH_REF_RE, digest, GIT_ID_RE, SHA256_RE } from './digests.js';
import { OPERATION_ID_RE } from './okfy.js';

/** The length and digest of a file just before the publication. */
export interface PublicationPrefix { length: number; sha256: string }

export type PublicationOutcome =
  | { phase: 'intent'; outcome: 'unknown' }
  | { phase: 'pending' | 'diverged' | 'settled'; outcome: 'published' }
  | { phase: 'fenced'; outcome: 'not-published' };

/** OKFy's intent, field for field. */
export type PublicationIntent = {
  /** 2: one intent for a whole plan. 1 (one for each write) is only read back: OKFy does not take it any more. */
  version: 1 | 2;
  attempt: string;
  /** The plan ID (version 1: the write's operation ID). */
  operation_id: string;
  /** `planRequestSha256` (version 1: the digest of the one request). */
  request: string;
  ref: string;
  old: string;
  new: string;
  epoch: { old: string; new: string };
  /** meta/memory.jsonl */
  memory: PublicationPrefix;
  /** log.md */
  log: PublicationPrefix;
  /** Digest of all of the above with the bases and versions of the commit. */
  plan: string;
} & PublicationOutcome;

export interface PublicationAttempt {
  readonly attempt: string;
  readonly operationId: string;
  /** With the latest outcome. Null: OKFy has announced none. */
  readonly intent: Readonly<PublicationIntent> | null;
  /** Closed before any intent. */
  readonly withdrawn: boolean;
  /** Why it was withdrawn; absent: OKFy refused the write. */
  readonly because?: PublicationWithdrawal;
  /** Closed for good on evidence that contradicts itself; `intent` stays as it was last recorded. */
  readonly unclear?: PublicationContradiction;
}

/**
 * `lost`: the call ended without an answer. `epoch-stale`: OKFy refuses every
 * write until its epoch and the branch agree. `uncertain`: any other answer
 * that is not a definite refusal, which nobody but the operator can settle.
 * `ledger-held`: the Host did not send the write, because the memory ledger stood against any.
 * `ledger-met`: the write was sent, and OKFy answered, by its code and before it planned anything, that the ledger has
 * an unreadable row. The plan's stop stays until the evidence of the bundle was read (strategy.ts).
 */
export const PUBLICATION_WITHDRAWALS = ['lost', 'epoch-stale', 'uncertain', 'ledger-held', 'ledger-met'] as const;
export type PublicationWithdrawal = typeof PUBLICATION_WITHDRAWALS[number];

/** What contradicted what, as a closed set: never OKFy's text. */
export const PUBLICATION_CONTRADICTIONS = [
  'commit-named-but-absent', 'epoch-names-other-commit', 'commit-without-epoch', 'commit-of-fenced-attempt',
  'ambiguous-receipts', 'base-left-history', 'epoch-history-broken', 'outcome-changed',
] as const;
export type PublicationContradiction = typeof PUBLICATION_CONTRADICTIONS[number];

/**
 * OKFy's request digest of a whole plan: the first base of each page a step of it changed, and the request of each such
 * step in order, as the JSON Python writes (ASCII-escaped, keys sorted by code point, no spaces).
 */
export function planRequestSha256(bases: ReadonlyMap<string, string>, requests: readonly string[]): string {
  const ascii = (text: string) => JSON.stringify(text)
    .replace(/[\u007f-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const pages = [...bases].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return digest(`{"bases":{${pages.map(([id, base]) => `${ascii(id)}:${ascii(base)}`).join(',')}},` +
    `"plan":[${requests.map(ascii).join(',')}]}`);
}

/** One Chronicle record. `plan` binds a result to the whole intent it belongs to. */
type PublicationRecord =
  | { kind: 'open'; attempt: string; operationId: string }
  | { kind: 'intent'; intent: PublicationIntent }
  | ({ kind: 'result'; attempt: string; plan: string } & PublicationOutcome)
  | { kind: 'withdrawn'; attempt: string; because?: PublicationWithdrawal }
  | { kind: 'unclear'; attempt: string; plan: string; reason: PublicationContradiction };

type PublicationStore = Pick<JsStore, 'appendJson' | 'getRecordIdsByType' | 'sync'> & {
  getRecords(ids: string[]): ReturnType<StoredStates['records']>;
};

export class PublicationJournalError extends Error {
  constructor(message: string) {
    super(`Memory publication journal: ${message}`);
    this.name = 'PublicationJournalError';
  }
}

function refuse(message: string): never { throw new PublicationJournalError(message); }

const PHASES: Record<string, readonly string[]> = {
  unknown: ['intent'], published: ['pending', 'diverged', 'settled'], 'not-published': ['fenced'],
};

function shape(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const ok = value !== null && typeof value === 'object' && !Array.isArray(value) &&
    isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());
  return ok ? value as Record<string, unknown> : refuse('missing or unknown fields');
}

function text(value: unknown, re: RegExp, what: string): string {
  return typeof value === 'string' && re.test(value) ? value : refuse(`malformed ${what}`);
}

function outcomeOf(v: Record<string, unknown>): PublicationOutcome {
  if (typeof v.outcome !== 'string' || !Object.hasOwn(PHASES, v.outcome) || !PHASES[v.outcome]!.includes(v.phase as string)) {
    refuse('malformed phase or outcome');
  }
  return { phase: v.phase, outcome: v.outcome } as PublicationOutcome;
}

/** The intent as a new object of exactly the known fields, or a throw. */
function readIntent(value: unknown): PublicationIntent {
  const v = shape(value, ['version', 'attempt', 'operation_id', 'request', 'ref', 'old', 'new', 'epoch',
    'memory', 'log', 'plan', 'phase', 'outcome']);
  if (v.version !== 1 && v.version !== 2) refuse('unsupported intent version');
  const epoch = shape(v.epoch, ['old', 'new']);
  const prefix = (raw: unknown): PublicationPrefix => {
    const p = shape(raw, ['length', 'sha256']);
    if (!Number.isSafeInteger(p.length) || (p.length as number) < 0) refuse('malformed length');
    return { length: p.length as number, sha256: text(p.sha256, SHA256_RE, 'digest') };
  };
  const intent: PublicationIntent = {
    version: v.version as 1 | 2,
    attempt: text(v.attempt, OPERATION_ID_RE, 'attempt ID'),
    operation_id: text(v.operation_id, OPERATION_ID_RE, 'operation ID'),
    request: text(v.request, SHA256_RE, 'request digest'),
    ref: text(v.ref, BRANCH_REF_RE, 'ref'),
    old: text(v.old, GIT_ID_RE, 'object ID'),
    new: text(v.new, GIT_ID_RE, 'object ID'),
    epoch: { old: text(epoch.old, GIT_ID_RE, 'object ID'), new: text(epoch.new, GIT_ID_RE, 'object ID') },
    memory: prefix(v.memory),
    log: prefix(v.log),
    plan: text(v.plan, SHA256_RE, 'plan digest'),
    ...outcomeOf(v),
  };
  const { old, new: next, epoch: e } = intent;
  if (old === next || e.old === e.new || [next, e.old, e.new].some(oid => oid.length !== old.length)) {
    refuse('object IDs do not describe a change of one repository');
  }
  return intent;
}

function readRecord(value: unknown): PublicationRecord {
  const kind = (value as { kind?: unknown } | null)?.kind;
  if (kind === 'intent') return { kind, intent: readIntent(shape(value, ['kind', 'intent']).intent) };
  const fields = kind === 'open' ? ['operationId'] : kind === 'result' ? ['plan', 'phase', 'outcome']
    : kind === 'withdrawn' ? (Object.hasOwn(value as object, 'because') ? ['because'] : []) : kind === 'unclear' ? ['plan', 'reason'] : refuse('unknown record');
  const v = shape(value, ['kind', 'attempt', ...fields]);
  const attempt = text(v.attempt, OPERATION_ID_RE, 'attempt ID');
  if (kind === 'open') return { kind, attempt, operationId: text(v.operationId, OPERATION_ID_RE, 'operation ID') };
  if (kind === 'result') return { kind, attempt, plan: text(v.plan, SHA256_RE, 'plan digest'), ...outcomeOf(v) };
  if (kind === 'unclear') {
    if (!(PUBLICATION_CONTRADICTIONS as readonly unknown[]).includes(v.reason)) refuse('unknown reason');
    return { kind, attempt, plan: text(v.plan, SHA256_RE, 'plan digest'), reason: v.reason as PublicationContradiction };
  }
  if (v.because === undefined) return { kind: 'withdrawn', attempt };
  if (!(PUBLICATION_WITHDRAWALS as readonly unknown[]).includes(v.because)) refuse('unknown reason');
  return { kind: 'withdrawn', attempt, because: v.because as PublicationWithdrawal };
}

/** Nobody knows yet whether this attempt moved the refs, or still can. */
const unresolved = (a: PublicationAttempt) => !a.withdrawn && !a.unclear && (a.intent === null || a.intent.outcome === 'unknown');
/** Not closed yet: unresolved, or published with files that are still due. OKFy's own "outstanding". */
const outstanding = (a: PublicationAttempt) => unresolved(a) || (!a.unclear && a.intent?.phase === 'pending');

/** The attempt after `record`, or a throw. The only rule for what may follow what. */
function step(attempts: ReadonlyMap<string, PublicationAttempt>, record: PublicationRecord): PublicationAttempt {
  const attempt = record.kind === 'intent' ? record.intent.attempt : record.attempt;
  const was = attempts.get(attempt);
  if (record.kind === 'open') {
    if (was) refuse('the attempt ID was used before');
    for (const other of attempts.values()) {
      const same = other.operationId === record.operationId;
      if (same && other.intent?.outcome === 'published') refuse('the operation is already published');
      if (same && other.unclear) refuse('the operation is closed as unclear');
      // OKFy allows a new attempt of the SAME operation beside one whose intent is held: at most one publishes.
      if (unresolved(other) && !(same && other.intent)) refuse('an earlier attempt is not settled');
    }
    return { attempt, operationId: record.operationId, intent: null, withdrawn: false };
  }
  if (!was) return refuse('the attempt was not opened');
  if (was.withdrawn) return refuse('the attempt was withdrawn');
  if (was.unclear) return refuse('the attempt is closed as unclear');
  if (record.kind === 'withdrawn') return was.intent ? refuse('the attempt has an intent')
    : { ...was, withdrawn: true, ...(record.because ? { because: record.because } : {}) };
  if (record.kind === 'intent') {
    if (was.intent) refuse('the attempt already has an intent');
    if (record.intent.outcome !== 'unknown') refuse('an outcome without its intent');
    if (record.intent.operation_id !== was.operationId) refuse('the intent is for another operation');
    for (const other of attempts.values()) {
      if (other.operationId === was.operationId && other.intent && other.intent.request !== record.intent.request) {
        refuse('the operation was announced with another request');
      }
    }
    return { ...was, intent: record.intent };
  }
  if (!was.intent || record.plan !== was.intent.plan) return refuse('the result is for another intent');
  if (record.kind === 'unclear') return outstanding(was) ? { ...was, unclear: record.reason } : refuse('the attempt is settled');
  // What is known is never replaced by "unknown" or by its opposite; a published attempt's settlement may change.
  if (record.outcome === 'unknown' || (was.intent.outcome !== 'unknown' && was.intent.outcome !== record.outcome)) {
    refuse('the result contradicts the stored one');
  }
  return { ...was, intent: { ...was.intent, phase: record.phase, outcome: record.outcome } as PublicationIntent };
}

/** The Chronicle record type of one resident's publications. */
export function publicationRecordType(namespace: string): string {
  return `${namespace}/bundle-memory:publication`;
}

/** One per open store and resident; it must be the only writer of its record type. */
export class PublicationJournal {
  private readonly type: string;
  private readonly attempts = new Map<string, PublicationAttempt>();
  /** Where in the store each attempt was opened. */
  private readonly opened = new Map<string, number>();
  private faultReason: string | null = null;

  constructor(private readonly store: PublicationStore, namespace: string) {
    this.type = publicationRecordType(namespace);
    const ids = store.getRecordIdsByType(this.type);
    // A record that cannot be read does not hide the others: they stay readable, and nothing is written.
    for (const record of store.getRecords(ids)) {
      try {
        if (!record) refuse('a record is missing');
        const read = readRecord(JSON.parse(record.payload.toString('utf8')));
        this.apply(read);
        if (read.kind === 'open') this.opened.set(read.attempt, record.sequence);
      } catch (err) {
        this.faultReason ??= err instanceof PublicationJournalError ? err.message : 'a stored record is unreadable';
      }
    }
  }

  /** The attempts in records already read, for a look that writes nothing: every write throws. */
  static stored(records: ReturnType<PublicationStore['getRecords']>, namespace: string): PublicationJournal {
    const refused = (): never => refuse('this look writes nothing');
    return new PublicationJournal({ getRecordIdsByType: () => [], getRecords: () => records, appendJson: refused, sync: refused }, namespace);
  }

  /** Why nothing may be written, or null. */
  get fault(): string | null { return this.faultReason; }

  get(attempt: string): PublicationAttempt | undefined { return this.attempts.get(attempt); }

  /** Whether OKFy ever announced a publication of this session, whatever became of it. */
  announced(): boolean { return [...this.attempts.values()].some(a => a.intent !== null); }

  /** The commit of the latest publication that is proven, over all branches. */
  published(): string | undefined { return [...this.attempts.values()].filter(a => a.intent?.outcome === 'published').at(-1)?.intent?.new; }

  /** Where in the store the last attempt of an operation was opened that OKFy announced, on whichever branch; null where there is none. */
  announcedAt(operationId: string): number | null { return this.of(operationId).filter(a => a.intent !== null).map(a => this.opened.get(a.attempt) ?? 0).at(-1) ?? null; }

  /** The latest attempt opened. */
  last(): PublicationAttempt | undefined { return [...this.attempts.values()].at(-1); }

  /** The store sequence at which an attempt was opened: its plan covers no row after it. */
  openedAt(attempt: string): number | undefined { return this.opened.get(attempt); }

  /** Every attempt that is not settled, oldest first. */
  held(): PublicationAttempt[] {
    return [...this.attempts.values()].filter(a => outstanding(a) || (!a.unclear && a.intent?.phase === 'diverged'));
  }

  /** The held attempts that `publication.recover` may still close, oldest first. A diverged one is not: its files are somebody else's. */
  outstanding(): PublicationAttempt[] {
    return [...this.attempts.values()].filter(outstanding);
  }

  /** Every attempt of one operation, oldest first. */
  of(operationId: string): PublicationAttempt[] {
    return [...this.attempts.values()].filter(a => a.operationId === operationId);
  }

  /** Store a fresh attempt ID for an operation, before OKFy is asked. */
  open(attempt: string, operationId: string): void {
    this.write({ kind: 'open', attempt, operationId });
  }

  /** OKFy's `Host.record`: on disk when it returns, not acknowledged when it throws. */
  record(attempt: string, value: unknown): void {
    const intent = readIntent(value);
    if (intent.attempt !== attempt) refuse('the intent is for another attempt');
    const stored = this.attempts.get(attempt)?.intent;
    if (!stored) {
      if (intent.version !== 2) refuse('unsupported intent version');
      return this.write({ kind: 'intent', intent });
    }
    const { phase, outcome } = intent;
    if (!isDeepStrictEqual({ ...stored, phase, outcome }, intent)) refuse('the attempt already has another intent');
    // The same again (a repeated or still held status) is stored already: nothing is added.
    if (isDeepStrictEqual(stored, intent)) return this.writable();
    this.write({ kind: 'result', attempt, plan: intent.plan, phase, outcome } as PublicationRecord);
  }

  /** Close an attempt that has announced no intent; OKFy can no longer record one, so it can move no ref. */
  withdraw(attempt: string, because?: PublicationWithdrawal): void {
    this.write({ kind: 'withdrawn', attempt, ...(because ? { because } : {}) });
  }

  /** Close an outstanding attempt whose evidence contradicts itself. The caller has every earlier writer of it excluded. */
  unclear(attempt: string, reason: PublicationContradiction): void {
    const plan = this.attempts.get(attempt)?.intent?.plan ?? refuse('the attempt has no intent');
    this.write({ kind: 'unclear', attempt, plan, reason });
  }

  private writable(): void {
    if (this.faultReason !== null) refuse(`writes are stopped (${this.faultReason})`);
  }

  private apply(record: PublicationRecord): void {
    const next = step(this.attempts, record);
    this.attempts.set(next.attempt, next);
  }

  private write(value: PublicationRecord): void {
    this.writable();
    const record = readRecord(value);
    const next = step(this.attempts, record);
    try {
      const { sequence } = this.store.appendJson(this.type, record);
      if (record.kind === 'open') this.opened.set(record.attempt, sequence);
      this.store.sync();
    } catch {
      // Perhaps stored, perhaps not. Only a reopen can tell, so nothing more is written on top of it.
      this.faultReason = 'a write failed and may or may not be stored; reopen the store';
      this.writable();
    }
    this.attempts.set(next.attempt, next);
  }
}
