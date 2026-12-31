import { lookAtChild, type SwitchFleet } from './update/quiesce.js';
import { settled } from './update/update.js';
import type { HostQuiet } from './web/update-text.js';

const ASK_MS = 1_000;
/** Each look connects again to a child whose socket another client took. */
const ASK_BUSY_MS = 5_000;
const IDLE_COUNTS_MS = 2_000;
const SILENCE_MS = 10_000;
const MAX_GAP_MS = 1_000;
/** A hung child reads its questions once it goes on, so they mustn't pile up:
 *  asking pauses while this many begun on a connection are open. One that itself
 *  connects again counts for the connection before. Each stays open long enough
 *  that a late answer still counts, and expires after an hour. */
const OPEN_LOOKS = 10;
const LOOK_LIMIT_MS = 3_600_000;

/** The children whose latest answer is that they are at work. `at` is when the
 *  newest of these came; since `since` there has always been some such child. */
export interface ChildrenHold {
  since: string;
  at: string;
  children: HostQuiet[];
}

/** `startedAt` tells one launch of a child from the next, and `connection` one
 *  connection to it. An extension's older copy of the fleet has no such count,
 *  so an answer or silence carries across its reconnects, and no `seenDead`. */
export type RestartFleet = SwitchFleet & {
  seenDead?(name: string): boolean;
  getChildren?(): ReadonlyMap<string, { readonly startedAt: number; readonly connection?: number }>;
};

/** What is known of a child on one connection to it. */
interface Child {
  key: string;
  latest?: { answer: HostQuiet; at: number; date: string };
  askedAt: number;
  open: number;
  /** How long a look has gone unanswered since the latest answer, if one has. */
  silentMs: number | null;
  why?: string;
  named?: boolean;
}

/** Asks this host's fleet children what is going there while a restart that an
 *  agent armed waits, whether or not this host is quiet itself. */
export class RestartChildren {
  private request: string | null = null;
  private children = new Map<string, Child>();
  private hold: ChildrenHold | null = null;
  private polledAt = 0;

  constructor(private readonly host: {
    fleet(): RestartFleet | null;
    waits(request: string, hold: ChildrenHold): void;
    unanswered(name: string, why: string): void;
    monotonic?(): number;
  }) {}

  /** Called at each of this host's polls, with the armed restart if there is one. */
  poll(request: string | null): void {
    if (request !== this.request) {
      this.request = request;
      this.children.clear();
    }
    const fleet = request === null ? null : this.host.fleet();
    const now = this.now();
    // After this process stood still, answers may be waiting to be read, so that time isn't a child's silence.
    const gap = now - this.polledAt;
    const passed = gap > MAX_GAP_MS ? 0 : gap;
    this.polledAt = now;
    const names = (fleet?.runningChildren() ?? []).map(({ name }) => name).filter((name) => fleet!.seenDead?.(name) !== true);
    for (const name of this.children.keys()) if (!names.includes(name)) this.children.delete(name);
    for (const name of names) {
      const child = this.child(fleet!, name);
      if (child.silentMs !== null) child.silentMs += passed;
      if (now - child.askedAt >= (busy(child) ? ASK_BUSY_MS : ASK_MS) && child.open < OPEN_LOOKS) void this.ask(fleet!, name, child, now);
      if (silent(child) && !busy(child) && !child.named) {
        child.named = true;
        this.host.unanswered(name, child.why ?? `it gave no answer in ${SILENCE_MS / 1000} s`);
      }
    }
    const atWork = [...this.children.values()].filter(busy).map(({ latest }) => latest!);
    this.hold = atWork.length === 0 ? null : {
      since: this.hold?.since ?? new Date().toISOString(),
      // By the monotonic clock: the wall clock can be set back between two reports.
      at: atWork.reduce((newest, latest) => (latest.at > newest.at ? latest : newest)).date,
      children: atWork.map(({ answer }) => answer),
    };
  }

  /** Whether no child keeps the restart waiting, as of the poll just made. */
  letGo(): boolean {
    if (this.hold !== null) {
      this.host.waits(this.request!, this.hold);
      return false;
    }
    return [...this.children.values()].every((child) =>
      silent(child) || (child.latest !== undefined && this.polledAt - child.latest.at <= IDLE_COUNTS_MS));
  }

  heldBy(request: string): ChildrenHold | null {
    return request === this.request ? this.hold : null;
  }

  /** The record of the child's connection now. */
  private child(fleet: RestartFleet, name: string): Child {
    const { startedAt, connection } = fleet.getChildren?.().get(name) ?? {};
    const key = JSON.stringify([startedAt, connection]);
    let child = this.children.get(name);
    if (child?.key !== key) this.children.set(name, child = { key, askedAt: -Infinity, open: 0, silentMs: null });
    return child;
  }

  private async ask(fleet: RestartFleet, name: string, asked: Child, now: number): Promise<void> {
    const { request } = this;
    asked.askedAt = now;
    asked.silentMs ??= 0;
    asked.open++;
    const answer = await lookAtChild(fleet, name, request!, LOOK_LIMIT_MS);
    asked.open--;
    if (request !== this.request) return;
    if (!answer.answered) {
      asked.why = answer.why;
      return;
    }
    // The look itself can have connected again: the answer is that connection's.
    const child = this.child(fleet, name);
    child.askedAt = Math.max(child.askedAt, asked.askedAt);
    child.latest = { answer, at: this.now(), date: new Date().toISOString() };
    child.silentMs = null;
    child.why = undefined;
    child.named = false;
  }

  private now(): number {
    return this.host.monotonic?.() ?? performance.now();
  }
}

const busy = ({ latest }: Child): boolean => latest !== undefined && !settled(latest.answer);
const silent = ({ silentMs }: Child): boolean => silentMs !== null && silentMs >= SILENCE_MS;
