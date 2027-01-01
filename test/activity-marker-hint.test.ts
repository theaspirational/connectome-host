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
  const workspace = { readFileFromDisk: async () => ({ bytes: Buffer.from('origin: zulip#general#from-a-file\n') }) };
  const ctx = { getState: () => null, setState: () => {}, getModule: () => workspace } as unknown as ModuleContext;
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
  return { module, nextHint, incoming };
}

// The metadata zulip_mcp gives each marker, less the keys no hint is read from.
const markers: Array<[string, Record<string, unknown>]> = [
  ['a reaction', { reaction: true, action: 'add', emoji: 'tada', targetMessageId: '3', isDM: false }],
  ['an edit', { change: 'edit', targetMessageId: '3', targetMessageIds: ['3'], topic: 'last week', isDM: false }],
  ['a move', { change: 'move', targetMessageId: '3', targetMessageIds: ['3', '4'], topic: 'last week', previousTopic: 'older', isDM: false }],
  ['a deletion', { change: 'delete', targetMessageId: '3', targetMessageIds: ['3'], topic: 'last week', isDM: false }],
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

const moved = { change: 'move', targetMessageId: '6', targetMessageIds: ['6', '7'], topic: '✔ standup', previousTopic: 'standup' };

test('moving the last message to another topic takes typing along', async () => {
  const { nextHint, incoming } = await setUp();
  await incoming({ topic: 'standup' }, 'standup');
  await incoming(moved);
  expect(nextHint()).toEqual({ topic: '✔ standup', threadId: '✔ standup' });
});

test('moving the last message to another channel leaves the hint alone', async () => {
  const { nextHint, incoming } = await setUp();
  await incoming({ topic: 'standup' }, 'standup');
  await incoming({ ...moved, movedToChannelId: 'zulip:other' });
  expect(nextHint()).toEqual({ topic: 'standup', threadId: 'standup' });
});

test('a topic named by a file stays when the last message is moved', async () => {
  const { module, nextHint, incoming } = await setUp();
  await incoming({ topic: 'standup' }, 'standup');
  await module.onProcess({ type: 'workspace:created', paths: ['files/job.md'] } as never, {} as never);
  await incoming(moved);
  expect(nextHint()).toMatchObject({ topic: 'from-a-file' });
});

test('a file naming the topic typing is in already leaves it following the last message', async () => {
  const { module, nextHint, incoming } = await setUp();
  await incoming({ topic: 'from-a-file' }, 'from-a-file');
  await module.onProcess({ type: 'workspace:created', paths: ['files/job.md'] } as never, {} as never);
  await incoming({ ...moved, previousTopic: 'from-a-file' });
  expect(nextHint()).toEqual({ topic: '✔ standup', threadId: '✔ standup' });
});

test('moving the message an addressed push brought takes typing along', async () => {
  const { module, nextHint, incoming } = await setUp();
  const origin = { mcplChannelId: 'zulip:general', messageId: '7', topic: 'standup' };
  await module.onProcess({ type: 'mcpl:push-event', tags: ['chat:addressed', 'chat:from-human'], origin } as never, {} as never);
  await incoming(moved);
  expect(nextHint()).toEqual({ ...origin, topic: '✔ standup', threadId: '✔ standup' });
});

for (const [name, id] of [['an addressed push', { messageId: '9' }], ['an addressed push without a message id', {}]] as const) {
  test(`a topic named by ${name} stays when the message before it is moved`, async () => {
    const { module, nextHint, incoming } = await setUp();
    await incoming({ topic: 'standup' }, 'standup');
    const origin = { mcplChannelId: 'zulip:general', ...id, topic: 'pushed' };
    await module.onProcess({ type: 'mcpl:push-event', tags: ['chat:addressed', 'chat:from-human'], origin } as never, {} as never);
    await incoming(moved);
    expect(nextHint()).toEqual(origin);
  });
}
