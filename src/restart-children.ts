import { lookAtChild, type SwitchFleet } from './update/quiesce.js';
import { settled } from './update/update.js';
import type { HostQuiet } from './web/update-text.js';

const CONFIRM_MS = 500;
/** Each look connects again to a child whose socket another client took, so
 *  a busy child isn't asked at every poll. */
const BUSY_RETRY_MS = 5_000;
const ANSWER_MS = 10_000;
/** What a child that has once failed to answer in this time gets from then
 *  on, until it answers: a hung child mustn't take up each quiet stretch. */
const SLOW_ANSWER_MS = 1_000;

/** The children at work when they were last asked, at `at`. The restart has
 *  found one at work at every look since `since`. */
export interface ChildrenHold {
  since: string;
  at: string;
  children: HostQuiet[];
}

/** Whether this host's fleet children let a restart that an agent armed go. */
export class RestartChildren {
  private request = '';
  private quietSince = 0;
  private asking = false;
  private nextAt = 0;
  private idleAt: number | null = null;
  private clear = false;
  private hold: ChildrenHold | null = null;
  private readonly slow = new Set<string>();
  private readonly silentNamed = new Set<string>();

  constructor(private readonly host: {
    fleet(): SwitchFleet | null;
    /** Whether the restart is still armed, and the host not stopping for another reason. */
    standing(request: string): boolean;
    waits(request: string, hold: ChildrenHold): void;
    unanswered(name: string, why: string): void;
    monotonic?(): number;
  }) {}

  /** Called at each poll that finds this host quiet since `quietSince`, a
   *  stamp that tells one stretch of quiet from another. True once no child
   *  was at work at two looks in this stretch, 500 ms apart. */
  letGo(request: string, quietSince: number): boolean {
    if (request !== this.request) {
      this.hold = null;
      this.slow.clear();
      this.silentNamed.clear();
    }
    if (request !== this.request || quietSince !== this.quietSince) {
      this.request = request;
      this.quietSince = quietSince;
      this.nextAt = 0;
      this.idleAt = null;
      this.clear = false;
    }
    if (this.clear) return true;
    const fleet = this.host.fleet();
    const names = fleet?.runningChildren().map(({ name }) => name) ?? [];
    if (fleet === null || names.length === 0) return true;
    if (!this.asking && this.now() >= this.nextAt) void this.look(fleet, names);
    return false;
  }

  heldBy(request: string): ChildrenHold | null {
    return request === this.request ? this.hold : null;
  }

  private async look(fleet: SwitchFleet, names: string[]): Promise<void> {
    const { request, quietSince } = this;
    const begun = this.now();
    this.asking = true;
    let foundSlow = false;
    const children = await Promise.all(names.map(async (name) => {
      const child = await lookAtChild(fleet, name, request, this.slow.has(name) ? SLOW_ANSWER_MS : ANSWER_MS);
      if (request !== this.request) return child;
      if (child.answered) this.slow.delete(name);
      else if (!this.slow.has(name) && this.now() - begun >= SLOW_ANSWER_MS) {
        this.slow.add(name);
        foundSlow = true;
      }
      return child;
    }));
    this.asking = false;
    if (request !== this.request || !this.host.standing(request)) return;
    for (const child of children) {
      if (child.answered || this.silentNamed.has(child.host)) continue;
      this.silentNamed.add(child.host);
      this.host.unanswered(child.host, child.why);
    }
    const busy = children.filter((child) => child.answered && !settled(child));
    const at = new Date().toISOString();
    this.hold = busy.length > 0 ? { since: this.hold?.since ?? at, at, children: busy } : null;
    if (this.hold !== null) this.host.waits(request, this.hold);
    if (quietSince !== this.quietSince) return;
    const now = this.now();
    if (busy.length > 0) {
      this.idleAt = null;
      this.nextAt = now + BUSY_RETRY_MS;
      return;
    }
    if (this.idleAt !== null && !foundSlow && begun - this.idleAt >= CONFIRM_MS) {
      this.clear = true;
      return;
    }
    // Waiting out a child that didn't answer made the others' answers old.
    if (foundSlow) this.idleAt = null;
    this.idleAt ??= now;
    this.nextAt = this.idleAt + CONFIRM_MS;
  }

  private now(): number {
    return this.host.monotonic?.() ?? performance.now();
  }
}
