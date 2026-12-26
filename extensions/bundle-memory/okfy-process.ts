/**
 * OKFy as a process that is there only while something is asked of it. The first call starts it, further calls find it
 * warm, and after `idleMs` with nothing asked it is ended. Nothing depends on it living: one that was killed is noticed
 * and the next call starts another, and a read that it took with it is asked once more.
 *
 * A start costs about half a second, and the first answer as much again (Python's imports), so the reads of one turn or
 * of one Review step share a process.
 */
import { McplRequestError, McplServerConnection, McplUnreapedLaunchError, type McplServerConfig } from '@animalabs/agent-framework';

/** Longer than a model takes between two reads of one turn. */
export const OKFY_IDLE_MS = 30_000;

type CallResult = Awaited<ReturnType<McplServerConnection['sendToolsCall']>>;
interface Running {
  connection: McplServerConnection;
  /** What it has not answered yet: all of it, and the calls that are not reads. */
  asked: number; calls: number;
  /** Such a call was given up without an answer: the process may still be at work on it, and is left to end it until `close`. */
  unsettled: boolean;
}

/** A read got no answer, or any call was not sent. Nothing was changed by it. */
export class OkfyNoAnswerError extends Error {}

/** A start that lasted this long hung, and is not tried a second time for the same call. */
const START_AGAIN_MS = 10_000;

export interface OkfyProcessOwner {
  /** Ahead of each start. Throws an OkfyNoAnswerError where there is to be none. */
  starting?(): void;
  /** A process that nothing was asked of yet. */
  started?(connection: McplServerConnection): void;
  /** It holds what a new process would not have (an open plan): not ended for being idle. */
  needed?(): boolean;
  /** It ended by itself, or a call that is not a read got no answer from it. */
  failed?(): void;
}

export class OkfyProcess {
  private current: Running | null = null;
  private starting: Promise<Running> | null = null;
  private idle: ReturnType<typeof setTimeout> | undefined;
  /** Every process whose exit the framework has not confirmed. */
  private readonly unreaped = new Set<Pick<McplServerConnection, 'close'>>();
  private readonly closed = new AbortController();

  constructor(private readonly config: McplServerConfig, private readonly owner: OkfyProcessOwner = {},
    private readonly idleMs = OKFY_IDLE_MS) {}

  /** A call that changes nothing. */
  read(tool: string, input: Record<string, unknown>): Promise<CallResult> {
    // Lone halves of a surrogate pair become U+FFFD: OKFy drops a request that has one, and never answers it.
    const whole = JSON.parse(JSON.stringify(input, (_, value) => typeof value === 'string' ? value.replace(/\p{Surrogate}/gu, '\uFFFD') : value)) as typeof input;
    return this.repeatable(connection => connection.sendToolsCall(tool, whole));
  }

  tools(): Promise<unknown> {
    return this.repeatable(async connection => (await connection.sendToolsList()).tools);
  }

  /** Any other call: sent once, whatever becomes of it. */
  async call(tool: string, input: Record<string, unknown>): Promise<CallResult> {
    // What the call is about went with the process that held it.
    if (this.owner.needed?.() && !this.current?.connection.isConnected) throw new OkfyNoAnswerError('OKFy stopped');
    const running = await this.running();
    running.calls++;
    try {
      return await this.ask(running, connection => connection.sendToolsCall(tool, input));
    } catch (err) {
      running.unsettled = true;
      this.owner.failed?.();
      throw err;
    } finally {
      running.calls--;
    }
  }

  /** End it, and start none again. Resolves once every process this one started is confirmed exited; rejects otherwise, and may be asked again. */
  async close(): Promise<void> {
    this.closed.abort();
    clearTimeout(this.idle);
    this.current = null;
    await this.starting?.catch(() => {});
    const ends = await Promise.allSettled([...this.unreaped].map(connection => this.end(connection)));
    const failed = ends.find(end => end.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private async repeatable<T>(send: (connection: McplServerConnection) => Promise<T>): Promise<T> {
    for (let last = false; ; last = true) {
      const running = await this.running();
      try {
        return await this.ask(running, send);
      } catch (err) {
        if (!(err instanceof McplRequestError) || err.outcome === 'error-response') throw err;
        if (running.connection.isConnected) {
          // It hangs, unless it is at work on a call that is no read. Another read that waits for it asks a new one.
          if (this.current === running && running.calls === 0) this.drop(running);
          throw new OkfyNoAnswerError('OKFy gave no answer in time and is started again', { cause: err });
        }
        if (last || this.closed.signal.aborted) throw new OkfyNoAnswerError('OKFy stopped', { cause: err });
      }
    }
  }

  private async ask<T>(running: Running, send: (connection: McplServerConnection) => Promise<T>): Promise<T> {
    running.asked++;
    try {
      return await send(running.connection);
    } finally {
      running.asked--;
      this.rest();
    }
  }

  private running(): Promise<Running> {
    if (this.current?.connection.isConnected) return Promise.resolve(this.current);
    return this.starting ??= this.start().finally(() => { this.starting = null; });
  }

  private async start(): Promise<Running> {
    const notStarted = (cause: unknown) => cause instanceof OkfyNoAnswerError ? cause
      : new OkfyNoAnswerError(this.closed.signal.aborted ? 'this client of OKFy is closed' : 'OKFy could not be started', { cause });
    const began = performance.now();
    const connection = await this.connect().catch((err: unknown) => {
      // A kill also meets one that is only starting.
      if (this.closed.signal.aborted || performance.now() - began > START_AGAIN_MS) throw err;
      return this.connect();
    }).catch((err: unknown) => {
      if (!this.closed.signal.aborted) {
        console.warn(`[bundle-memory] OKFy could not be started: ${(err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 300)}`);
      }
      throw notStarted(err);
    });
    this.unreaped.add(connection);
    if (this.closed.signal.aborted) throw notStarted(null);
    const running = this.current = { connection, asked: 0, calls: 0, unsettled: false };
    connection.on('close', () => {
      if (this.current === running) this.drop(running);
    });
    this.owner.started?.(connection);
    this.rest();
    return running;
  }

  private async connect(): Promise<McplServerConnection> {
    this.owner.starting?.();
    try {
      return await McplServerConnection.connect(this.config, { version: '0.5.0' }, this.closed.signal);
    } catch (err) {
      if (err instanceof McplUnreapedLaunchError) this.unreaped.add(err.connection);
      throw err;
    }
  }

  /** Counts from the last answer; asked again when it is over and the process is needed. */
  private rest(): void {
    clearTimeout(this.idle);
    if (this.closed.signal.aborted) return;
    this.idle = setTimeout(() => {
      const running = this.current;
      if (!running || running.asked > 0) return;
      if (running.unsettled || this.owner.needed?.()) this.rest();
      else this.drop(running);
    }, this.idleMs);
    this.idle.unref?.();
  }

  private drop(running: Running): void {
    this.current = null;
    void this.end(running.connection).catch(() => {});
    if (this.owner.needed?.()) this.owner.failed?.();
  }

  private async end(connection: Pick<McplServerConnection, 'close'>): Promise<void> {
    await connection.close();
    this.unreaped.delete(connection);
  }
}
