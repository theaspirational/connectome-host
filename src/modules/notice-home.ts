/** Private, bounded delivery state for NoticesModule. No checkpoint dependence,
 * no event bus, no timers polling health, no replay/retry worker. */
import { modeAllows } from '../file-owner.js';
import { constants } from 'node:fs';
import { mkdir, lstat, open, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { homeBindingKey, validateNoticeHome, type NoticeHomeConfig } from '../notice-home-config.js';
import { SHUTDOWN_BUDGET_EXHAUSTED, ZulipHomeDelivery,
  type HomeBackend, type HomeOutcome } from './notice-home-zulip.js';
import { MODEL_NAME, longWait, readWaits, safeStatedReason, statedReason, waitId,
  type StatedReason, type WaitListing } from './notice-home-waits.js';
import { checkClassified, checkClear, type NoticeHomeAlert, type NoticeHomeClass, type NoticeHomeClassClear,
  type NoticeHomeClassified, type NoticeHomeClassRecord, type NoticeHomeDetail } from './notice-home-classes.js';

export const DEFAULT_HOME_SEND_TIMEOUT_MS = 5000;

const MAX_RECORDS = 128;
const MAX_ACTIVE = 64;
const MAX_QUEUED = 64;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const ATTESTATION = {
  verification: 'operator-attested/unverified',
  selfEchoReadiness: 'operator-attested-preflight/not-runtime-verified',
} as const;

// No producer-defined labels enter the journal or attachment; a refusal
// category enters only the message text, and only when bounded. Provider-wait
// records carry only typed values (a model name, instants and a reason class);
// their fixed text enters only the message. Unknown kinds still get distinct
// incident keys and can be cleared by the original kind.
// An extension's class (notice-home-classes.ts) names its own records and
// keeps its own typed detail on them; its fixed text enters only the message.
const ALERT_KINDS = [
  'hard-down', 'quota-spent', 'auth-expired', 'auth-rejected', 'auth-login-required',
  'provider-hold', 'context-refusal', 'mcpl-down', 'quota-unreadable', 'auth-expiring',
  'credential-unsaved', 'refusal-offpath', 'context-maintenance-failed', 'compression-quarantine',
  'instructions-unavailable', 'instructions-truncated', 'beacon-refused', 'refusal', 'context-reinit-failed', 'deferred-import',
  'discord-awareness-unresolved', 'presentation-legacy', 'provider-wait', 'recovery-sync',
  'store-held-long', 'store-held-lost', 'stream-cancel-failed', 'thinking-binding-loss',
  'unknown-alert-kind',
] as const;
type AlertKind = typeof ALERT_KINDS[number];
/** The name of an extension class's records (NoticeHomeClassified.name). */
type ClassName = string & { readonly classNameOf?: never };
/** The home's own names: never an extension class's. */
export const NOTICE_HOME_RESERVED_NAMES: readonly string[] = [...ALERT_KINDS, 'startup-observation', 'status-change'];
// AF 0.35.1 emits completed before reporting refusal and without a stop reason.
// It signals a successful turn, which closes these kinds (AF emits no source
// clear for them), but not that a main refusal has ended. No turn closes
// `refusal-offpath`: a turn says nothing about a background call, and AF emits
// completed for a refused turn too.
const COMPLETED_CLOSES = ['hard-down', 'context-maintenance-failed'] as const;
const TURN_END_CLOSES = [...COMPLETED_CLOSES, 'context-refusal', 'refusal'] as const;
const HOME_TRACES = ['ops:alert', 'inference:completed', 'inference:turn_ended', 'mcpl:server-reconnected', 'module:added',
  'dendrite:agent-ended'] as const;
/** AF uses `framework` for framework-wide alerts, but agents can use that name
 * too. Keep these alerts keyed apart from every string subject. */
const FRAMEWORK_SUBJECT = Object.freeze(['framework-pass'] as const); // Keep the existing pass-scope key.
/** The shared adapter cannot tell which agent made an off-path call, so its
 * alert names `host` (offPathRefusalAlert). That process-wide refusal is keyed
 * apart from every string subject: neither turns nor agent ends match it, even
 * for an agent named `host`, and repeats count on one incident. */
const HOST_SUBJECT = Object.freeze(['host-offpath'] as const);
type Subject = string | null | typeof FRAMEWORK_SUBJECT | typeof HOST_SUBJECT;
const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T => values.some(v => v === value);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const incidentKey = (kind: string | null, subject: Subject) => digest(JSON.stringify([kind, subject]));
const subjectKey = (subject: Subject) => digest(JSON.stringify(subject));
/** A provider wait's identity: one per agent and model. */
const waitKey = (agent: string, model: string) => incidentKey('provider-wait', JSON.stringify([agent, model]));
/** An extension class's identities: an object digest, never equal to a raw kind's array digest, so an alert
 * (or clear) of another kind, or one the class doesn't claim, never coalesces with or closes them. */
const classKey = (kind: string, identity: string, subject: Subject) => digest(JSON.stringify({ homeClass: kind, identity, subject }));
/** The producer's fixed supersession message (credential monitor). A
 * superseding clear marks the incident; the successor's alert ends it, not a recovery. */
export const supersedingClear = (message: unknown): boolean => typeof message === 'string' && /^superseded by /.test(message);
const successorKind = (message: unknown): string | null =>
  supersedingClear(message) ? (message as string).slice('superseded by '.length).trim() || null : null;
const time = (n: number) => Number.isFinite(n) && Math.abs(n) <= 8.64e15;
export function noticeHomeDirectory(dataDir: string, logicalAgent: string): string {
  return join(dataDir, 'notice-home', digest(logicalAgent));
}

export interface HomeRuntime {
  directory: string;
  instanceId: string;
  /** Internal test seam, not recipe/operator policy. */
  sendTimeoutMs?: number;
}
/** The framework's provider-wait listing (`providerWaitSnapshot`), for the bound agent or, with `all`, every agent.
 * Read defensively: anything but a well-formed list is "unknown". */
export interface WaitSource { agentName: string; list(all?: boolean): unknown }

interface SourceRef { type: 'startup' | typeof HOME_TRACES[number]; timestamp: number | null }
/** Delivery-only lines for a refusal alert. Neither enters the journal record or the attachment. */
interface RefusalNotice { heading: string | null; categoryLine: string }

function refusalNotice(kind: AlertKind, data: Record<string, unknown> | null): RefusalNotice | undefined {
  if (kind !== 'refusal' && kind !== 'refusal-offpath') return;
  const category = data?.category;
  // The token is shown in a code span so Zulip cannot autolink it or read it as
  // a mention or markup; the character check also keeps backticks out.
  // Older AF releases (0.36.0 and earlier) substitute 'unknown' for a
  // main-turn refusal with no category before they alert, so for kind
  // 'refusal' that value cannot be told apart from a supplied 'unknown'. The
  // off-path alert passes an absence through.
  const categoryLine = category == null || category === '' ? 'No provider category supplied.'
    : typeof category === 'string' && category.length <= 64 && !/[^A-Za-z0-9._-]/.test(category)
      ? `Provider category: \`${category}\`` + (kind === 'refusal' && category === 'unknown'
        ? ' (older Agent Framework releases also send this when none was supplied)' : '')
      : 'Provider category was invalid or too long.';
  // Only an explicit caller marker in the off-path alert can name the summarizer.
  const heading = kind !== 'refusal-offpath' ? null
    : data?.caller === 'summarizer' ? 'Summarizer refused.' : 'Background model request refused.';
  return { heading, categoryLine };
}
/** Known subjects can appear verbatim, including MCP server IDs from the
 * runtime overlay (see subjectLabel). */
interface TrackedIncident { id: string; kind: AlertKind | ClassName; subject: string }
interface Tracking { activeIncidents: TrackedIncident[]; forgottenActive: number }
/** An incident of an extension class: its registered kind, identity and latest detail. */
interface ClassIncident { kind: string; identity: string; detail?: NoticeHomeDetail }
interface ActiveIncident {
  key: string; id: string; kind: AlertKind | ClassName; subject: string;
  /** Digest of the raw subject, so an ended agent's incidents can be found. */
  subjectKey: string;
  /** Successor's incident key from a superseding clear; that successor's alert closes this incident. */
  supersededBy?: string;
  /** Only an extension class's incident. */
  homeClass?: ClassIncident;
}
/** One provider wait this home has announced, as last shown. A model name, instants and a reason class: no provider text. */
interface TrackedWait {
  incidentId: string; key: string; model: string; until: number | null; setAt: number; waitId: string; reason: StatedReason | null;
  /** Its last notice was not dispatched; the next look at the listing posts it again. */
  unsent?: true;
}
/** Typed details kept on a provider-wait record. */
interface WaitDetail {
  model: string; until: number | null; setAt: number; waitId: string; reason: StatedReason | null;
  previous?: { until: number | null; waitId: string };
  ended?: 'deadline-passed' | 'released-before-deadline';
}
interface HomeRecord {
  id: string;
  eventKey: string;
  lastEventKey: string;
  /** `incident-update` only for a provider wait whose deadline changed under the same incident. */
  phase: 'incident' | 'incident-update' | 'recovery-observed' | 'superseded' | 'subject-ended' | 'status';
  incidentId: string | null;
  incidentKey: string | null;
  subject: string | null; // Null only for status records.
  instanceId: string;
  kind: AlertKind | ClassName | 'startup-observation' | 'status-change';
  tracking?: Tracking; // Only status records.
  wait?: WaitDetail; // Only provider-wait records read from the framework's listing.
  detail?: NoticeHomeDetail; // Only an extension class's records: its typed detail.
  forgotten?: true; // Only the last incident record of a capacity-forgotten identity.
  source: SourceRef;
  lastSource: SourceRef;
  observedAt: number;
  lastSeen: number;
  count: number;
  outcome: HomeOutcome;
}
interface HomeJournal {
  version: 4;
  bindingId: string;
  currentInstance: string;
  retention: { evicted: number; forgottenActive: number };
  records: HomeRecord[];
  active: ActiveIncident[];
  lastStatus: string | null;
  /** Provider waits announced and still listed; absent until one is. */
  waits?: TrackedWait[];
}

/** Journal versions whose `waits` may serve as restart hints: this one, and the
 * fork's earlier version 3 (its bundle-memory host), which kept the same wait shape and keys. */
const RESTART_HINT_VERSIONS: readonly number[] = [3, 4];

const statusKey = (tracking: Tracking) => digest(JSON.stringify([tracking.activeIncidents.map(a => a.id), tracking.forgottenActive]));

const anchorsIncident = (r: HomeRecord, a: ActiveIncident): boolean =>
  r.incidentId === a.id && r.phase === 'incident' && r.kind === a.kind && r.incidentKey === a.key;
/** An existing journal that could not be archived must not be replaced. */
class JournalStuck extends Error {}

let aHomeFailed = false;
/** Whether any home of this process has disabled itself. No home reads this,
 *  and nothing takes it back: the notices it skipped stay unsent.
 *  All test files of one `bun test` run share this record. */
export const noticeHomeFailedInThisProcess = (): boolean => aHomeFailed;

const missing = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};
const statEntry = (path: Buffer) => lstat(path).catch(error => {
  if (!missing(error)) throw error;
  return null;
});

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return; // Windows can't sync a directory (sync-path.ts).
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await dir.sync(); } finally { await dir.close(); }
}

