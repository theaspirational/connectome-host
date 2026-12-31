/**
 * Inspect and release one keyed L1 compression-quarantine record on the
 * strategy an agent has loaded, through context-manager's own keyed
 * capability, as `connectome quarantine` asks it on the host's quarantine
 * socket (docs/fleet-protocol.md §1.1).
 *
 * The strategy stays the only writer. A release is context-manager's
 * compare-and-clear: it clears only the generation it is given, and only
 * while the load the binding names is the strategy's current one; otherwise it
 * answers `stale` or `not-held` and changes nothing. That binding names a
 * load, not an agent, so the host first checks that the strategy is the named
 * agent's alone and reads that agent's namespace. It keeps no selection or
 * receipt of its own, and never retries: a release that throws may have
 * written, and is answered `uncertain`; reading the key again says whether
 * that generation is still held.
 *
 * The same strategy keeps a quarantine of its own for merges it gave up on.
 * `inspect-merges` lists those records' metadata, never a summary's text, and
 * `clear-merges` clears one by its key, or all of them, through its
 * clearMergeQuarantine. A merge record has no generation, so its key is all a
 * clear compares.
 *
 * The socket is its own, beside ipc.sock: an operator's request never takes
 * over the interactive client, its subscription or the boot replay.
 */
import { isKeyedCompressionQuarantineStrategy, type CompressionQuarantineBinding } from '@animalabs/context-manager';
import { createServer, type Server, type Socket } from 'node:net';
import type { AppContext } from './index.js';
import { refusedWhileSwitchQuiesced, refusedWhileSwitching, trackOperatorWork } from './session-switch.js';
import { STOPPED_READING_MS, watchForStall } from './client-stall.js';
import { listenPrivately } from './private-socket.js';

export type QuarantineRequest =
  | { op: 'inspect'; agent: string; key?: string; limit?: number }
  | {
    op: 'release'; agent: string; key: string; expectedGeneration: string;
    expectedBinding: CompressionQuarantineBinding;
  }
  | { op: 'inspect-merges'; agent: string; key?: string }
  | ({ op: 'clear-merges'; agent: string } & ({ key: string } | { all: true }));

/** context-manager's own answer, or the host's `refused`, `failed` or `uncertain`. */
export type QuarantineAnswer = Record<string, unknown> & { status: string };

type QuarantineApp = Pick<AppContext, 'framework' | 'stopping' | 'switching'>;

const inFlight = new WeakMap<object, Set<Promise<void>>>();

/** Resolves once every release under way on `app` has answered, or null when none is. The host's stop sets
 *  `stopping` first, which refuses any new release, and then waits on this before it stops the framework. */
export function releasesSettled(app: object): Promise<void> | null {
  const releasing = inFlight.get(app);
  return releasing && releasing.size > 0 ? Promise.all(releasing).then(() => {}) : null;
}

/** How long the host's stop waits for a release under way to answer before it stops the framework anyway. */
export const RELEASE_STOP_WAIT_MS = 10_000;

/** Waits up to `ms` for every release under way on `app` to answer: `settled` when they all did (or none was under
 *  way), `timed-out` when one hadn't by then. A release that outlasts it is left running; nothing cancels it. */
