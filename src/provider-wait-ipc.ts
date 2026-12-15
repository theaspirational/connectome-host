import type { AgentFramework } from '@animalabs/agent-framework';

/** Deliberately not a panel op, command, tool, or generic method dispatcher. */
export type ProviderWaitRequest =
  | {
      type: 'provider-wait-request';
      action: 'list';
      agent?: never;
      model?: never;
      until?: never;
      corrId?: string;
    }
  | {
      type: 'provider-wait-request';
      action: 'release';
      agent: string;
      model: string;
      /** The deadline the listing showed for this wait, copied verbatim (null for an indefinite one). */
      until: string | null;
      corrId?: string;
    };

/** A wait as the listing shows it. The provider's own words (`reason`) are never returned. */
export type ProviderWaitRow = { agent: string; model: string; until: string | null; setAt: string };
/** A wait a release lifted, as agent-framework returns it. */
export type ProviderWaitReleased = { model: string; until: string | null; release: 'recorded' | 'pending' | 'in-process override' };

/** `waits` is always every wait binding now, for every agent, read after the action. */
export type ProviderWaitResult =
  | { outcome: 'listed'; waits: ProviderWaitRow[] }
  | { outcome: 'released'; agent: string; released: ProviderWaitReleased[]; waits: ProviderWaitRow[] }
  | { outcome: 'absent'; reason: 'unknown-agent' | 'no-such-wait'; waits: ProviderWaitRow[] }
  | { outcome: 'stale'; wait: ProviderWaitRow; waits: ProviderWaitRow[] }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'uncertain'; released?: ProviderWaitReleased[]; waits?: ProviderWaitRow[] };

type App = {
  framework: Pick<AgentFramework, 'getAgent' | 'providerWaitSnapshot' | 'releaseProviderWait'>;
  switching?: boolean;
  stopping?: boolean;
};

/** What a durable release record and agent-framework's log line name as the releaser. */
export const PROVIDER_WAIT_RELEASED_BY = 'connectome-host unix ipc operator';
/** agent-framework's "every model" and its stand-in for the unreadable-records hold: never a target here. */
const WILDCARD = '*';
const RELEASE_KINDS = ['recorded', 'pending', 'in-process override'];

function label(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value);
}
function deadline(value: unknown): value is string | null {
  return value === null || label(value);
}
/** The corrId a reply echoes: omitted, or a string of at most 256 characters. */
export function corrIdOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 256 ? value : undefined;
}

/**
 * Lists the provider waits agent-framework holds and releases exactly one:
 * one agent, one model, at the deadline the operator observed. A release
 * that doesn't name a listed wait never reaches agent-framework, whose own
 * release would still offer it to the context manager's compression lane.
 * No await, tick, inference nudge or provider call is made here.
 */
export function providerWaitIpc(app: App, blocked: () => boolean = () => false) {
  function rows(framework: App['framework']): ProviderWaitRow[] {
    if (typeof framework.providerWaitSnapshot !== 'function' || typeof framework.releaseProviderWait !== 'function') throw new Error('unsupported');
    const listed: unknown = framework.providerWaitSnapshot();
    if (!Array.isArray(listed) || listed.length > 4096) throw new Error('unsupported');
    const waits = listed.map((value: unknown): ProviderWaitRow => {
      if (!value || typeof value !== 'object') throw new Error('unsupported');
      const { agent, model, until, setAt } = value as Record<string, unknown>;
      // The unreadable-records hold lists as '*': shown, and never matched by a request.
      if (!label(agent) || !label(model) || !deadline(until) || !label(setAt)) throw new Error('unsupported');
      return { agent, model, until, setAt };
    });
    if (new Set(waits.map(w => JSON.stringify([w.agent, w.model]))).size !== waits.length) throw new Error('unsupported');
    return waits;
  }
  function releasedRows(value: unknown): ProviderWaitReleased[] | undefined {
    if (!Array.isArray(value) || value.length > 4096) return undefined;
    const out: ProviderWaitReleased[] = [];
    for (const item of value as unknown[]) {
      if (!item || typeof item !== 'object') return undefined;
      const { model, until, release } = item as Record<string, unknown>;
      if (!label(model) || !deadline(until) || typeof release !== 'string' || !RELEASE_KINDS.includes(release)) return undefined;
      out.push({ model, until, release: release as ProviderWaitReleased['release'] });
    }
    return out;
  }
  const knownReasons = new Set(['invalid-action', 'invalid-corrid', 'invalid-target', 'runtime-unavailable', 'native-l1-pending', 'unreadable-records', 'unsupported']);

  function run(q: ProviderWaitRequest): ProviderWaitResult {
    let invoked = false;
    let released: ProviderWaitReleased[] | undefined;
    try {
      if (!q || typeof q !== 'object' || (q.action !== 'list' && q.action !== 'release')) throw new Error('invalid-action');
      // A corrId sent but unusable is refused here, before anything is read or released: never dropped after.
      if (q.corrId !== undefined && corrIdOf(q.corrId) === undefined) throw new Error('invalid-corrid');
      if (q.action === 'list') {
        // A listing names nothing: a field that reads as a filter would be silently ignored.
        if (q.agent !== undefined || q.model !== undefined || q.until !== undefined) throw new Error('invalid-target');
      } else if (!label(q.agent) || !label(q.model) || q.agent === WILDCARD || q.model === WILDCARD || !deadline(q.until)) {
        throw new Error('invalid-target');
      }
      if (app.switching || app.stopping) throw new Error('runtime-unavailable');
      const framework = app.framework;
      const before = rows(framework);
      if (q.action === 'list') return { outcome: 'listed', waits: before };
      if (blocked()) throw new Error('native-l1-pending');
      if (before.some(w => w.agent === WILDCARD && w.model === WILDCARD)) throw new Error('unreadable-records');
      const wait = before.find(w => w.agent === q.agent && w.model === q.model);
      if (!wait) {
        const known = before.some(w => w.agent === q.agent) || framework.getAgent(q.agent)?.name === q.agent;
        return { outcome: 'absent', reason: known ? 'no-such-wait' : 'unknown-agent', waits: before };
      }
      if (wait.until !== q.until) return { outcome: 'stale', wait, waits: before };
      invoked = true;
      // EXACTLY one agent and one model, both checked against the listing in this same tick.
      released = releasedRows(framework.releaseProviderWait(q.agent, q.model, PROVIDER_WAIT_RELEASED_BY));
      if (!released) return { outcome: 'uncertain' };
      const after = rows(framework);
      const lifted = released.length === 1 &&
        released[0]!.model === q.model &&
        released[0]!.until === q.until &&
        (released[0]!.release === 'recorded' || released[0]!.release === 'pending') &&
        !after.some(w => w.agent === q.agent && w.model === q.model) &&
        !after.some(w => w.agent === WILDCARD && w.model === WILDCARD);
      return lifted
        ? { outcome: 'released', agent: q.agent, released, waits: after }
        : { outcome: 'uncertain', released, waits: after };
    } catch (error) {
      // Never serialize exceptions: agent-framework's carry the name a caller sent.
      if (invoked) return { outcome: 'uncertain', ...(released ? { released } : {}) };
      return { outcome: 'refused', reason: error instanceof Error && knownReasons.has(error.message) ? error.message : 'unavailable' };
    }
  }
  return { run };
}