/** A class that failed is told on the host's console, by its kind; the alert is then told as an unknown kind's. */
function classFailed(kind: string, what: string, error: unknown): void {
  console.error(`[notices:home] the extension class for ops alert kind ${JSON.stringify(kind.slice(0, 128))} failed in ${what}: ` +
    `${error instanceof Error ? error.message : String(error)}`);
}

export class NoticeHome {
  private readonly journal: HomeJournal;
  private chain: Promise<void> = Promise.resolve();
  private queued = 0;
  private disabled: string | null = null;
  private shutdownDeadline: number | null = null;
  private readonly sendTimeoutMs: number;
  private readonly bindingId: string;
  private readonly instanceId: string;
  private bound = false;
  private delivery: ZulipHomeDelivery | null = null;
  private dropped = 0;
  private overflowReported = false;
  private observationDeliveryFailed = false;
  /** Verbatim labels: framework, the host agent name, and known MCP server IDs. */
  private operatorSubjects = new Set<string>(['framework']);
  private waitSource: WaitSource | null = null;
  /** Hints from the last journal; never proof of a live wait and never replayed on their own. */
  private restartWaits = new Map<string, StatedReason | null>();

  /** `classes`: extensions' classes of ops alerts, by the kind each was registered for. */
  constructor(private readonly binding: NoticeHomeConfig, private readonly runtime: HomeRuntime,
    private readonly now: () => number, private readonly classes: ReadonlyMap<string, NoticeHomeClass> = new Map()) {
    validateNoticeHome(binding);
    this.binding = Object.freeze({ ...binding });
    this.runtime = Object.freeze({ ...runtime });
    this.sendTimeoutMs = runtime.sendTimeoutMs ?? DEFAULT_HOME_SEND_TIMEOUT_MS;
    if (!runtime.directory || !runtime.instanceId || runtime.instanceId.length > 256 ||
        /[\x00-\x1f\x7f]/.test(runtime.instanceId)) throw new Error('notice home requires a host directory and current runtime instance identity');
    this.bindingId = digest(homeBindingKey(this.binding));
    this.instanceId = digest(runtime.instanceId);
    this.journal = { version: 4, bindingId: this.bindingId, currentInstance: this.instanceId,
      retention: { evicted: 0, forgottenActive: 0 }, records: [], active: [], lastStatus: null };
  }

