import type { AgentFramework } from '@animalabs/agent-framework';

/**
 * A held turn that waits for a Memory Review, told to whoever watches this Host: its terminal and its log, never a
 * channel. agent-framework traces that a turn is held and when it runs, but not what it waits for: the agent's context
 * strategy says that (`getV1ReviewWait`), and a hold it doesn't put down to a Review is never called one.
 */
export type ReviewWait =
  /** A Review runs and the turn waits for its end. */
  | { state: 'running' }
  /** The turn waits for the next Review, or for its new window. */
  | { state: 'held' }
  /** No Review can make room for it now. */
  | { state: 'blocked'; cause: string };

/** The event this Host adds to the framework's traces, for its own terminal and one attached over the wire. */
export const REVIEW_WAIT_EVENT = 'inference:review-wait';
export type ReviewWaitEvent = { type: typeof REVIEW_WAIT_EVENT; agentName: string; state: 'running' | 'started' | 'blocked'; cause?: string };

/** What the strategy of `agentName` says its held turn waits for; null once its request was admitted, and for a wait that has nothing to do with a Review. */
export function reviewWaitOf(framework: Pick<AgentFramework, 'getAgent'>, agentName: string): ReviewWait | null {
  try {
    const strategy = framework.getAgent(agentName)?.getContextManager()?.getStrategy?.() as { getV1ReviewWait?(): ReviewWait | null } | undefined;
    return strategy?.getV1ReviewWait?.() ?? null;
  } catch {
    return null;
  }
}

export function reviewWaitText(event: { state?: unknown; cause?: unknown }): string | null {
  switch (event.state) {
    case 'running': return 'Memory Review is running. Your message is queued; no need to send it again.';
    case 'started': return 'Memory Review has ended. Your message is being answered now.';
    case 'blocked': return `Memory Review has ended, but your message can't be answered yet (${String(event.cause)}).`;
    default: return null;
  }
}

/** How often a held turn is looked at: neither a Review nor a request's admission is traced. */
const LOOK_MS = 1_000;

/**
 * Follows a framework's traces and tells `say` once that a held turn waits for a running Review, however many
 * messages join it and however often it is held again, and once how that wait ended. Each is logged too.
 */
export function createReviewWaits(say: (event: ReviewWaitEvent) => void): {
  onTrace(framework: Pick<AgentFramework, 'getAgent'>, trace: { type: string; agentName?: unknown }): void;
} {
  type Wait = { framework: Pick<AgentFramework, 'getAgent'>; timer: ReturnType<typeof setInterval>; started: boolean; told?: string };
  const waits = new Map<string, Wait>();
  const end = (agentName: string, wait: Wait): void => {
    clearInterval(wait.timer);
    waits.delete(agentName);
  };
  const look = (agentName: string, wait: Wait): void => {
    const tell = (state: ReviewWaitEvent['state'], cause?: string): void => {
      const told = `${state} ${cause ?? ''}`;
      if (wait.told === told) return;
      wait.told = told;
      const event: ReviewWaitEvent = { type: REVIEW_WAIT_EVENT, agentName, state, ...(cause !== undefined ? { cause } : {}) };
      console.error(`[memory-review] agent=${agentName}: ${reviewWaitText(event)}`);
      say(event);
    };
    const now = reviewWaitOf(wait.framework, agentName);
    if (now?.state === 'running') tell('running');
    else if (now?.state === 'blocked' && wait.told !== undefined) tell('blocked', now.cause);
    else if (now === null && wait.started) {
      // agent-framework traces a start before its request is assembled, so a start alone may be refused again.
      end(agentName, wait);
      if (wait.told !== undefined) tell('started');
    }
  };
  return {
    onTrace(framework, { type, agentName }) {
      if (typeof agentName !== 'string') return;
      let wait = waits.get(agentName);
      if (wait && wait.framework !== framework) {
        end(agentName, wait);
        wait = undefined;
      }
      if (type === 'inference:held') {
        if (wait) wait.started = false;
        else {
          const held: Wait = { framework, started: false, timer: setInterval(() => look(agentName, held), LOOK_MS) };
          held.timer.unref?.();
          waits.set(agentName, wait = held);
        }
      }
      if (!wait) return;
      look(agentName, wait);
      if (type === 'inference:started') wait.started = true;
      else if (type === 'inference:aborted' || type === 'inference:exhausted') end(agentName, wait);
    },
  };
}
