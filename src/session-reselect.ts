/**
 * A start whose sessions.json is missing, beside one session's store: select
 * that store again if it is whole, stopped and settled, and refuse otherwise.
 *
 * The probe reads the original and opens only a private copy. This adds what
 * the store and its surroundings say of work left unfinished, which the next
 * framework would take up. Only sessions.json is written, by the ordinary
 * atomic save, while the store's lock is held and only if nothing changed
 * since the probe. A cut before its rename leaves everything for the next
 * start to do again; after it, the next start is an ordinary one.
 *
 * One Host per data directory, as for every start: the caller is that Host,
 * before it has opened anything there. checkSoleStore() alone writes nothing
 * there, so a preflight can ask it what such a start would decide.
 */
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { residentContextOptions, silentHeartbeatOf, storedInjectionMarkOf } from '@animalabs/agent-framework';
import type { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import type { StoreCheck } from './extensions.js';
import { entryAt, refuse, STORE_ID } from './session-layout.js';
import { SessionManager } from './session-manager.js';
import { actIfUnchanged, probeSoleStore, type SoleStoreProbe } from './session-probe.js';

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const isEmpty = (value: unknown): boolean => value === null || value === undefined || (Array.isArray(value) && value.length === 0);
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The JSON of a regular file without links; undefined when it isn't there. */
function readJson(path: string): unknown {
  if (!entryAt(path)) return undefined;
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error('not a regular file without links');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
}

/** Look at one place that can hold unfinished work. What can't be read is
 *  unknown, and stops the selection as work found there does. */
function settled(what: string, blockers: string[], look: () => string | undefined): void {
  let found: string | undefined;
  try { found = look(); } catch (error) { found = `can't be read (${messageOf(error)})`; }
  if (found !== undefined) blockers.push(`${what} ${found}`);
}

// What the Host itself leaves in the data directory while it has work or a
// process outstanding. A clean stop removes the first two.
function besideTheStore(data: string, blockers: string[]): void {
  settled(join(data, 'headless.pid'), blockers, () => entryAt(join(data, 'headless.pid'))
    ? 'is there: a headless Host runs, or ended without a clean stop' : undefined);
  settled(join(data, 'self-restart.json'), blockers, () => entryAt(join(data, 'self-restart.json'))
    ? 'is there: a restart that was asked for has no end on record' : undefined);
  settled(join(data, 'fleet-children.json'), blockers, () => {
    const file = readJson(join(data, 'fleet-children.json'));
    if (file === undefined) return undefined;
    if (!isRecord(file) || file.v !== 1 || !Array.isArray(file.children)) return "isn't a list of children";
    return file.children.every(child => isRecord(child) && child.pid === null) ? undefined : 'lists a child that may still run';
  });
}

/** The names of the residents a registry declares, all of them at rest. */
function residentsOf(registry: unknown): string[] | string {
  if (!isRecord(registry) || registry.version !== 1 || !Array.isArray(registry.records) || !Array.isArray(registry.mail)) {
    return "isn't a version-1 agent registry";
  }
  if (registry.mail.length) return `holds ${registry.mail.length} undelivered result(s) or message(s)`;
  const names: string[] = [];
  for (const record of registry.records as unknown[]) {
    if (!isRecord(record) || typeof record.name !== 'string' || !isRecord(record.lifetime)) return 'holds a record of another form';
    if (record.ended) continue;
    if (record.lifetime.kind !== 'persistent') return `lists ${record.name}, whose work was cut off`;
    if (isRecord(record.ownSlot) && !isEmpty(record.ownSlot.namespace)) return `lists ${record.name}, whose messages are kept apart`;
    names.push(record.name);
  }
  return names;
}

// Host notes and clock rows that ask for no turn, so may end a record.
const asksNothing = (metadata: Json): boolean =>
  metadata.kind === 'clock' || ['session-start', 'restart', 'own-settings'].includes(metadata.hostNote as string);

type Row = ReturnType<ContextManager['getPresentedMessages']>[number];
const metadataOf = (row: Row): Json => isRecord(row.metadata) ? row.metadata : {};
const holds = (row: Row, type: string): boolean => row.content.some(block => block.type === type);

/** What a receipt says when routing is disabled: nothing was to be posted. The
 *  framework's exact words, which a note of anything else would add to. */
const keptInTranscript = new RegExp('^no channel — [1-9][0-9]* plain-speech segment\\(s\\) kept in the transcript ' +
  '\\(proseRouting=disabled — post to a channel only with an explicit send tool\\)$');

/** Whether a receipt accounts for all of a turn's plain speech: it reached
 *  channels, each part after the arrow being one, as `#label (name)` or a
 *  bare name, or it was only ever for the transcript. The framework puts
 *  anything held, unconfirmed, suppressed or kept private in the same line,
 *  in words, and names the drafts in the metadata. */
function accountsForSpeech(row: Row): boolean {
  const [block, ...rest] = row.content;
  const said = /^\[delivered\] plain speech → ([^\n]+)$/.exec(block?.type === 'text' ? block.text : '')?.[1];
  return !rest.length && said !== undefined && metadataOf(row).draftIds === undefined
    && (keptInTranscript.test(said) || said.split(' · ').every(part => /^(#.+ \(\S+\)|\S+)$/.test(part)));
}

/** The length of a reply as the framework routes it, which a failed one's
 *  row gives too. */
const speechLength = (row: Row): number =>
  row.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim().length;

/** What the framework stored of a reply that reached no channel: one it was
 *  to send to a channel may have been posted all the same, or is missed
 *  there; one that had no channel to go to was never on its way. */
const failedReply = (metadata: Json): 'to a channel' | 'nowhere' | undefined =>
  metadata.system !== true || metadata.kind !== 'discord-send-failed' ? undefined
    : metadata.channelId === '' && metadata.outcome !== 'unknown' ? 'nowhere' : 'to a channel';

/** Which silent heartbeat's turn of the resident's stored a row, if one did.
 *  The framework stamps the replies and tool results of such a turn with the
 *  resident's own name, and only if nothing but silent heartbeats woke it. It
 *  posts none of the turn's plain speech, so it writes no receipt either. */
function tickOf(row: Row, name: string): string | undefined {
  const stamp = silentHeartbeatOf(row.metadata);
  return stamp?.agentName === name ? JSON.stringify([stamp.serverId, stamp.eventId]) : undefined;
}

/** Whether a row is a receipt, or a failure, of a reply before it. */
const tellsOfReply = (metadata: Json): boolean =>
  metadata.system === true && (metadata.kind === 'delivery-receipt' || failedReply(metadata) !== undefined);

interface BeforeTicks {
  rows: Row[];
  /** The window's length when the last turn left started, 0 if none is on record. */
  startedAt: number;
  /** A row before this length is of an earlier turn than the last one left. */
  since: number;
  /** Whether any turn was taken away. */
  ticked: boolean;
}

/**
 * A resident's window as it was before the silent heartbeats at its end. Such
 * a turn answers nobody, so it settles nothing before it: input, a tool round
 * or a start that a Host was cut off in must look as it did without it.
 *
 * Only a finished one is taken away, with its own start. One that was itself
 * cut off stays, and so does a start that left no row: that can be a send
 * whose tool never answered. What others stored during the turn stays too.
 *
 * The framework keeps the last 20 starts, so after that many heartbeats only
 * the rows tell of the turn before them.
 */
function beforeTicks(all: Row[], name: string, starts: Array<() => number>, at: (row: Row) => number | undefined): BeforeTicks {
  const place = (row: Row) => at(row) ?? -1;
  const rows = [...all];
  const left = [...starts];
  let since: number | undefined;
  let ticked = false;
  for (;;) {
    const startedAt = left.at(-1)?.() ?? 0;
    let last = rows.length - 1;
    while (last >= 0 && (tellsOfReply(metadataOf(rows[last]!)) || asksNothing(metadataOf(rows[last]!)))) last--;
    const reply = rows[last];
    const tick = reply && tickOf(reply, name);
    if (!reply || !tick || reply.participant !== name || holds(reply, 'tool_use') || place(reply) < startedAt) {
      return { rows, startedAt, since: left.length ? startedAt : since ?? 0, ticked };
    }
    // Back to the turn's first row, then over the context its start stored.
    let first = last;
    for (let i = last - 1; i >= 0 && place(rows[i]!) >= startedAt; i--) {
      const of = tickOf(rows[i]!, name);
      if (of === tick) first = i; else if (of || rows[i]!.participant === name) break;
    }
    const itsContext = (row: Row) => storedInjectionMarkOf(row.metadata)?.agent === name;
    while (first > 0 && (itsContext(rows[first - 1]!) || asksNothing(metadataOf(rows[first - 1]!)))) first--;
    rows.push(...rows.splice(first).filter(row => tickOf(row, name) !== tick && !itsContext(row)));
    ticked = true;
    if (left.length && !rows.some(row => (row.participant === name || tickOf(row, name)) && place(row) >= startedAt)) {
      since = startedAt;
      left.pop();
    }
  }
}

/** What the store says of where its residents' plain speech could go. */
interface Routing {
  /** The framework had channels to route to, or a server that could add some. */
  channels: boolean;
  /** The resident named each destination itself, of which no row tells. */
  explicit: boolean;
}

/**
 * Whether the last turn on record for a resident is finished: it ends with
 * the resident's own words, and a row says what became of them, if there were
 * channels they could go to. What the turn was asked doesn't show that: a
 * turn at the console can speak to a channel. `rows` are its window's, in the
 * order its requests carry them: input that came during a turn stands after
 * that turn's reply there, though the record has it before. `starts` are that
 * window's lengths as its turns started, which also show a turn whose input an
 * earlier one had read.
 *
 * What a silent heartbeat's turn said was never to be posted, and it answers
 * nobody. So the last turn is the one before any such turns at the end.
 *
 * A resident can also stay silent on purpose; the record doesn't tell that
 * from a turn that was cut off, so it counts as unfinished.
 */
function lastTurn(all: Row[], name: string, starts: Array<() => number>, at: (row: Row) => number | undefined, routing: Routing, remarks: string[]): string | undefined {
  const { rows, startedAt, since, ticked } = beforeTicks(all, name, starts, at);
  const only = ticked ? `. ${name} has only spoken in silent heartbeats since` : '';
  const ends = ticked ? 'holds' : 'ends with';
  const uncertain = `holds a reply of ${name}'s that isn't confirmed to have reached its channel`;
  const finished = (row: Row) => row.participant === name && !holds(row, 'tool_use');
  let receipt = false;
  let nowhere = 0;
  // Takes in what a row says of a reply before it: whether that leaves the
  // reply settled, or undefined for a row that isn't about one.
  const settles = (row: Row): boolean | undefined => {
    const metadata = metadataOf(row);
    if (metadata.system === true && metadata.kind === 'delivery-receipt') return accountsForSpeech(row) && (receipt = true);
    const failed = failedReply(metadata);
    if (failed === 'nowhere') nowhere += Number(metadata.textLen);
    return failed ? failed === 'nowhere' : undefined;
  };
  let last = rows.length - 1;
  for (; last >= 0; last--) {
    const known = settles(rows[last]!);
    if (known === false) return uncertain;
    if (known === undefined && !asksNothing(metadataOf(rows[last]!))) break;
  }
  const reply = rows[last];
  if (reply && !finished(reply)) {
    if (reply.participant === name) return `${ends} a tool call of ${name}'s that has no result${only}`;
    return (holds(reply, 'tool_result') ? `${ends} a tool result that ${name} never went on from` : `${ends} input that ${name} never answered`) + only;
  }
  if (startedAt > 0 && !(reply && (at(reply) ?? -1) >= startedAt)) return `shows a turn of ${name}'s that started and has no reply${only}`;
  // The rest of that turn, and what it was asked, back to the reply before.
  let asked = routing.channels;
  for (let i = last - 1; i >= 0; i--) {
    const row = rows[i]!;
    const metadata = metadataOf(row);
    if (finished(row) && (at(row) ?? -1) < since) break;
    if (failedReply(metadata) === 'to a channel') return uncertain;
    if (metadata.system !== true && row.participant !== name && typeof metadata.channelId === 'string' && metadata.channelId) asked = true;
  }
  // A part that had no channel says nothing of the parts after it.
  if (reply && asked && !receipt && !(nowhere > 0 && nowhere === speechLength(reply))) {
    const why = `nothing in the store says which${routing.explicit ? ', as explicit routing records no delivery' : ''}`;
    const which = speechLength(reply) ? `${ends} a reply of ${name}'s that may or may not have reached a channel: ${why}`
      : `${ends} a reply of ${name}'s that has no words, and anything the same turn said before it may or may not have reached a channel: ${why}`;
    return `${which}${only}. Nothing was sent again. If it could have gone to a channel, look for it there; ` +
      'only a restored sessions.json selects this session';
  }
  if (nowhere) {
    const whose = `${name}'s last reply${ticked ? ' before a silent heartbeat' : ''}`;
    remarks.push(`${receipt ? `Part of ${whose}` : whose} had no channel to go to, and is only in the history.`);
  }
  return undefined;
}

/** The window lengths at which a resident's turns on record started. Each is
 *  read only when asked for: one of another form matters if it is the last. */
function turnStarts(copy: JsStore, states: Set<string>, name: string, branch: string): Array<() => number> {
  const tree = 'framework/turn-checkpoints/tree';
  const entry = states.has(tree) ? copy.treeGet(tree, name) : null;
  if (!entry) {
    const old = states.has('framework/turn-checkpoints') ? copy.getStateJson('framework/turn-checkpoints') : null;
    if (isRecord(old) && !isEmpty(old[name])) throw new Error(`the last turn of ${name}'s was recorded by an older release`);
    return [];
  }
  const kept: unknown = JSON.parse(copy.getBlob(entry.blobHash)?.toString() ?? 'null');
  if (!Array.isArray(kept)) throw new Error(`the turns of ${name}'s aren't a list`);
  return kept.map((start: unknown) => () => {
    if (!isRecord(start) || start.windowBranch !== branch || !Number.isSafeInteger(start.indexLengthBefore)) {
      throw new Error(`the last turn of ${name}'s has another form, or is on another branch`);
    }
    return start.indexLengthBefore as number;
  });
}

/** Plain speech the framework holds as a draft, which only its resident may
 *  send, or that may have been posted. It is kept in records that no state
 *  lists: a checkpoint of all drafts, then what became of each since. */
function openDrafts(copy: JsStore): string | undefined {
  const type = 'framework/prose-draft';
  const newest = (ids: string[]) => ids.map(BigInt).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const read = (id: bigint): Json => {
    const value: unknown = JSON.parse(Buffer.from(copy.getRecord(String(id))!.payload).toString('utf8'));
    if (!isRecord(value)) throw new Error('a record of another form');
    return value;
  };
  const checkpoint = newest(copy.getRecordIdsByType(`${type}/checkpoint`)).at(-1);
  const base = checkpoint === undefined ? undefined : read(checkpoint);
  const snapshot = base?.snapshot ?? { drafts: [] };
  if (!isRecord(snapshot) || !Array.isArray(snapshot.drafts)) throw new Error('a checkpoint of another form');
  // By attempt, whether it is known to have posted nothing.
  interface Kept { id: string; delivered: boolean; dismissed: boolean; risk: boolean; attempts: Map<unknown, boolean> }
  const drafts = new Map<string, Kept>();
  const key = (agent: unknown, id: unknown) => JSON.stringify([agent, id]);
  const outcome = (draft: Kept, attempt: unknown, result: unknown) => {
    const status = isRecord(result) ? result.status : undefined;
    if (status === 'delivered') draft.delivered = true;
    draft.attempts.set(attempt, status !== undefined && status !== 'unknown');
  };
  const add = (draft: unknown) => {
    if (!isRecord(draft) || typeof draft.id !== 'string') throw new Error('a draft of another form');
    const kept: Kept = { id: draft.id, delivered: false, dismissed: draft.dismissedAt !== undefined, risk: draft.inheritedRisk !== undefined, attempts: new Map() };
    for (const attempt of (draft.attempts ?? []) as Json[]) outcome(kept, attempt.attemptId, attempt.outcome);
    drafts.set(key(draft.agent, draft.id), kept);
  };
  snapshot.drafts.forEach(add);
  const through = BigInt((base?.through as string | undefined) ?? 0);
  for (const id of newest(copy.getRecordIdsByType(type))) {
    if (id <= through) continue;
    const entry = read(id);
    if (entry.op === 'held') { add(entry.draft); continue; }
    const draft = drafts.get(key(entry.agent, entry.id));
    if (entry.op === 'attempt') draft?.attempts.set(entry.attemptId, false);
    else if (entry.op === 'outcome') { if (draft) outcome(draft, entry.attemptId, entry.outcome); }
    else if (entry.op === 'dismissed') { if (draft) draft.dismissed = true; }
    else if (entry.op !== 'noticed') throw new Error('an entry of another form');
  }
  const open = [...drafts.values()].filter(draft => !draft.delivered
    && (!draft.dismissed || draft.risk || [...draft.attempts.values()].includes(false))).map(draft => draft.id);
  return open.length ? `hold speech that wasn't sent, or may have been (${open.join(', ')})` : undefined;
}

// States that hold no unfinished outside work, or whose work is checked
// below. Anything else that holds a value is unknown, unless the extension
// that keeps it is loaded and has looked at it (StoreCheck).
const known = [
  /^messages$/, /^workspace\//, /^mcpl\//,
  /^framework\/(state|dendrite|dendrite\/ended|deferred-writes|inference-log|process-log|tool-result-guard|conversation-router|turn-checkpoints(\/tree)?)$/,
  /^agents\/.+\/(window|context|thinking-binding|autobio:[a-z-]+|kvunified:[a-z-]+|windowed:anchor|compaction:state)$/i,
  // An ended subagent's own conversation: residentsOf refuses one that was cut off, and so does the module's record.
  /^subagent\/.+\/(messages|window|context|thinking-binding|windowed:anchor|compaction:state|autobio:[a-z-]+|kvunified:[a-z-]+)$/i,
  /^tune-out\/.+\/(stop-stamp|last-looks)$/,
  /^modules\/(about|history|lessons|settings|subagent|subscription-gc|time|toolsets|tui|workspace)\/state$/,
];

/** What the store, by its open copy, and its recovery files say of work left
 *  unfinished, and whether it is the configured agent's. */
async function inTheStore(copy: JsStore, recovery: string, configured: string, checks: readonly StoreCheck[],
  blockers: string[], remarks: string[]): Promise<void> {
  const states = new Set(copy.listStates().map(state => state.id));
  const state = (id: string): unknown => states.has(id) ? copy.getStateJson(id) : null;
  const looked = new Set<string>();
  for (const check of checks) {
    settled("an extension's record", blockers, () => {
      const { covers, unsettled } = check({
        namespace: residentContextOptions(configured).namespace!, ids: [...states], sequence: copy.currentSequence(), read: state,
        records: type => copy.getRecords(copy.getRecordIdsByType(type)),
      });
      for (const id of covers) looked.add(id);
      blockers.push(...unsettled);
      return undefined;
    });
  }
  for (const id of states) {
    if (!looked.has(id) && !known.some(pattern => pattern.test(id)) && !isEmpty(state(id))) {
      blockers.push(`the state ${id} isn't one this check can read`);
    }
  }

  const files = entryAt(recovery) ? fs.readdirSync(recovery).sort() : [];
  const file = (name: string) => files.includes(name) ? readJson(join(recovery, name)) : undefined;
  for (const name of files) {
    if (!['dendrite-registry.json', 'dendrite-ended.json', 'host-mode.json'].includes(name)) {
      blockers.push(`the recovery file ${name} may hold work left to do`);
    }
  }
  settled('the recovery file dendrite-ended.json', blockers, () => {
    const ended = file('dendrite-ended.json');
    return ended === undefined || (isRecord(ended) && Array.isArray(ended.ended)) ? undefined : "isn't a list of ended agents";
  });
  settled('the host mode', blockers, () => {
    const kept = state('framework/state');
    if (!isEmpty(kept) && !isRecord(kept)) return "isn't known";
    const modes = [file('host-mode.json'), isRecord(kept) ? kept.hostMode : undefined].filter(mode => mode !== undefined);
    return modes.every(mode => isRecord(mode) && mode.quiesced === false) ? undefined : "is quiesced, or isn't known";
  });
  settled('the queue of deferred writes', blockers, () => isEmpty(state('framework/deferred-writes')) ? undefined : "isn't empty");
  settled('the record of coalesced pushes', blockers, () => {
    const table = state('mcpl/coalescing');
    const none = isEmpty(table) || (isRecord(table) && isEmpty(table.subjects));
    return none && isEmpty(state('mcpl/coalescing-journal')) ? undefined : 'may hold some that are undelivered';
  });
  settled('the record of channels', blockers, () => {
    const latest = new Map<string, unknown>();
    for (const event of (state('mcpl/channel-lifecycle') ?? []) as unknown[]) {
      if (isRecord(event) && event.kind === 'desired-state') latest.set(JSON.stringify([event.serverId, event.channelId]), event.desired);
    }
    return [...latest.values()].includes('tuned-out') ? 'holds a tune-out, whose backlog a start can release' : undefined;
  });
  // A hold on record is refused above. The stamp also names turns that a stop left owed.
  settled('the record of tuned-out channels', blockers, () => [...states].filter(id => /^tune-out\/.+\/stop-stamp$/.test(id)).map(state)
    .every(stamp => isEmpty(stamp) || (isRecord(stamp) && stamp.v === 1 && isEmpty(stamp.wakesOwed))) ? undefined : 'may name a turn that was asked for and not begun');
  settled('the record of subagents', blockers, () => {
    const kept = state('modules/subagent/state');
    if (isEmpty(kept) || (isRecord(kept) && kept.agents === undefined)) return undefined;
    if (!isRecord(kept) || !isRecord(kept.agents)) return "isn't one this check can read";
    return Object.values(kept.agents).some(agent => !isRecord(agent) || agent.status === 'running') ? 'lists one that was cut off' : undefined;
  });

  let residents: string[] = [];
  settled('the agent registry', blockers, () => {
    const found = residentsOf(file('dendrite-registry.json') ?? state('framework/dendrite'));
    if (typeof found === 'string') return found;
    residents = found;
    return found.includes(configured) ? undefined : `doesn't list ${configured}, the agent this Host runs`;
  });
  settled("the framework's drafts", blockers, () => openDrafts(copy));
  // The framework makes this state as it makes its channel registry, before
  // any channel is known. The mode is the last one it told a resident of.
  const channels = states.has('mcpl/channel-lifecycle');
  const kept = state('framework/state');
  const modes = isRecord(kept) && isRecord(kept.proseRoutingPrimed) ? kept.proseRoutingPrimed : {};
  for (const name of residents) {
    let why: string | undefined;
    try {
      const manager = await ContextManager.open({ store: copy, ...residentContextOptions(name) });
      try {
        // Without a written window, the probe has already said that what the
        // resident was shown isn't known.
        if (manager.windowMode() === 'presented') {
          const rows = manager.getPresentedMessages();
          why = lastTurn(rows, name, turnStarts(copy, states, name, manager.currentBranch().name), row => manager.ordinalOf(row.id),
            { channels, explicit: modes[name] === 'explicit' }, remarks);
        }
      } finally { manager.close(); }
    } catch (error) { why = `can't be read (${messageOf(error)})`; }
    if (why) blockers.push(`the history ${why}`);
  }
}

function whyNot(found: SoleStoreProbe): string {
  switch (found.kind) {
    case 'complete': return '';
    case 'empty':
    case 'blobs-only': return `the store ${found.id} holds no history, which doesn't show whether any was lost`;
    case 'incomplete': return `the store ${found.id} lacks ${found.missing.join(', ')}`;
    case 'recovered': return `the store ${found.id} isn't whole: Chronicle's first open of a copy changed ${found.changed.join(', ') || 'nothing, but reported a recovery'}`;
    case 'damaged': return `the store ${found.id} is damaged (${found.reason})`;
    default: return found.reason;
  }
}

export interface ReselectOptions {
  /** The committed release, while this one runs only on its trial. */
  trialOver: string | null;
  /** The agent this Host runs, given the name in an import's sidecar. */
  agentName(sidecar?: string): string;
  /** The loaded extensions' own looks at what they keep in a store. */
  storeChecks?: readonly StoreCheck[];
  say(line: string): void;
  /** The memory made for the session (SessionMemory.madeFor), which its new entry names again. */
  memory?: string;
  /** Where the private copy goes; the system's temporary directory by default. */
  scratch?: string;
}

export interface CheckedStore {
  found: SoleStoreProbe & { kind: 'complete' };
  /** What the operator should know of a store that can be selected. */
  remarks: string[];
}

const blocked = (data: string, why: string): never => refuse(`sessions.json is missing from ${data}, and no session was selected: ${why}. ` +
  'Nothing was changed there. Stop anything that uses that directory and restore sessions.json, or settle what this names');

/** The one store of a data directory whose sessions.json is missing, or undefined where a start decides otherwise. */
export function soleStoreOf(data: string): string | undefined {
  const dir = join(data, 'sessions');
  if (entryAt(join(data, 'sessions.json')) || entryAt(join(data, 'store')) || !entryAt(dir)?.isDirectory()) return undefined;
  const stores = fs.readdirSync(dir).filter(name => STORE_ID.test(name));
  return stores.length === 1 ? stores[0] : undefined;
}

/**
 * Whether a start would select the sole store of a data directory whose
 * sessions.json is missing. Writes nothing there.
 *
 * @returns The store, or null when there is an index, or no store under
 *   sessions/ to select: startSession then decides, as before.
 * @throws StartRefusal naming what stops it.
 */
export async function checkSoleStore(data: string, options: ReselectOptions): Promise<CheckedStore | null> {
  const dir = join(data, 'sessions');
  if (entryAt(join(data, 'sessions.json')) || entryAt(join(data, 'store')) || !entryAt(dir)?.isDirectory()) return null;
  const stores = fs.readdirSync(dir).filter(name => STORE_ID.test(name));
  if (!stores.length) return null;
  if (stores.length > 1) blocked(data, `${dir} holds more than one store (${stores.join(', ')}), and nothing says which was in use`);
  if (options.trialOver !== null) blocked(data, `this release is on trial over ${options.trialOver}; start that release first`);

  const scratch = options.scratch ?? tmpdir();
  options.say(`sessions.json is missing from ${data}. Checking the one store there, ${stores[0]}, on a private copy in ${scratch}.`);
  const manager = new SessionManager(data);
  const blockers: string[] = [];
  const remarks: string[] = [];
  let found: SoleStoreProbe;
  try {
    found = await probeSoleStore(data, {
      writer: 'stopped', scratch,
      inspect: async (copy, id) => {
        besideTheStore(data, blockers);
        await inTheStore(copy, join(dir, id, 'recovery'), options.agentName(manager.getImportSource(id)?.agentName),
          options.storeChecks ?? [], blockers, remarks);
      },
    });
  } catch (error) {
    return blocked(data, `the store ${stores[0]} couldn't be checked (${messageOf(error)}); TMPDIR names where its copy goes`);
  }
  if (found.kind !== 'complete') return blocked(data, whyNot(found));
  const { id, pending } = found;
  if (pending.unpresented === null) blockers.push("it isn't known whether the store holds input that no resident was shown");
  else if (pending.unpresented) blockers.push(`the store holds ${pending.unpresented} row(s) of input that no resident was shown`);
  for (const name of found.indexRemnants ?? []) {
    // Only an interrupted save's own files. They are never read or removed.
    const info = entryAt(join(data, name));
    if (!/^sessions\.json\.[a-f0-9]{32}\.(tmp|probe)$/.test(name) || !info?.isFile() || info.nlink !== 1) {
      blockers.push(`${join(data, name)} may be a copy of the missing index`);
    }
  }
  if (blockers.length) blocked(data, `the store ${id} is whole, but ${blockers.join('; ')}`);
  return { found, remarks };
}

/**
 * Select the sole store of a data directory whose sessions.json is missing.
 *
 * @returns The notice for the operator, or null as checkSoleStore() does.
 * @throws StartRefusal naming what stops it, with nothing changed.
 */
export async function reselectSoleStore(data: string, options: ReselectOptions): Promise<string | null> {
  const checked = await checkSoleStore(data, options);
  if (!checked) return null;
  const { found, remarks } = checked;
  const { id } = found;
  const manager = new SessionManager(data);
  const changed = actIfUnchanged(found, () => {
    const index = manager.load();
    const now = new Date().toISOString();
    index.activeSessionId = id;
    index.sessions[id] = { id, name: `Session ${id}`, manuallyNamed: false, lastAccessedAt: now, reselectedAt: now,
      ...(options.memory !== undefined ? { memory: options.memory } : {}) };
    manager.save(index);
  });
  if (changed !== null) blocked(data, changed);

  const notice = [`sessions.json was missing from ${data}. The only session store there, ${id} (branch ${found.branch}, ` +
    `${found.messages} messages), was selected again, and a new sessions.json lists it. The session's old name and creation ` +
    'time are unknown, as is whether there were other sessions or a later one. No earlier work was run again.', ...remarks,
    'If the old sessions.json or another store turns up, stop the Host before you put it back.'].join(' ');
  options.say(notice);
  return notice;
}