  /** `operatorSubjects` includes MCP server IDs loaded from the runtime overlay,
   * which can come from an agent deployment, not just operator configuration.
   * `waits` only when the framework lists provider waits. */
  bind(backend: HomeBackend, operatorSubjects: Iterable<string> = [], waits?: WaitSource): void {
    if (this.bound) return;
    this.bound = true;
    this.waitSource = waits ?? null;
    for (const s of operatorSubjects) {
      if (typeof s === 'string' && s && s.length <= 256 && !/[\x00-\x1f\x7f]/.test(s)) this.operatorSubjects.add(s);
    }
    this.delivery = new ZulipHomeDelivery(this.binding, backend, this.sendTimeoutMs);
    const at = this.now();
    this.enqueue(async () => {
      if (!time(at)) throw new Error('invalid host clock');
      await this.startJournal();
      // A wait recorded before this start still binds, and the framework raises no alert for it again.
      await this.reconcileWaits({ type: 'startup', timestamp: at }, at);
      await this.status({ type: 'startup', timestamp: at }, at);
    });
  }

  observe(event: Record<string, unknown>): void {
    if (!this.bound || this.shutdownDeadline !== null || this.disabled) return;
    const type = event.type;
    if (!oneOf(HOME_TRACES, type)) return;
    const rawSubject = typeof event.agentName === 'string' && event.agentName ? event.agentName : null;
    const mine = rawSubject !== null && rawSubject === this.waitSource?.agentName;
    const ended = type === 'dendrite:agent-ended';
    if (ended && rawSubject === null) return;
    const turnCloses = type === 'inference:completed' ? COMPLETED_CLOSES
      : type === 'inference:turn_ended' ? TURN_END_CLOSES : null;
    if (turnCloses && rawSubject === null) return;
    const at = this.now();
    const source: SourceRef = { type, timestamp: typeof event.timestamp === 'number' && Number.isFinite(event.timestamp) ? event.timestamp : null };
    // Only fixed fields and digests enter the queue. The trace ID helps
    // identify replay, but it is not trusted as a publishable identifier.
    const traceId = typeof event.traceId === 'string' ? event.traceId : null;
    const sourceId = digest(JSON.stringify([source, traceId,
      source.timestamp === null && traceId === null ? randomUUID() : null]));
    // An agent-ended trace's `kind` is the agent's kind, not an alert kind.
    const rawKind = !ended && typeof event.kind === 'string' && event.kind ? event.kind : null;
    const clear = rawKind?.endsWith('-clear') ?? false;
    const base = clear ? rawKind!.slice(0, -6) : rawKind;
    const successor = clear ? successorKind(event.message) : null;
    const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : null;
    // An alert of a kind an extension classes, as its class reads it.
    const view: NoticeHomeAlert | null = type === 'ops:alert' && rawKind !== null ? {
      kind: rawKind, agentName: rawSubject, message: typeof event.message === 'string' ? event.message : '',
      ...(data && !Array.isArray(data) ? { data } : {}),
    } : null;
    const classified = view && !clear ? this.classify(view) : null;
    const classClear = view && clear ? this.classClear(base!, view) : null;
    const kind: AlertKind | ClassName = classified?.name ?? (oneOf(ALERT_KINDS, base) ? base : 'unknown-alert-kind');
    // AF 0.35.1 also emits per-agent provider-wait; only the unreadable
    // wait store uses the all-models marker with no expiration.
    const frameworkWide = type === 'ops:alert' && (
      (base === 'context-maintenance-failed' && data?.scope === 'pass') ||
      (rawSubject === 'framework' && (base === 'recovery-sync' || base === 'deferred-import' ||
        (base === 'provider-wait' && data?.model === '*' && data.until === null))));
    const subject: Subject = frameworkWide ? FRAMEWORK_SUBJECT
      : type === 'ops:alert' && base === 'refusal-offpath' && rawSubject === 'host' ? HOST_SUBJECT : rawSubject;
    const component = type === 'mcpl:server-reconnected' && typeof event.serverId === 'string' ? event.serverId
      : type === 'module:added' && typeof event.moduleName === 'string' && event.moduleName.startsWith('mcpl:') ? event.moduleName.slice(5) : null;
    if (type !== 'ops:alert' && !turnCloses && !component && !ended) return;
    const boundServerObserved = component === this.binding.serverId;
    // This agent's provider waits are told from the framework's listing, which is looked at when an alert names
    // one, when a turn of the agent ends, and when the destination comes back. Of the alert only typed values are
    // kept: the model, its deadline and the reason class. The framework-wide unreadable-store hold is not one.
    const ownWaitAlert = mine && !frameworkWide && type === 'ops:alert' && base === 'provider-wait' && !clear;
    const waitData = (ownWaitAlert && data ? data : {}) as Record<string, unknown>;
    const alerted = typeof waitData.model === 'string' && MODEL_NAME.test(waitData.model) ? { model: waitData.model,
      until: waitData.until === null ? null : typeof waitData.until === 'string' && Number.isFinite(Date.parse(waitData.until)) ? Date.parse(waitData.until) : undefined,
      reason: statedReason(event.message, waitData.model) } : undefined;
    const readWaitsNow = ownWaitAlert || (mine && turnCloses !== null) || boundServerObserved;
    const alertKey = type === 'ops:alert' ? (classified ? classKey(rawKind!, classified.identity!, subject) : incidentKey(base, subject)) : null;
    const refusal = alertKey !== null && !clear && !classified ? refusalNotice(kind as AlertKind, data) : undefined;
    const successorKey = type === 'ops:alert' && successor !== null ? incidentKey(successor, subject) : null;
    const who = alertKey !== null ? { subject: this.subjectLabel(subject, alertKey), subjectKey: subjectKey(subject) } : null;
    const endedKey = ended ? subjectKey(subject) : null;
    const recoveries = turnCloses ? turnCloses.map(k => incidentKey(k, subject))
      : component ? [incidentKey('mcpl-down', component)] : [];
    this.enqueue(async () => {
      if (!time(at)) throw new Error('invalid host clock');
      this.observationDeliveryFailed = false;
      let reportStatus = false;
      // A turn that ends is no reason to try an undelivered warning again; an alert or the destination's return is.
      const waits = readWaitsNow ? await this.reconcileWaits(source, at, alerted, ownWaitAlert || boundServerObserved) : undefined;
      if (waits?.changed) reportStatus = true;
      if (classified?.mode === 'announcement') {
        // One post per alert, no clear, never tracked: it does not change the status view.
        await this.announce(rawKind!, classified, alertKey!, who!.subject, source, sourceId, at);
      } else if (classClear) {
        reportStatus = await this.closeClass(base!, classClear, alertKey!, subject, source, sourceId, at) || reportStatus;
      } else if (view && !clear && !classified && rawSubject !== null && this.covered(view, subjectKey(subject))) {
        // Already told by an extension class's tracked incident of the same agent.
      } else if (alertKey !== null) {
        // An alert whose wait the listing shows is told by that wait's own notice, not by a second, bare one.
        reportStatus = !(ownWaitAlert && waits?.matched) &&
          await this.alert(kind, alertKey, clear, source, sourceId, at, successorKey, who, refusal,
            classified ? { kind: rawKind!, identity: classified.identity!, detail: classified.detail } : undefined) || reportStatus;
      } else if (endedKey !== null) reportStatus = await this.endSubject(endedKey, source, sourceId, at) || reportStatus;
      else {
        // A bare provider-wait incident (an alert the listing did not match) has no source clear: a turn of
        // the agent that ends while the listing shows nothing for it closes it.
        if (mine && turnCloses && waits?.nothingListed) recoveries.push(incidentKey('provider-wait', subject));
        for (const incident of [...this.journal.active]) {
          if (recoveries.includes(incident.key) &&
              await this.alert(incident.kind, incident.key, true, source, sourceId, at)) reportStatus = true;
        }
      }
      // Ordinary inference traces are not a status feed. A reconnect or
      // registration of the destination can report a previously unsent view.
      if (reportStatus || boundServerObserved) await this.status(source, at);
    });
  }

