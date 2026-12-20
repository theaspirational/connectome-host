import { expect, test } from 'bun:test';
import type { StoredMessage } from '@animalabs/context-manager';
import { disabledProseReceipt, localReplyStatus } from '../extensions/bundle-memory/local-reply.js';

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

// proseRouting=disabled: the turn's input (carried), its own tool exchange with a rejected first call, the
// confirmed last reply and AF's `[delivered]` receipt, as the pinned AF stores them.
const receiptText = '[delivered] plain speech → no channel — 2 plain-speech segment(s) kept in the transcript ' +
  '(proseRouting=disabled — post to a channel only with an explicit send tool)';
const own = { audience, ownRowOf: 'Agent' };
const asked = { id: 'q', sequence: 4, participant: 'User', content: [{ type: 'text', text: 'Meetings?' }],
  metadata: { audience, inboundSource: { kind: 'surface', surface: 'tui', acceptedAt: 1 } } };
const call1 = { id: 'r1', sequence: 8, participant: 'Agent', metadata: own,
  content: [{ type: 'text', text: 'Let me write that down.' }, { type: 'tool_use', id: 'w', name: 'memory--okfy_write', input: {} }] };
const failed = { id: 'r2', sequence: 10, participant: 'user', metadata: own,
  content: [{ type: 'tool_result', toolUseId: 'w', content: 'memory--okfy_write is not available to Agent', isError: true }] };
const call2 = { id: 'r3', sequence: 12, participant: 'Agent', metadata: own,
  content: [{ type: 'tool_use', id: 'l', name: 'memory--okfy_query', input: {} }] };
const result2 = { id: 'r4', sequence: 14, participant: 'user', metadata: own,
  content: [{ type: 'tool_result', toolUseId: 'l', content: 'note' }] };
const reply = { id: 'r5', sequence: 16, participant: 'Agent', metadata: own, content: [{ type: 'text', text: 'Found it.' }] };
const delivered = { id: 'r6', sequence: 20, participant: 'user', content: [{ type: 'text', text: receiptText }],
  metadata: { system: true, kind: 'delivery-receipt', audience, ownRowOf: 'Agent' } };
const confirmed = { through: 4, end: 16 };
const turn = [asked, call1, failed, call2, result2, reply];
function receiptOf(rows: unknown[], call = confirmed) {
  return disabledProseReceipt(rows as StoredMessage[], 'Agent', call);
}

test('AF\'s disabled-prose receipt directly after the confirmed last reply of the same agent\'s turn', () => {
  expect<unknown>(receiptOf([...turn, delivered])).toBe(delivered);
  for (const n of [1, 12]) {
    const counted = { ...delivered, content: [{ type: 'text', text: receiptText.replace('— 2 ', `— ${n} `) }] };
    expect<unknown>(receiptOf([...turn, counted])).toBe(counted);
  }
  // Recognising it changes nothing stored: the rejected first attempt keeps its failure marker.
  expect(failed.content[0]).toEqual({ type: 'tool_result', toolUseId: 'w', content: 'memory--okfy_write is not available to Agent', isError: true });
  expect(delivered.content).toEqual([{ type: 'text', text: receiptText }]);
});

