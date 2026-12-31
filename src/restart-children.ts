import { lookAtChild, type SwitchFleet } from './update/quiesce.js';
import { settled } from './update/update.js';
import type { HostQuiet } from './web/update-text.js';

const CONFIRM_MS = 500;
/** Each look connects again to a child whose socket another client took, so
 *  a busy child isn't asked at every poll, or at each new stretch of quiet. */
const BUSY_RETRY_MS = 5_000;
const ANSWER_MS = 10_000;
/** A round that waited this long for a child that then didn't answer made the
 *  others' answers old. */
const SLOW_MS = 1_000;
/** How long a look waits for a child that failed that slowly, until it says
 *  that it is busy, which is heeded later too: a hung child mustn't take up
 *  each stretch of quiet. */
const MISSED_ANSWER_MS = 250;

/** The children at work at the last look, which ended at `at`. Every look
 *  since `since` has found some child at work, not always the same one. */
export interface ChildrenHold {
  since: string;
  at: string;
  children: HostQuiet[];
}

/** `getChildren` tells one launch of a child from the next, and a child that
 *  is starting from the same one once it is ready. */
export type RestartFleet = SwitchFleet & {
  getChildren?(): ReadonlyMap<string, { readonly startedAt: number; readonly status: string }>;
};

interface Launch { name: string; key: string }

function launches(fleet: RestartFleet | null): Launch[] {
  return (fleet?.runningChildren() ?? []).map(({ name }) => {
    const child = fleet!.getChildren?.().get(name);
    return { name, key: JSON.stringify([name, child?.startedAt, child?.status]) };
  });
}

/** Whether this host's fleet children let a restart that an agent armed go. */
export class RestartChildren {
  private request = '';
  private quietSince = 0;
  /** The launches that the looks since `stretch` last changed have asked. */
  private asked = new Set<string>();
  /** Counts the stretches in which the two looks must fall. */
  private stretch = 0;
  private asking = false;
  private nextAt = 0;
  private busyUntil = 0;
  private idleAt: number | null = null;
  private clear = false;
  private hold: ChildrenHold | null = null;
  private readonly missed = new Set<string>();
  private readonly silentNamed = new Set<string>();

  constructor(private readonly host: {
    fleet(): RestartFleet | null;
    /** Whether the restart is still armed, and the host not stopping for another reason. */
    standing(request: string): boolean;
    waits(request: string, hold: ChildrenHold): void;
    unanswered(name: string, why: string): void;
    monotonic?(): number;
    wait?(ms: number): Promise<void>;
  }) {}

  /** Called at each poll that finds this host quiet since `quietSince`, a
   *  stamp that tells one stretch of quiet from another. True once no child
   *  running now was at work at two looks in this stretch, 500 ms apart. */
  letGo(request: string, quietSince: number): boolean {
    if (request !== this.request) {
      this.hold = null;
      this.busyUntil = 0;
      this.missed.clear();
      this.silentNamed.clear();
    }
    const fleet = this.host.fleet();
    const running = launches(fleet);
    if (request !== this.request || quietSince !== this.quietSince || running.some(({ key }) => !this.asked.has(key))) {
      this.request = request;
      this.quietSince = quietSince;
      this.asked = new Set(running.map(({ key }) => key));
      this.startOver();
    }
    if (fleet === null || running.length === 0 || this.clear) return true;
    if (!this.asking && this.now() >= Math.max(this.nextAt, this.busyUntil)) void this.look(fleet, running);
    return false;
  }

  heldBy(request: string): ChildrenHold | null {
    return request === this.request ? this.hold : null;
  }

  private startOver(): void {
    this.stretch++;
    this.nextAt = 0;
    this.idleAt = null;
    this.clear = false;
  }

  private async lookAt(fleet: RestartFleet, { name, key }: Launch, request: string): Promise<HostQuiet> {
    const answer = lookAtChild(fleet, name, request, ANSWER_MS);
    if (!this.missed.has(key)) return answer;
    void answer.then((child) => {
      if (request !== this.request || !child.answered || settled(child)) return;
      this.missed.delete(key);
      this.startOver();
    });
    const wait = this.host.wait?.(MISSED_ANSWER_MS) ?? new Promise<void>((done) => { setTimeout(done, MISSED_ANSWER_MS); });
    return Promise.race([answer, wait.then((): HostQuiet => ({ host: name, answered: false, why: `it gave no answer in ${MISSED_ANSWER_MS} ms` }))]);
  }

  private async look(fleet: RestartFleet, running: Launch[]): Promise<void> {
    const { request, stretch } = this;
    const begun = this.now();
    let answeredAt = begun;
    let newlyMissed = false;
    this.asking = true;
    const looks = await Promise.all(running.map(async (launch) => {
      const { key } = launch;
      const child = await this.lookAt(fleet, launch, request);
      const took = this.now() - begun;
      const busy = child.answered && !settled(child);
      if (child.answered) answeredAt = begun + took;
      if (request === this.request && !child.answered && took >= SLOW_MS && !this.missed.has(key)) {
        this.missed.add(key);
        newlyMissed = true;
      }
      return { key, child, busy };
    }));
    this.asking = false;
    if (request !== this.request || !this.host.standing(request)) return;
    for (const { key, child } of looks) {
      if (child.answered || this.silentNamed.has(key)) continue;
      this.silentNamed.add(key);
      this.host.unanswered(child.host, child.why);
    }
    const children = looks.filter(({ busy }) => busy).map(({ child }) => child);
    const at = new Date().toISOString();
    this.hold = children.length > 0 ? { since: this.hold?.since ?? at, at, children } : null;
    if (this.hold !== null) {
      this.busyUntil = this.now() + BUSY_RETRY_MS;
      this.idleAt = null;
      this.host.waits(request, this.hold);
      return;
    }
    if (stretch !== this.stretch) return;
    if (newlyMissed) this.idleAt = null;
    else if (this.idleAt === null) this.idleAt = answeredAt;
    else this.clear = true;
    this.nextAt = this.idleAt === null ? 0 : this.idleAt + CONFIRM_MS;
  }

  private now(): number {
    return this.host.monotonic?.() ?? performance.now();
  }
}
