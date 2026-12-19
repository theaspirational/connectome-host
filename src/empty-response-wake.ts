import { DefaultErrorPolicy, storeOwnRow, type Agent, type AgentFramework, type ErrorAction } from '@animalabs/agent-framework';
import { isEmptyProviderTurn } from './logging-provider-wrapper.js';

const kind = 'host-empty-response-wake';
const text = '[Host wake] The previous attempt returned no reply or tool call. '
  + 'Continue the pending request using the normal reply channel. Check earlier results and '
  + 'do not repeat completed actions. If nothing is pending, use skip_reply when available.';

/** Admit one continuation for a verified blank. AF decides whether to re-arm
 * an exhausted turn BEFORE asking its error policy, so the wrapper must mark
 * this error non-transient. All other failures keep the default policy. */
export class EmptyResponseWakePolicy extends DefaultErrorPolicy {
  private framework?: Pick<AgentFramework, 'getAgent'>;
  private readonly spent = new WeakSet<Agent>();

  bind(framework: Pick<AgentFramework, 'getAgent' | 'onTrace'>): void {
    this.framework = framework;
    framework.onTrace(event => {
      // A system notice can follow a tool result and make the last wire
      // message look like a new user request. Keep the guard across rounds.
      switch (event.type) {
        case 'inference:published':
        case 'inference:tool_calls_yielded': {
          const agent = framework.getAgent(event.agentName);
          if (agent) this.spent.add(agent);
          break;
        }
        case 'inference:completed':
        case 'inference:aborted':
        case 'inference:exhausted': {
          const agent = framework.getAgent(event.agentName);
          if (agent) this.spent.delete(agent);
        }
      }
    });
  }

  override onInferenceError(error: Error, agentName: string, attempt: number): ErrorAction {
    if (!isEmptyProviderTurn(error)) return super.onInferenceError(error, agentName, attempt);
    const agent = this.framework?.getAgent(agentName);
    if (!agent || this.spent.has(agent)) return { retry: false };
    try {
      const cm = agent.getContextManager();
      const last = cm.getMessageCount() - 1;
      if (last < 0 || cm.getMessageWindow(last, 1, { resolveBlobs: false }).messages[0]?.metadata?.kind === kind) {
        return { retry: false };
      }
      this.spent.add(agent);
      // The agent's own row, stamped and presented for the retry that follows (storeOwnRow).
      storeOwnRow(agent, 'user', [{ type: 'text', text }], {
        system: true, kind, audience: [agentName], ownRowOf: agentName,
      });
      return { retry: true, delayMs: 1000, retryClass: 'empty_response', maxTries: attempt + 2 };
    } catch {
      console.warn('[host] Could not present the empty response notice. Stopping this turn.');
      return { retry: false };
    }
  }
}