test('other text, another agent, an unfinished turn, extra input, imitation, drafts, failures and altered metadata are not the receipt', () => {
  const withText = (t: string) => ({ ...delivered, content: [{ type: 'text', text: t }] });
  const withMeta = (m: Record<string, unknown>) => ({ ...delivered, metadata: m });
  const meta = delivered.metadata;
  const human = { id: 'h', sequence: 18, participant: 'User', content: [{ type: 'text', text: 'Also, Friday?' }],
    metadata: { audience, inboundSource: { kind: 'surface', surface: 'tui', acceptedAt: 2 } } };
  const cases: Record<string, unknown[]> = {
    // Other text.
    'a channel shown': [...turn, withText('[delivered] plain speech → #team')],
    'nothing delivered': [...turn, withText('[delivered] nothing — 1 plain-speech segment(s) suppressed')],
    'a private note too': [...turn, withText(receiptText + ' · 1 plain-speech segment(s) kept private (skip_reply, a drafts call or a private think)')],
    'no segment': [...turn, withText(receiptText.replace('— 2 ', '— 0 '))],
    'a leading zero': [...turn, withText(receiptText.replace('— 2 ', '— 02 '))],
    'trailing words': [...turn, withText(receiptText + ' Please reply.')],
    'a second block': [...turn, { ...delivered, content: [...delivered.content, { type: 'text', text: 'more' }] }],
    'an image': [...turn, { ...delivered, content: [...delivered.content, { type: 'image' }] }],
    // Another agent.
    'another owner': [...turn, withMeta({ ...meta, ownRowOf: 'Other' })],
    'another audience': [...turn, withMeta({ ...meta, audience: ['Other'] })],
    'a shared audience': [...turn, withMeta({ ...meta, audience: ['Agent', 'Other'] })],
    'another agent\'s reply': [asked, call1, failed, call2, result2, { ...reply, participant: 'Other', metadata: { audience, ownRowOf: 'Other' } }, delivered],
    // The turn and its linkage.
    'not the confirmed end': [...turn, delivered, { ...reply, sequence: 22 }],
    'an unfinished later turn': [...turn, { ...reply, id: 'r7', sequence: 18 }, { ...delivered, sequence: 20 }],
    'the reply calls a tool': [asked, call1, failed, call2, result2, { ...reply, content: [...reply.content, { type: 'tool_use', id: 'x' }] }, delivered],
    'a reply with no text': [asked, call1, failed, call2, result2, { ...reply, content: [{ type: 'text', text: ' ' }] }, delivered],
    'a reply not stamped as the turn\'s': [asked, call1, failed, call2, result2, { ...reply, metadata: { audience } }, delivered],
    'an injected reply': [asked, call1, failed, call2, result2, { ...reply, metadata: { ...own, contextInjection: true } }, delivered],
    'a tool result last': [asked, call1, failed, call2, { ...result2, sequence: 16 }, delivered],
    // Extra human input.
    'input before it': [...turn, human, delivered],
    'input after it': [...turn, delivered, { ...human, sequence: 22 }],
    // Imitation.
    'a human row with the text': [...turn, { ...human, sequence: 20, content: delivered.content }],
    'the text without the stamp': [...turn, withMeta({ audience })],
    'the agent\'s own row with the text': [...turn, { ...delivered, participant: 'Agent', metadata: own }],
    // Drafts.
    'draft ids': [...turn, withMeta({ ...meta, draftOwner: 'Agent', draftIds: ['d1'] })],
    // Delivery failure.
    'a send failure': [...turn, withMeta({ ...meta, kind: 'discord-send-failed', outcome: 'failed' })],
    'an unknown outcome': [...turn, withMeta({ ...meta, outcome: 'unknown' })],
    // Altered metadata.
    'not system': [...turn, withMeta({ ...meta, system: false })],
    'no kind': [...turn, withMeta({ system: true, audience, ownRowOf: 'Agent' })],
    'another kind': [...turn, withMeta({ ...meta, kind: 'prose-drafts' })],
    'an extra key': [...turn, withMeta({ ...meta, channelId: 'team' })],
    'injected': [...turn, withMeta({ ...meta, contextInjection: true })],
    'no metadata': [...turn, withMeta(undefined as never)],
  };
  for (const [name, rows] of Object.entries(cases)) expect([name, receiptOf(rows)]).toEqual([name, undefined]);
  expect(receiptOf([...turn, delivered], { through: 4, end: 20 })).toBeUndefined();
  expect(receiptOf([...turn, delivered], { through: 16, end: 16 })).toBeUndefined();
  expect(receiptOf([delivered], confirmed)).toBeUndefined();
});