export async function releasesSettledWithin(app: object, ms: number): Promise<'settled' | 'timed-out'> {
  const releasing = releasesSettled(app);
  if (releasing === null) return 'settled';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timed-out'>((resolve) => { timer = setTimeout(() => resolve('timed-out'), ms); });
  try {
    return await Promise.race([releasing.then(() => 'settled' as const), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** What context-manager's autobiographical strategies offer for the merges they gave up on; it exports no type for it. */
interface MergeQuarantineStrategy {
  getMergeQuarantineStatus(): { records: ReadonlyArray<Record<string, unknown> & { key: string }> };
  clearMergeQuarantine(key?: string): void;
}

function keepsMergeQuarantine(strategy: unknown): strategy is MergeQuarantineStrategy {
  const candidate = strategy as Partial<MergeQuarantineStrategy> | null;
  return typeof candidate?.getMergeQuarantineStatus === 'function' && typeof candidate.clearMergeQuarantine === 'function';
}

const OPS = ['inspect', 'release', 'inspect-merges', 'clear-merges'] as const;

export async function answerQuarantineRequest(
  app: QuarantineApp, request: unknown, log: (line: string) => void = () => {},
): Promise<QuarantineAnswer> {
  const asked = typeof request === 'object' && request !== null ? request as Partial<Record<string, unknown>> : {};
  const op = OPS.find((each) => each === asked.op);
  if (op === undefined) return { status: 'refused', reason: `op must be one of ${OPS.join(', ')}` };
  if (typeof asked.agent !== 'string' || asked.agent === '') return { status: 'refused', reason: 'agent must be named' };
  const name = asked.agent;
  const reads = op === 'inspect' || op === 'inspect-merges';
  const ofMerges = op === 'inspect-merges' || op === 'clear-merges';
  let write: () => Promise<QuarantineAnswer>;
  try {
    // The named agent only: never the recipe's agent in its place.
    const agent = app.framework.getAgent(name);
    if (agent === null) return { status: 'refused', reason: `no agent named ${JSON.stringify(name)} is loaded` };
    const manager = agent.getContextManager();
    const loaded: unknown = manager.getStrategy();
    const keyed = isKeyedCompressionQuarantineStrategy(loaded) ? loaded : null;
    const merging = keepsMergeQuarantine(loaded) ? loaded : null;
    if ((ofMerges ? merging : keyed) === null) {
      return { status: 'refused', reason: `${name}'s strategy keeps no ${ofMerges ? 'merge' : 'keyed compression'} quarantine` };
    }
    // context-manager's binding names a load, not an agent: a strategy another agent's manager also holds reads
    // whichever namespace initialized it last, so it can't be told to be this agent's.
    const namespace = app.framework.getAgentRecord(name)?.namespace;
    const shared = app.framework.getAllAgents().some((other) => other !== agent &&
      (other.getContextManager() === manager || other.getContextManager().getStrategy() === loaded));
    if (shared || typeof namespace !== 'string') {
      return {
        status: 'refused',
        reason: shared
          ? `${name}'s strategy is also another agent's, so whose quarantine it reads can't be told. Nothing was asked of it.`
          : `${name} has no namespace of its own, so whose quarantine its strategy reads can't be told. Nothing was asked of it.`,
      };
    }
    const elsewhere = (binding: unknown): string | null => {
      const read = (binding as { namespace?: unknown } | null)?.namespace;
      return typeof read === 'string' && read !== namespace
        ? `${name}'s strategy reads ${JSON.stringify(read)}, not ${name}'s namespace ${JSON.stringify(namespace)}. ` +
          (reads ? 'Its records aren\'t shown.' : `Nothing was ${ofMerges ? 'cleared' : 'released'}.`)
        : null;
    };
    if (ofMerges) {
      const unmet = mergeSelectionProblem(op, asked);
      if (unmet !== null) return { status: 'invalidSelection', reason: unmet };
      // A merge status names no load, and one read with no branch loaded says 0: the keyed read tells both.
      const load = keyed?.inspectCompressionRefusalQuarantine({ limit: 1 });
      if (load?.status === 'branchUnavailable') return { status: 'branchUnavailable' };
      const foreign = load?.status === 'ok' ? elsewhere(load.binding) : null;
      if (foreign !== null) return { status: 'refused', reason: foreign };
      if (op === 'inspect-merges') return inspectMerges(merging!, asked.key as string | undefined);
      write = async () => clearMerges(merging!, asked.key as string | undefined, () => manager.sync());
    } else if (op === 'inspect') {
      // context-manager checks the key and limit, and answers invalidSelection for either.
      const view = keyed!.inspectCompressionRefusalQuarantine({
        ...(asked.key === undefined ? {} : { key: asked.key as string }),
        ...(asked.limit === undefined ? {} : { limit: asked.limit as number }),
      });
      const foreign = view.status === 'ok' ? elsewhere(view.binding) : null;
      return foreign === null ? view : { status: 'refused', reason: foreign };
    } else {
      // A binding whose namespace isn't a string is context-manager's to answer invalidSelection.
      const foreign = elsewhere(asked.expectedBinding);
      if (foreign !== null) return { status: 'refused', reason: foreign };
      // context-manager checks the key, generation and binding, and answers invalidSelection for any of them.
      write = async () => keyed!.releaseCompressionRefusalQuarantine({
        key: asked.key as string,
        expectedGeneration: asked.expectedGeneration as string,
        expectedBinding: asked.expectedBinding as CompressionQuarantineBinding,
      });
    }
  } catch (error) {
    // A read writes nothing, so this is no uncertainty: still, its text stays in the log.
    log(`${name}'s quarantine ${op} failed before any ${ofMerges ? 'clear' : 'release'}: ${error instanceof Error ? error.message : String(error)}`);
    return {
      status: 'failed',
      reason: `${name}'s strategy couldn't be read; the host's log says why. Nothing was ${ofMerges ? 'cleared' : 'released'}.`,
    };
  }
  const work = ofMerges ? 'merge quarantine clear' : 'quarantine release';
  const what = `${name}'s ${work}`;
  const refused = app.stopping ? `${what} refused: the host is stopping. Nothing changed.`
    : refusedWhileSwitching(app, what) ?? refusedWhileSwitchQuiesced(app, what);
  if (refused !== null) return { status: 'refused', reason: refused };
  // Counted as an operator's work that changes the session, from before the strategy is called until it answers:
  // a session switch is held off, and a stop waits for it (releasesSettled).
  let start!: (release: Promise<QuarantineAnswer>) => void;
  const tracked = trackOperatorWork(app, `${work} ${name}`,
    new Promise<QuarantineAnswer>((resolve) => { start = resolve; }));
  const settled = tracked.then(() => {}, () => {});
  const releasing = inFlight.get(app) ?? new Set<Promise<void>>();
  inFlight.set(app, releasing);
  releasing.add(settled);
  void settled.then(() => releasing.delete(settled));
  start(write());
  try {
    return await tracked;
  } catch (error) {
    // Its text can name the store's paths: the host's log keeps it, the answer doesn't.
    log(`${what} failed after it may have written: ${error instanceof Error ? error.message : String(error)}`);
    return {
      status: 'uncertain',
      reason: ofMerges
        ? 'the clear failed after it may have written, so whether those merges are still held is unknown: ' +
          'inspecting them again says. Nothing was retried.'
        : 'the release failed after it may have written, so whether that generation is still held is unknown: ' +
          'reading its key again says. Nothing was retried.',
    };
  }
}

/** Why a merge request's selection isn't one, or null. A clear without a key would be context-manager's clear of
 *  every record, so all of them takes `all: true`; its log shows a key's first 12 characters, which are no key. */
function mergeSelectionProblem(op: string, asked: Partial<Record<string, unknown>>): string | null {
  const { key, all } = asked;
  if (key !== undefined && !(typeof key === 'string' && /^[a-f0-9]{64}$/.test(key))) {
    return 'key must be a merge record\'s whole key, 64 hex characters';
  }
  if (op === 'clear-merges' && (key === undefined ? all !== true : all !== undefined)) {
    return 'name one key, or all: true for every merge record';
  }
  return null;
}

/** The records' metadata, field by field, so that a field context-manager may add to a record, such as text, isn't shown. */
function inspectMerges(strategy: MergeQuarantineStrategy, key: string | undefined): QuarantineAnswer {
  const { records } = strategy.getMergeQuarantineStatus();
  return {
    status: 'ok',
    records: records.filter((record) => key === undefined || record.key === key).map((record) => ({
      key: record.key, level: record.level, sourceIds: record.sourceIds, attempts: record.attempts,
      lastOutcome: record.lastOutcome, lastStopReason: record.lastStopReason ?? null,
      lastErrorType: record.lastErrorType ?? null, lastRefusalCategory: record.lastRefusalCategory ?? null,
      lastRequestHash: record.lastRequestHash ?? null, quarantinedAt: record.quarantinedAt,
    })),
    totalRecords: records.length,
  };
}

/** Clears the record with `key`, or every one, and answers which: clearMergeQuarantine itself returns nothing, and
 *  leaves its write unsynced. As context-manager's own release does, it answers only what is synced and reads back. */
function clearMerges(strategy: MergeQuarantineStrategy, key: string | undefined, sync: () => void): QuarantineAnswer {
  const keys = strategy.getMergeQuarantineStatus().records.map((record) => record.key)
    .filter((held) => key === undefined || held === key);
  if (keys.length === 0) return { status: 'not-held' };
  strategy.clearMergeQuarantine(key);
  sync();
  const { records } = strategy.getMergeQuarantineStatus();
  if (records.some((record) => keys.includes(record.key))) throw new Error('a record is still held after its clear');
  return { status: 'cleared', keys, remainingRecords: records.length };
}

const MAX_LINE_BYTES = 65_536;

/**
 * Answers `quarantine-request`s on a socket of their own, so an operator's
 * connection is never the interactive client: it takes no client's place,
 * changes no subscription and hears none of the boot replay or live events.
 * Each connection hears `lifecycle: ready` and then only the answers to its
 * own requests. A line over 64 KiB closes its connection.
 *
 * Only its owner can connect: the socket is bound in a private directory
 * beside `socketPath`, made 0600 there, and hard-linked into place, which
 * never replaces what is at the path. A leftover socket nothing listens on is
 * unlinked; a live one, or anything that isn't a socket, is left as it is, and
 * the host runs without this socket and says why in the log. Shutdown unlinks
 * the path only while it is still the socket this host made. Nothing waits for
 * it to listen; what it returns closes it.
 */
export function serveQuarantineRequests(
  app: QuarantineApp, socketPath: string, ready: { pid: number; recipe: string },
  log: (line: string) => void, stoppedReadingMs = STOPPED_READING_MS,
): () => void {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', (error) => log(`quarantine socket error: ${String(error)}`));
    const stalled = watchForStall(socket, stoppedReadingMs, () => socket.destroy());
    const reply = (event: Record<string, unknown>): void => {
      if (socket.destroyed || socket.writableEnded) return;
      if (!socket.write(JSON.stringify({ ...event, ts: Date.now() }) + '\n')) stalled();
    };
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const raw = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (Buffer.byteLength(raw) > MAX_LINE_BYTES) {
          log('quarantine socket: a line over 64 KiB closed its connection');
          socket.destroy();
          return;
        }
        const line = raw.trim();
        if (!line) continue;
        let cmd: { type?: unknown; request?: unknown; corrId?: unknown };
        try {
          cmd = JSON.parse(line) as typeof cmd;
        } catch {
          log('quarantine socket: malformed JSON line dropped');
          continue;
        }
        if (typeof cmd?.corrId !== 'string') {
          log('quarantine socket: a line without a corrId dropped');
          continue;
        }
        const corrId = cmd.corrId;
        if (cmd.type !== 'quarantine-request') {
          reply({ type: 'quarantine-response', corrId, status: 'refused', reason: 'this socket takes quarantine-request only' });
          continue;
        }
        void answerQuarantineRequest(app, cmd.request, log).then(
          (answer) => reply({ ...answer, type: 'quarantine-response', corrId }),
          (error: unknown) => {
            log(`quarantine request failed: ${String(error)}`);
            reply({ type: 'quarantine-response', corrId, status: 'uncertain', reason: 'the host failed while answering; nothing was retried' });
          },
        );
      }
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
        log('quarantine socket: a line over 64 KiB closed its connection');
        socket.destroy();
      }
    });
    reply({ type: 'lifecycle', phase: 'ready', ...ready });
  });

  const stopListening = listenPrivately(server, socketPath,
    { socket: 'quarantine socket', client: 'connectome quarantine', scratchPrefix: '.q-' }, log);
  return () => {
    for (const socket of sockets) socket.destroy();
    stopListening();
  };
}
