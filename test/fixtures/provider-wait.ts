import { providerWaitIpc, type ProviderWaitRequest } from '../../src/provider-wait-ipc.js';

export const OPUS = 'claude-opus-5-5';
export const UNTIL = '2026-11-25T08:00:00.000Z';
type Wait = { agent: string; model: string; until: string | null; reason: string; setAt: string };
const wait = (agent: string, model: string, until: string | null = UNTIL): Wait =>
  ({ agent, model, until, reason: 'SECRET-PROVIDER-WORDS 429', setAt: '2026-11-21T08:00:00.000Z' });

export const request = (action: ProviderWaitRequest['action'], extra: object = {}): ProviderWaitRequest =>
  ({ type: 'provider-wait-request', action, ...extra }) as ProviderWaitRequest;
export const releaseOf = (agent: string, model: string, until: string | null = UNTIL): ProviderWaitRequest =>
  ({ type: 'provider-wait-request', action: 'release', agent, model, until });

/** A stub of agent-framework 0.32.0's two PUBLIC provider-wait methods, with their answers' shapes
 *  (src/framework.ts releaseProviderWait / providerWaitSnapshot). It counts every release that reaches it. */
export function fixture() {
  let waits: any[] = [wait('Echo', OPUS), wait('Echo', 'claude-sonnet-5-5'), wait('Foxt', OPUS), wait('Lima', OPUS, null)];
  const agents = ['Echo', 'Foxt', 'Lima', 'Idle'];
  const calls: Array<[string, string | undefined, string | undefined]> = [];
  let kind = 'recorded';
  let releasing: (agent: string, model: string | undefined) => any = (agent, model) => {
    const lifted = waits.filter(w => w.agent === agent && (model === undefined || w.model === model));
    waits = waits.filter(w => !lifted.includes(w));
    return lifted.map(w => ({ model: w.model, until: w.until, release: kind }));
  };
  const framework: any = {
    getAgent: (name: string) => agents.includes(name) ? { name } : null,
    providerWaitSnapshot: (agent?: string) => waits.filter(w => agent === undefined || w.agent === agent).map(w => ({ ...w })),
    releaseProviderWait: (agent: string, model?: string, by?: string) => {
      calls.push([agent, model, by]);
      if (!agents.includes(agent) && !waits.some(w => w.agent === agent)) throw new Error(`Unknown agent: "${agent}" SECRET-EXCEPTION`);
      return releasing(agent, model);
    },
  };
  const app = { framework, switching: false, stopping: false };
  let blocked = false;
  const ipc = providerWaitIpc(app as unknown as Parameters<typeof providerWaitIpc>[0], () => blocked);
  return { app, framework, ipc, calls,
    listed: () => waits.map(({ reason: _reason, ...row }) => row),
    set: (next: any[]) => { waits = next; },
    add: (agent: string, model: string, until: string | null = UNTIL) => { waits.push(wait(agent, model, until)); },
    kind: (next: string) => { kind = next; },
    releasing: (next: typeof releasing) => { releasing = next; },
    block: () => { blocked = true; },
  };
}