  state(): { disabled: string | null; deliveryHalted: boolean; queued: number; records: number; dropped: number } {
    return { disabled: this.disabled, deliveryHalted: this.disabled !== null, queued: this.queued, records: this.journal.records.length, dropped: this.dropped };
  }
  settled(): Promise<void> { return this.chain; }
  async stop(): Promise<void> {
    // Close admission, not the accepted queue. An in-flight send already has
    // a deadline no later than this one; every subsequent send shares the rest.
    this.shutdownDeadline ??= performance.now() + this.sendTimeoutMs;
    await this.chain;
  }

  /** Publish known names verbatim; label other nonempty subjects with a
   * fixed prefix and part of the incident key. */
  private subjectLabel(subject: Subject, key: string): string {
    if (subject === FRAMEWORK_SUBJECT) return 'framework';
    if (subject === HOST_SUBJECT) return 'host';
    if (subject === null) return 'none';
    return this.operatorSubjects.has(subject as string) ? subject as string : `unlisted-${key.slice(0, 12)}`;
  }

  /** An ended agent never completes another turn, so its incidents close here
   * (one `subject-ended` post each). Framework-wide, `host` off-path and `mcpl-down` incidents stay. */
  private async endSubject(key: string, source: SourceRef, sourceId: string, at: number): Promise<boolean> {
    const ending = this.journal.active.filter(a => a.subjectKey === key && a.kind !== 'mcpl-down');
    if (!ending.length) return false;
    this.journal.active = this.journal.active.filter(a => !ending.includes(a));
    // A wait of an ended agent is no longer followed; if the listing still shows it, the next look announces it afresh.
    if (this.journal.waits) this.journal.waits = this.journal.waits.filter(w => !ending.some(a => a.id === w.incidentId));
    for (const a of ending) {
      await this.publish({ phase: 'subject-ended', incidentId: a.id, incidentKey: a.key, kind: a.kind, subject: a.subject, source,
        eventKey: digest(JSON.stringify([sourceId, a.key, 'subject-ended'])), at });
    }
    return true;
  }

  private readonly remainingShutdownMs = () => (this.shutdownDeadline ?? Infinity) - performance.now();

  private fail(reason: string, error: unknown): void {
    const stuck = error instanceof JournalStuck;
    const cause = stuck ? error.cause : error;
    if (!this.disabled) console.error(`[notices:home] delivery disabled: ${reason}; journal=${join(this.runtime.directory, 'journal.json')}; ` +
      `cause=${cause instanceof Error ? cause.message : String(cause)}. ` +
      (stuck ? 'No old entries were overwritten: check the journal and archives before restarting. '
        : 'Preserve the journal; check permissions and disk. ') +
      'No fallback/replay. ' +
      (this.shutdownDeadline === null ? 'Agent core continues.' : 'Framework teardown continues.'));
    this.disabled ??= reason;
    aHomeFailed = true;
  }
  private enqueue(work: () => Promise<void>): void {
    if (this.shutdownDeadline !== null || this.disabled) return;
    if (this.queued >= MAX_QUEUED) {
      if (!this.overflowReported) {
        console.error(`[notices:home] queue full; dropping new observations while at capacity. journal=${join(this.runtime.directory, 'journal.json')}`);
      }
      this.overflowReported = true;
      this.dropped = Math.min(Number.MAX_SAFE_INTEGER, this.dropped + 1);
      return;
    }
    this.queued++;
    this.chain = this.chain.then(async () => {
      try {
        if (!this.disabled) await work();
      }
      catch (error) {
        this.fail(error instanceof JournalStuck ? 'journal-not-moved-aside; later observations are not retained'
          : 'journal-unavailable-or-full; later observations are not retained', error);
      }
      finally { if (--this.queued === 0) this.overflowReported = false; }
    });
  }

