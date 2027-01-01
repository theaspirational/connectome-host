import { expect, test } from 'bun:test';
import type { ModuleContext, TraceEvent } from '@animalabs/agent-framework';
import { ActivityModule } from '../src/modules/activity-module.js';

async function setUp() {
  const typing: Array<[string, Record<string, unknown> | undefined]> = [];
  const listeners = new Set<(e: TraceEvent) => void>();
  const framework = {
    onTrace: (cb: (e: TraceEvent) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    channels: {
      startTyping: (ch: string, metadata?: Record<string, unknown>) => { typing.push([ch, metadata]); },
      stopTyping: () => {},
    },
  };
  const module = new ActivityModule({ initialChannels: ['zulip:general'] });
  const ctx = { getState: () => null, setState: () => {}, getModule: () => undefined } as unknown as ModuleContext;
  await module.start(ctx);
  module.setFramework(framework as never);
  /** The hint typing starts with on the next turn. */
  const nextHint = () => {
    for (const l of [...listeners]) l({ type: 'inference:started', agentName: 'clerk' } as unknown as TraceEvent);
    return typing.at(-1)![1];
  };
  const incoming = (metadata: Record<string, unknown>, threadId?: string) =>
    module.onProcess({
      type: 'mcpl:channel-incoming', serverId: 'zulip', channelId: 'zulip:general', messageId: '7',
      author: { id: '12', name: 'Ada' }, content: [{ type: 'text', text: 'hi' }], metadata,
      ...(threadId === undefined ? {} : { threadId }),
    } as never, {} as never);
  return { nextHint, incoming };
}

// The metadata zulip_mcp gives each marker, less the keys no hint is read from.
const markers: Array<[string, Record<string, unknown>]> = [
  ['a reaction', { reaction: true, action: 'add', emoji: 'tada', targetMessageId: '3', isDM: false }],
  ['an edit', { change: 'edit', targetMessageId: '3', topic: 'last week', isDM: false }],
  ['a move', { change: 'move', targetMessageId: '3', topic: 'last week', previousTopic: 'older', isDM: false }],
  ['a deletion', { change: 'delete', targetMessageId: '3', topic: 'last week', isDM: false }],
  ['a system notice', { system: true, kind: 'reconnected' }],
];

for (const [name, metadata] of markers) {
  test(`${name} leaves typing in the topic of the last message`, async () => {
    const { nextHint, incoming } = await setUp();
    await incoming({ topic: 'standup' }, 'standup');
    await incoming(metadata);
    expect(nextHint()).toEqual({ topic: 'standup', threadId: 'standup' });
  });

  test(`${name} before any message gives typing no hint`, async () => {
    const { nextHint, incoming } = await setUp();
    await incoming(metadata);
    expect(nextHint()).toBeUndefined();
  });
}

test('a message after a marker moves typing to its own topic', async () => {
  const { nextHint, incoming } = await setUp();
  await incoming({ topic: 'standup' }, 'standup');
  await incoming({ change: 'edit', targetMessageId: '3', topic: 'last week' });
  await incoming({ topic: 'release', reaction: false, system: false }, 'release');
  expect(nextHint()).toEqual({ topic: 'release', threadId: 'release', reaction: false, system: false });
});
