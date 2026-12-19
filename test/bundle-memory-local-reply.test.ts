import { expect, test } from 'bun:test';
import type { StoredMessage } from '@animalabs/context-manager';
import { localReplyStatus } from '../extensions/bundle-memory/local-reply.js';

const reason = 'this turn came from no channel, and it had no home or recent channel to reply in; ' +
  'if it should have had one, ask whoever runs this host';
const text = '[send-undeliverable] Your previous reply (2 chars) had no channel to go to — ' + reason +
  '. This is a routing/configuration situation, not a channel failure. This route delivered it nowhere; ' +
  'if another surface showed it (a reply thread, the console), that copy stands. It is saved in your archive.';
const audience = ['Agent'];
const input = { id: 'a', sequence: 1, participant: 'user', content: [{ type: 'text', text: 'Ready?' }],
  metadata: { audience, inboundSource: { kind: 'surface', surface: 'tui', acceptedAt: 1 } } };
const answer = { id: 'b', sequence: 2, participant: 'Agent', content: [{ type: 'text', text: 'OK' }],
  metadata: { audience, ownRowOf: 'Agent' } };
const status = { id: 'c', sequence: 3, participant: 'user', content: [{ type: 'text', text }],
  metadata: { system: true, kind: 'discord-send-failed', channelId: '', reason, textLen: 2, outcome: 'failed', audience } };
const receipt = { through: 1, end: 2, read: new Map([['a', 'digest']]) };
function check(rows: unknown[], call = receipt) {
  return localReplyStatus(rows as StoredMessage[], 'Agent', call);
}

test('the fixed AF local routing status follows the carried TUI input and the confirmed reply', () => {
  const turn = [input, answer, status];
  expect<unknown>(check(turn)).toBe(status);
  expect(check(turn, { ...receipt, read: new Map() })).toBeUndefined();
  expect(check(turn, { ...receipt, end: 3 })).toBeUndefined();
  expect(check([input, answer, status, input])).toBeUndefined();
  expect(check([input, answer, input, status])).toBeUndefined();
  expect(check([input, answer, status, status])).toBeUndefined();
  expect(check([{ ...input, metadata: { audience, inboundSource: { ...input.metadata.inboundSource, surface: 'headless' } } },
    answer, status])).toBeUndefined();
  expect(check([input, { ...answer, metadata: { audience } }, status])).toBeUndefined();
  expect(check([input, { ...answer, content: [...answer.content, { type: 'tool_use' }] }, status])).toBeUndefined();
});

test('delivery failures, unconfirmed sends, injected text and mixed rows remain waiting input', () => {
  for (const change of [{ serverId: 'server' }, { channelId: 'team' }, { outcome: 'unknown' }, { textLen: 1 },
    { detail: 'late' }, { reason: 'different' }, { system: false }, { audience: ['Other'] }, { contextInjection: true }]) {
    expect(check([input, answer, { ...status, metadata: { ...status.metadata, ...change } }])).toBeUndefined();
  }
  expect(check([input, answer, { ...status, metadata: {} }])).toBeUndefined();
  expect(check([input, answer, { ...status, content: [{ type: 'text', text: text + ' Hello.' }] }])).toBeUndefined();
  expect(check([input, answer, { ...status, content: [...status.content, { type: 'image' }] }])).toBeUndefined();
});
