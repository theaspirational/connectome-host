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
 * before it has opened anything there.
 */
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audienceOf, residentContextOptions } from '@animalabs/agent-framework';
import type { JsStore } from '@animalabs/chronicle';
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

/** Whether the last thing on record for a resident is its own finished turn.
 *  A resident can also stay silent on purpose; the record doesn't tell that
 *  from a turn that was cut off, so it counts as unfinished. */
function lastTurn(rows: unknown[], name: string): string | undefined {
  const sees = residentContextOptions(name).viewFilter!;
  for (const row of [...rows].reverse()) {
    if (!isRecord(row) || typeof row.participant !== 'string' || !Array.isArray(row.content)) return 'holds a row of another form';
    if (!sees(row as unknown as Parameters<typeof sees>[0])) continue;
    const stamp = audienceOf(row.metadata as Parameters<typeof audienceOf>[0]);
    const own = row.participant === name;
    if (!own && stamp && stamp.ownRowOf !== name && !stamp.audience.includes(name)) continue;
    if (asksNothing(isRecord(row.metadata) ? row.metadata : {})) continue;
    const has = (type: string) => (row.content as unknown[]).some(block => isRecord(block) && block.type === type);
    if (own) return has('tool_use') ? `ends with a tool call of ${name}'s that has no result` : undefined;
    return has('tool_result') ? `ends with a tool result that ${name} never went on from` : `ends with input that ${name} never answered`;
  }
  return undefined;
}

// States that hold no unfinished outside work, or whose work is checked
// below. Anything else that holds a value, such as an extension's, is unknown.
const known = [
  /^messages$/, /^workspace\//, /^mcpl\//,
  /^framework\/(state|dendrite|dendrite\/ended|deferred-writes|inference-log|process-log|tool-result-guard|conversation-router|turn-checkpoints(\/tree)?)$/,
  /^agents\/.+\/(window|context|thinking-binding|autobio:[a-z-]+|kvunified:[a-z-]+|windowed:anchor|compaction:state)$/i,
  /^modules\/(about|history|lessons|settings|subagent|subscription-gc|time|toolsets|tui|workspace)\/state$/,
];

/** What the store, by its open copy, and its recovery files say of work left
 *  unfinished, and whether it is the configured agent's. */
function inTheStore(copy: JsStore, recovery: string, configured: string, blockers: string[]): void {
  const states = new Set(copy.listStates().map(state => state.id));
  const state = (id: string): unknown => states.has(id) ? copy.getStateJson(id) : null;
  for (const id of states) {
    if (!known.some(pattern => pattern.test(id)) && !isEmpty(state(id))) blockers.push(`the state ${id} isn't one this check can read`);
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
  settled('the history', blockers, () => {
    const rows = state('messages') ?? [];
    if (!Array.isArray(rows)) return "isn't a list of messages";
    for (const name of residents) {
      const why = lastTurn(rows, name);
      if (why) return why;
    }
    return undefined;
  });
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
  say(line: string): void;
  /** Where the private copy goes; the system's temporary directory by default. */
  scratch?: string;
}

/**
 * Select the sole store of a data directory whose sessions.json is missing.
 *
 * @returns The notice for the operator, or null when there is an index, or no
 *   store under sessions/ to select: startSession then decides, as before.
 * @throws StartRefusal naming what stops it, with nothing changed.
 */
export async function reselectSoleStore(data: string, options: ReselectOptions): Promise<string | null> {
  const dir = join(data, 'sessions');
  if (entryAt(join(data, 'sessions.json')) || entryAt(join(data, 'store')) || !entryAt(dir)?.isDirectory()) return null;
  const stores = fs.readdirSync(dir).filter(name => STORE_ID.test(name));
  if (!stores.length) return null;
  const blocked = (why: string): never => refuse(`sessions.json is missing from ${data}, and no session was selected: ${why}. ` +
    'Nothing was changed there. Stop anything that uses that directory and restore sessions.json, or settle what this names');
  if (stores.length > 1) blocked(`${dir} holds more than one store (${stores.join(', ')}), and nothing says which was in use`);
  if (options.trialOver !== null) blocked(`this release is on trial over ${options.trialOver}; start that release first`);

  const scratch = options.scratch ?? tmpdir();
  options.say(`sessions.json is missing from ${data}. Checking the one store there, ${stores[0]}, on a private copy in ${scratch}.`);
  const manager = new SessionManager(data);
  const blockers: string[] = [];
  let found: SoleStoreProbe;
  try {
    found = await probeSoleStore(data, {
      writer: 'stopped', scratch,
      inspect: (copy, id) => {
        besideTheStore(data, blockers);
        inTheStore(copy, join(dir, id, 'recovery'), options.agentName(manager.getImportSource(id)?.agentName), blockers);
      },
    });
  } catch (error) {
    return blocked(`the store ${stores[0]} couldn't be checked (${messageOf(error)}); TMPDIR names where its copy goes`);
  }
  if (found.kind !== 'complete') return blocked(whyNot(found));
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
  if (blockers.length) blocked(`the store ${id} is whole, but ${blockers.join('; ')}`);

  const changed = actIfUnchanged(found, () => {
    const index = manager.load();
    const now = new Date().toISOString();
    index.activeSessionId = id;
    index.sessions[id] = { id, name: `Session ${id}`, manuallyNamed: false, lastAccessedAt: now, reselectedAt: now };
    manager.save(index);
  });
  if (changed !== null) blocked(changed);

  const notice = `sessions.json was missing from ${data}. The only session store there, ${id} (branch ${found.branch}, ` +
    `${found.messages} messages), was selected again, and a new sessions.json lists it. The session's old name and creation ` +
    'time are unknown, as is whether there were other sessions or a later one. No earlier work was run again. If the old ' +
    'sessions.json or another store turns up, stop the Host before you put it back.';
  options.say(notice);
  return notice;
}