  private async startJournal(): Promise<void> {
    const dir = this.runtime.directory;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const d = await lstat(dir);
    if (!d.isDirectory() || d.isSymbolicLink() || modeAllows(d, 0o077)) throw new Error('private directory required');
    const previous = await this.moveAside(dir);
    if (previous && this.waitSource) await this.readRestartWaits(previous, this.waitSource.agentName);
    await this.save();
  }

  /** Only move the two fixed entries. Neither lstat nor rename follows the
   * final component, so link text and target names never enter a path lookup.
   * Returns the archived journal.json, if any. */
  private async moveAside(dir: string): Promise<Buffer | null> {
    let moved = false;
    let previous: Buffer | null = null;
    try {
      for (const name of ['journal.json', 'journal.next']) {
        const path = Buffer.from(join(dir, name));
        if (!await statEntry(path)) continue;
        let aside: Buffer;
        // One active host owns this private directory. Check even UUID names
        // so rename never replaces an archive already present.
        do {
          aside = Buffer.from(join(dir, `journal.archived-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.json`));
        } while (await statEntry(aside));
        await rename(path, aside);
        if (name === 'journal.json') previous = aside;
        console.error(`[notices:home] journal moved aside: ${path} -> ${aside}`);
        await syncDirectory(dir);
        moved = true;
      }
    } catch (error) {
      throw new JournalStuck('journal entries could not be moved aside durably', { cause: error });
    }
    if (moved) console.error('[notices:home] starting a fresh journal. Host restart or session switch loses correlation with earlier incidents. No replay.');
    return previous;
  }

