import { describe, expect, test } from 'bun:test';
import type { Membrane } from '@animalabs/membrane';
import { nameSessionFromMessages } from '../src/synesthete.js';

function host(guarded: boolean) {
  const listeners: Array<(event: never) => void> = [];
  const asked: string[] = [];
  const names: Array<[string, string, boolean]> = [];
  const message = (text: string) => ({ participant: 'user', content: [{ type: 'text', text }] });
  nameSessionFromMessages({
    framework: {
      onTrace: (listener: (event: never) => void) => { listeners.push(listener); return () => {}; },
      getAgent: () => ({ getContextManager: () => ({ queryMessages: () => ({ messages: ['hello', 'who are you', 'it works'].map(message) }) }) }),
    } as never,
    // What membrane does with a request a guard refuses: it reports the refusal and throws.
    membrane: {
      complete: async (request: { system: string }) => {
        asked.push(request.system);
        if (guarded) throw new Error('Verified memory pack missing from formatted request');
        return { content: [{ type: 'text', text: 'First Words' }] };
      },
    } as unknown as Membrane,
    agentName: 'Agent',
    recipe: {},
    sessionManager: {
      getActiveSession: () => ({ id: 's1', manuallyNamed: false }),
      renameSession: (id, name, manual) => { names.push([id, name, manual]); },
    },
    userMessageCount: 0,
  }, () => guarded);
  const say = async (times: number) => {
    for (let i = 0; i < times; i++) for (const listener of listeners) listener({ type: 'message:added', source: 'external-message' } as never);
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { say, asked, names };
}

describe('naming a session after its third message', () => {
  test('asks nothing of the model while an extension guards the provider requests', async () => {
    const h = host(true);
    await h.say(5);
    expect(h.asked).toEqual([]);
    expect(h.names).toEqual([]);
  });

  test('names it once without a guard', async () => {
    const h = host(false);
    await h.say(2);
    expect(h.asked).toEqual([]);
    await h.say(3);
    expect(h.asked).toHaveLength(1);
    expect(h.names).toEqual([['s1', 'First Words', false]]);
  });
});