  /** Read only the bounded, committed private journal just archived (not staging,
   * links, or older archives), and from it only provider-wait hints. Recompute
   * identities. No old incident IDs, records or free text are carried over. */
  private async readRestartWaits(path: Buffer, agent: string): Promise<void> {
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || modeAllows(stat, 0o077) || stat.size > MAX_FILE_BYTES) return;
        const buf = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < buf.length) {
          const { bytesRead } = await file.read(buf, offset, buf.length - offset, offset);
          if (!bytesRead) return;
          offset += bytesRead;
        }
        const old = JSON.parse(buf.toString('utf8'));
        if (!RESTART_HINT_VERSIONS.includes(old?.version) || old.bindingId !== this.bindingId ||
            !Array.isArray(old.waits) || old.waits.length > MAX_ACTIVE) return;
        const instant = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && time(n);
        for (const w of old.waits) {
          if (!w || typeof w.model !== 'string' || !MODEL_NAME.test(w.model) ||
              !instant(w.setAt) || (w.until !== null && !instant(w.until)) ||
              w.key !== waitKey(agent, w.model)) continue;
          this.restartWaits.set(waitId(agent, w.model, w.until, w.setAt), safeStatedReason(w.reason));
        }
      } finally { await file.close(); }
    } catch { /* Unusable old data is not an authority; still read and announce the live listing. */ }
  }

  /** Fixed two-file atomic replacement: <= 2 MiB each. No append-only growth,
   * fsync intent + rename + directory BEFORE entering the side-effect boundary. */
  private async save(): Promise<void> {
    this.compact(this.journal.records.at(-1)?.id);
    const body = JSON.stringify(this.journal);
    if (Buffer.byteLength(body) > MAX_FILE_BYTES) throw new Error('retention byte cap');
    const path = join(this.runtime.directory, 'journal.next');
    // Startup moved any old staging name aside. If it reappears, fail
    // exclusive creation rather than deleting or truncating it.
    const file = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || modeAllows(stat, 0o077)) throw new Error('private regular temp file required');
      await file.writeFile(body); await file.sync();
    } finally { await file.close(); }
    await rename(path, join(this.runtime.directory, 'journal.json'));
    await syncDirectory(this.runtime.directory);
  }

  /** Report status when tracking changes or an earlier unsent incident first delivers.
   * `homeClass` only for an extension class's incident: its detail, or for a clear the clear's. */
  private async alert(kind: AlertKind | ClassName, key: string, clear: boolean, source: SourceRef, sourceId: string, at: number,
    successorKey: string | null = null, who: { subject: string; subjectKey: string } | null = null,
    refusal?: RefusalNotice, homeClass?: ClassIncident): Promise<boolean> {
    const eventKey = digest(JSON.stringify([sourceId, key, clear]));
    if (this.journal.records.some((r) => r.eventKey === eventKey || r.lastEventKey === eventKey)) return false;
    let active = this.journal.active.find((a) => a.key === key);
    const subject = active?.subject ?? who?.subject ?? 'none';
    if (successorKey !== null) {
      // A superseding clear changes nothing visible: the incident stays tracked
      // until its successor's alert is processed, which closes it (one status).
      // If the successor is never admitted, the incident stays open; a further
      // superseding clear of that successor moves the mark to the next one.
      // A chain that returns to an incident itself (A -> B dropped -> A) clears
      // its mark: an incident never supersedes itself, so it stays open as is.
      for (const a of this.journal.active) {
        if (a.supersededBy !== key && a !== active) continue;
        if (a.key === successorKey) delete a.supersededBy; else a.supersededBy = successorKey;
      }
      this.journal.records.push({ id: randomUUID(), eventKey, lastEventKey: eventKey, phase: 'superseded',
        incidentId: active?.id ?? null, incidentKey: key, subject, instanceId: this.instanceId, kind, source, lastSource: source,
        observedAt: at, lastSeen: at, count: 1, outcome: { state: 'not-dispatched', detail: 'superseded-not-posted' } });
      await this.save();
      return false;
    }
    let changed = clear ? !!active : !active;
    // The successor's alert closes what it superseded; its ordinary clear, tracked
    // or not (its alert may have been dropped), closes it with a recovery post each.
    const predecessors = this.journal.active.filter((a) => a.supersededBy === key);
    if (predecessors.length) {
      this.journal.active = this.journal.active.filter((a) => !predecessors.includes(a));
      changed = true;
      if (clear) {
        for (const p of predecessors) {
          await this.publish({ phase: 'recovery-observed', incidentId: p.id, incidentKey: p.key, kind: p.kind, subject: p.subject, source, eventKey, at });
        }
        if (!active) return true;
      }
    }
    if (!clear && !active) active = this.track(key, kind, subject, who?.subjectKey ?? '', homeClass);
    else if (!clear && active && homeClass) {
      // A class's later alert of the same identity: its detail is the latest.
      active.homeClass = homeClass;
    }
    if (!clear) {
      const prior = [...this.journal.records].reverse().find((r) => r.incidentId === active!.id && r.phase === 'incident' &&
        r.outcome.state !== 'not-dispatched');
      if (prior) {
        // Order by most recent observation so the repeat is the active anchor.
        // Keep its original identity and receipt; prose is not an identity.
        this.journal.records.splice(this.journal.records.indexOf(prior), 1);
        prior.count = Math.min(Number.MAX_SAFE_INTEGER, prior.count + 1);
        prior.lastSeen = at; prior.lastSource = source; prior.lastEventKey = eventKey;
        this.journal.records.push(prior);
        await this.save();
        return changed;
      }
    } else if (active) this.journal.active = this.journal.active.filter((a) => a !== active);
    const phase = clear ? 'recovery-observed' : 'incident';
    const sent = await this.publish({ phase, incidentId: active?.id ?? null,
      incidentKey: key, kind, subject, source, eventKey, at, refusal,
      ...(homeClass ? this.classRecord(homeClass, phase, kind) : {}) }) === 'sent';
    return changed || (!clear && sent);
  }

  /** Starts tracking an identity, forgetting the oldest when the list is full. */
  private track(key: string, kind: AlertKind | ClassName, subject: string, subjectDigest: string, homeClass?: ClassIncident): ActiveIncident {
    if (this.journal.active.length >= MAX_ACTIVE) {
      const forgotten = this.journal.active.shift()!;
      // Compaction evicts older rows first once the identity is untracked,
      // so the marker lives at least as long as its earlier incident rows.
      const anchor = [...this.journal.records].reverse().find(r => anchorsIncident(r, forgotten));
      if (!anchor) throw new Error('forgotten incident has no anchor');
      anchor.forgotten = true; // Forget tracking, never claim a recovery.
      const retention = this.journal.retention;
      retention.forgottenActive = Math.min(Number.MAX_SAFE_INTEGER, retention.forgottenActive + 1);
      // A forgotten wait is no longer followed; if it still binds, the next look announces it afresh.
      if (this.journal.waits) this.journal.waits = this.journal.waits.filter(w => w.incidentId !== forgotten.id);
    }
    const active: ActiveIncident = { key, id: randomUUID(), kind, subject, subjectKey: subjectDigest, ...(homeClass ? { homeClass } : {}) };
    this.journal.active.push(active);
    return active;
  }

  // The framework's listing, read defensively: unknown is null, never "no waits".
  private listWaits(): WaitListing | null {
    if (!this.waitSource) return null;
    try { return readWaits(this.waitSource.list(), this.waitSource.agentName); } catch { return null; }
  }

  /** Brings the wait notices in line with the framework's listing for the
   * bound agent. A wait that newly binds gets one incident; a changed deadline
   * one update under the same incident; a wait no longer listed one recovery.
   * A blocked request changes nothing in the listing, so it posts nothing.
   * Announced are the waits the framework alerts on (stated for more than an
   * hour, or with no usable end) and the model an alert just named
   * (`alerted`), however short. A warning that was not dispatched is posted
   * again when `retryUnsent`. Returns undefined when the listing is unknown:
   * nothing is then concluded and nothing cleared. */
  private async reconcileWaits(source: SourceRef, at: number, alerted?: { model: string; until: number | null | undefined; reason: StatedReason | null },
    retryUnsent = true): Promise<{ changed: boolean; matched: boolean; nothingListed: boolean } | undefined> {
    const listing = this.listWaits();
    if (!listing) return undefined;
    const agent = this.waitSource!.agentName;
    let changed = false;
    let matched = false;
    const post = async (phase: 'incident' | 'incident-update' | 'recovery-observed', t: TrackedWait, extra: Pick<WaitDetail, 'previous' | 'ended'>) => {
      const { incidentId, key, unsent: _unsent, ...shown } = t;
      return await this.publish({ phase, incidentId, incidentKey: key, kind: 'provider-wait', subject: this.subjectLabel(agent, key),
        source, eventKey: digest(randomUUID()), at, wait: { ...shown, ...extra } });
    };
    for (const w of listing.waits) {
      const named = alerted?.model === w.model;
      if (named) matched = true;
      const reason = (named && alerted!.until === w.until ? alerted!.reason : null) ?? this.restartWaits.get(w.id) ?? null;
      let known = (this.journal.waits ??= []).find((t) => t.model === w.model);
      if (known?.waitId === w.id) {
        if (reason && JSON.stringify(reason) !== JSON.stringify(known.reason)) {
          known.reason = reason;
          await this.save(); // A late alert can classify a wait that was already announced.
        }
        if (!known.unsent || !retryUnsent) continue;
      } else if (!known && !named && !longWait(w) && !this.restartWaits.has(w.id)) continue;
      const previous = known && known.waitId !== w.id ? { until: known.until, waitId: known.waitId } : undefined;
      if (!known) {
        const key = waitKey(agent, w.model);
        known = { incidentId: this.track(key, 'provider-wait', this.subjectLabel(agent, key), subjectKey(agent)).id, key,
          model: w.model, until: w.until, setAt: w.setAt, waitId: w.id, reason };
        this.journal.waits!.push(known);
        changed = true;
      } else if (previous) Object.assign(known, { until: w.until, setAt: w.setAt, waitId: w.id, reason });
      const state = await post(previous ? 'incident-update' : 'incident', known, previous ? { previous } : {});
      if (state === 'not-dispatched') known.unsent = true;
      else if (known.unsent) { delete known.unsent; changed = true; } // Its status was held back with it.
    }
    // An unreadable history may hide a previously shown wait. Don't discard its hint in this case.
    if (!listing.everyModel) this.restartWaits.clear();
    // While every model is held (the recorded waits are unreadable), a wait missing from the listing is not known
    // to have ended. The deadline is compared with the clock now, not with when the observation was queued.
    const now = this.now();
    for (const t of listing.everyModel ? [] : [...this.journal.waits ?? []]) {
      if (listing.waits.some((w) => w.model === t.model)) continue;
      this.journal.waits = this.journal.waits!.filter((w) => w !== t);
      this.journal.active = this.journal.active.filter((a) => a.id !== t.incidentId);
      changed = true;
      const ended = t.until !== null && t.until <= Math.max(at, now) ? 'deadline-passed' : 'released-before-deadline';
      await post('recovery-observed', t, { ended });
    }
    return { changed, matched, nothingListed: listing.waits.length === 0 && listing.unnamed === 0 && !listing.everyModel };
  }

  /** The class of an alert of a kind an extension classes, checked; null for any other alert, and for one the
   * class doesn't claim, can't classify (it threw) or classifies into something the home can't keep. */
  private classify(alert: NoticeHomeAlert): NoticeHomeClassified | null {
    const homeClass = this.classes.get(alert.kind);
    if (!homeClass) return null;
    try {
      const value = homeClass.classify(structuredClone(alert));
      if (value === null) return null;
      const checked = checkClassified(value, NOTICE_HOME_RESERVED_NAMES);
      if (typeof checked === 'string') throw new Error(checked);
      return checked;
    } catch (error) {
      classFailed(alert.kind, 'classify', error);
      return null;
    }
  }

  /** What a `<kind>-clear` of a kind an extension classes closes, checked; null when the class claims no clear. */
  private classClear(kind: string, alert: NoticeHomeAlert): NoticeHomeClassClear | null {
    const homeClass = this.classes.get(kind);
    if (!homeClass?.clear) return null;
    try {
      const value = homeClass.clear(structuredClone(alert));
      if (value === null) return null;
      const checked = checkClear(value);
      if (typeof checked === 'string') throw new Error(checked);
      return checked;
    } catch (error) {
      classFailed(kind, 'clear', error);
      return null;
    }
  }

  /** Whether a tracked incident of an extension class, of the same subject, already tells `alert`. */
  private covered(alert: NoticeHomeAlert, subjectDigest: string): boolean {
    for (const incident of this.journal.active) {
      const homeClass = incident.homeClass && this.classes.get(incident.homeClass.kind);
      if (!homeClass?.covers || incident.subjectKey !== subjectDigest) continue;
      try {
        if (homeClass.covers(structuredClone(alert), structuredClone({ phase: 'incident', name: incident.kind,
          identity: incident.homeClass!.identity, ...(incident.homeClass!.detail !== undefined ? { detail: incident.homeClass!.detail } : {}) })) === true) return true;
      } catch (error) {
        classFailed(incident.homeClass!.kind, 'covers', error);
      }
    }
    return false;
  }

  /** A class's record fields: its detail, kept, and its fixed text, posted. */
  private classRecord(homeClass: ClassIncident, phase: NoticeHomeClassRecord['phase'], name: string):
    { detail?: NoticeHomeDetail; notice?: string } {
    let notice: string | undefined;
    try {
      const text = this.classes.get(homeClass.kind)?.text(structuredClone({ phase, name, identity: homeClass.identity,
        ...(homeClass.detail !== undefined ? { detail: homeClass.detail } : {}) }));
      if (text !== null && text !== undefined && typeof text !== 'string') throw new Error('it returned something other than text or null');
      if (text) notice = text.slice(0, 4000);
    } catch (error) {
      classFailed(homeClass.kind, 'text', error);
      notice = 'The notice for this record could not be built; see the host log.';
    }
    return { ...(homeClass.detail !== undefined ? { detail: homeClass.detail } : {}), ...(notice ? { notice } : {}) };
  }

  /** One post for an announcement of an extension class. Only a replay of the same trace is deduplicated. */
  private async announce(kind: string, classified: NoticeHomeClassified, key: string, subject: string, source: SourceRef,
    sourceId: string, at: number): Promise<void> {
    const eventKey = digest(JSON.stringify([sourceId, key, false]));
    if (this.journal.records.some((r) => r.eventKey === eventKey || r.lastEventKey === eventKey)) return;
    await this.publish({ phase: 'incident', incidentId: null, incidentKey: key, kind: classified.name, subject, source, eventKey, at,
      ...this.classRecord({ kind, identity: classified.identity!, detail: classified.detail }, 'incident', classified.name) });
  }

  /** A clear an extension class claims: closes the class's tracked incidents it names, of the same subject, and
   * then an alert of the kind tracked as unknown. Nothing is posted when none of them is tracked. */
  private async closeClass(kind: string, clear: NoticeHomeClassClear, ordinaryKey: string, subject: Subject,
    source: SourceRef, sourceId: string, at: number): Promise<boolean> {
    const subjectDigest = subjectKey(subject);
    const closing = this.journal.active.filter((a) => a.homeClass?.kind === kind && a.subjectKey === subjectDigest &&
      (clear.closes === '*' || clear.closes.includes(a.homeClass.identity)));
    if (!closing.length) return false;
    let reportStatus = false;
    for (const incident of closing) {
      if (await this.alert(incident.kind, incident.key, true, source, sourceId, at, null, null, undefined,
        { kind, identity: incident.homeClass!.identity, detail: clear.detail })) reportStatus = true;
    }
    const ordinary = this.journal.active.find((a) => a.key === ordinaryKey);
    if (ordinary && await this.alert(ordinary.kind, ordinary.key, true, source, sourceId, at)) reportStatus = true;
    return reportStatus;
  }

  private async status(source: SourceRef, at: number): Promise<void> {
    const startup = source.type === 'startup';
    const tracking = { activeIncidents: this.journal.active.map(({ id, kind, subject }) => ({ id, kind, subject })),
      forgottenActive: this.journal.retention.forgottenActive };
    const key = statusKey(tracking);
    if (!startup && key === this.journal.lastStatus) return;
    await this.publish({ phase: 'status', incidentId: null, incidentKey: null, subject: null, kind: startup ? 'startup-observation' : 'status-change',
      tracking, source, eventKey: digest(randomUUID()), at, statusKey: key });
  }

  private async publish(input: Pick<HomeRecord, 'phase' | 'incidentId' | 'incidentKey' | 'subject' | 'kind' | 'source' | 'eventKey' |
    'tracking' | 'wait' | 'detail'> & { at: number; statusKey?: string; refusal?: RefusalNotice; notice?: string }): Promise<HomeOutcome['state']> {
    const { at, statusKey, refusal, notice: classNotice, ...observation } = input;
    const r: HomeRecord = { ...observation, id: randomUUID(), lastEventKey: input.eventKey, instanceId: this.instanceId,
      lastSource: input.source, observedAt: at, lastSeen: at, count: 1, outcome: { state: 'intent' } };
    this.journal.records.push(r);
    if (this.remainingShutdownMs() <= 0) {
      r.outcome = { state: 'not-dispatched', detail: SHUTDOWN_BUDGET_EXHAUSTED };
    } else if (this.observationDeliveryFailed) {
      r.outcome = { state: 'not-dispatched', detail: 'earlier-delivery-failed-for-this-observation' };
    } else {
      await this.save();
      const attachment = JSON.stringify({ ...ATTESTATION, record: r });
      const notice = classNotice ?? waitText(r);
      const text = `[host service-home observation; ${ATTESTATION.verification}; self-echo ${ATTESTATION.selfEchoReadiness}]\n` +
        `${new Date(r.observedAt).toISOString()} ${r.phase}: ${r.kind}${r.subject === null ? '' : `; subject=${r.subject}`}\n` +
        // The blank line puts the category in its own Markdown paragraph, so a
        // backtick earlier in the message (e.g. an agent name ending in one)
        // cannot pair with the category's code span.
        (refusal ? `${refusal.heading ? `${refusal.heading}\n` : ''}\n${refusal.categoryLine}\n` : '') +
        // An extension class's or a provider wait's fixed text, in paragraphs of
        // its own for the same reason (a wait's model is shown in a code span).
        (notice ? `\n${notice}\n\n` : '') +
        `event=${r.id}; incident=${r.incidentId ?? 'not applicable'}; count=${r.count}\n` +
        (r.tracking ? `Tracked incidents: ${r.tracking.activeIncidents.map(a => `${a.id} ${a.kind} subject=${a.subject}`).join('; ') || 'none'}\n` +
          `Forgotten: ${r.tracking.forgottenActive}\n` : '') +
        `Pre-dispatch record: ${r.id}.json. Repeats update the private journal, not this message.`;
      const topic = r.phase === 'status' ? this.binding.statusTopic : this.binding.incidentsTopic;
      r.outcome = await this.delivery!.send(r.id, topic, text, attachment, this.remainingShutdownMs);
    }
    if (r.outcome.state !== 'sent') {
      // Suppress only the rest of this observation (e.g. its derived status).
      // Future independent observations may dispatch; old records NEVER replay.
      this.observationDeliveryFailed = true;
      console.error(`[notices:home] record ${r.id}: ${r.outcome.state}; detail=${r.outcome.detail}; serverId=${this.binding.serverId}; journal=${join(this.runtime.directory, 'journal.json')}; no replay. ` +
        (this.shutdownDeadline === null ? 'Agent core continues.'
          : 'Normal shutdown waits for pending journal I/O; failed-setup cleanup has a teardown deadline.' +
            (r.outcome.state === 'uncertain' ? ' The send deadline does not cancel pending sends; they may complete or be lost.' : '')));
    }
    // An uncertain status may be what Zulip shows, so no baseline is known.
    if (statusKey && r.outcome.state !== 'not-dispatched') this.journal.lastStatus = r.outcome.state === 'sent' ? statusKey : null;
    await this.save();
    return r.outcome.state;
  }

  /** Oldest records leave the explicit <=128-record dedupe window.
   * Includes unknown outcomes: this is a finite diagnostic window, not an audit log. Keep the newest incident
   * record of every active identity (even if a later status/clear is terminal). */
  private compact(currentId?: string): void {
    while (this.journal.records.length > MAX_RECORDS) {
      const anchors = new Set(this.journal.active.map(a => [...this.journal.records].reverse()
        .find(r => anchorsIncident(r, a))?.id));
      const index = this.journal.records.findIndex(r =>
        r.id !== currentId && !anchors.has(r.id));
      if (index < 0) throw new Error('protected backlog full; no evidence discarded');
      this.journal.records.splice(index, 1);
      this.journal.retention.evicted = Math.min(Number.MAX_SAFE_INTEGER, this.journal.retention.evicted + 1);
    }
  }
}

const reasonLabel: Record<StatedReason['type'], string> = {
  rate_limit: 'rate limit', context_length: 'context too long', invalid_request: 'invalid request',
  auth: 'authentication error', server: 'server error', network: 'network error', timeout: 'timeout',
  abort: 'request aborted', safety: 'safety restriction', unsupported: 'unsupported request', unknown: 'unknown reason',
};
const shortUtc = (ms: number) => `${new Date(ms).toISOString().slice(0, -8).replace('T', ' ')} UTC`;
const deadline = (until: number | null) => until === null ? 'no usable deadline' : shortUtc(until);

/** The fixed text a provider-wait record adds to its post, built only from
 * the record's typed fields; null for every other record (and for a
 * superseded or subject-ended one, whose line says enough). */
function waitText(r: HomeRecord): string | null {
  if (r.phase !== 'incident' && r.phase !== 'incident-update' && r.phase !== 'recovery-observed') return null;
  const wait = r.wait;
  if (!wait) return null;

  const model = `\`${wait.model}\``;
  if (r.phase === 'recovery-observed') {
    const ended = wait.ended === 'deadline-passed' ? `The deadline passed (${deadline(wait.until)})`
      : wait.until === null ? 'The wait was released' : `The wait was released before its deadline (${deadline(wait.until)})`;
    return `**Wait cleared** for ${model}. The next call has not been checked yet.\n\n` +
      `**Why:** ${ended}. The provider may set a new wait on the next call.`;
  }

  const reason = wait.reason ? reasonLabel[wait.reason.type] + (wait.reason.status === null ? '' : ` (HTTP ${wait.reason.status})`) : null;
  const end = wait.until === null ? 'no usable deadline' : `until ${deadline(wait.until)}`;
  const summary = r.phase === 'incident-update' ? `Wait updated for ${model}` : `Waiting on ${model}`;
  const lines = [`**${summary}** — ${reason ? reason + (wait.until === null ? '; ' : ' ') : ''}${end}`];
  if (wait.previous) lines.push(`**Previous deadline:** ${deadline(wait.previous.until)}`);
  lines.push('**Impact:** No calls to this model while the wait is in effect.' +
    (!wait.reason ? ' Check failures.log for the reason.' : ''));
  return lines.join('\n\n');
}
