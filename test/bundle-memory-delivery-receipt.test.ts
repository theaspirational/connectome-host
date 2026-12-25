import { expect, test } from 'bun:test';
import type { StoredMessage } from '@animalabs/context-manager';
import { turnDeliveryReceipt } from '../extensions/bundle-memory/delivery-receipt.js';

const audience = ['Agent'];

// The turn's input (carried), its own tool exchange with a rejected first call, the confirmed last reply and
// AF's `[delivered]` receipt, as the pinned AF stores them.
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
  return turnDeliveryReceipt(rows as StoredMessage[], 'Agent', call);
}

test('AF\'s delivery receipt directly after the confirmed last reply of the same agent\'s turn', () => {
  expect<unknown>(receiptOf([...turn, delivered])).toBe(delivered);
  // The stamp says it, not the words: any channel, any count, nothing to post, a private part.
  for (const words of ['[delivered] plain speech → #team', '[delivered] plain speech → Pat (telegram) · #team',
    '[delivered] nothing — 1 plain-speech segment(s) kept private (skip_reply, a drafts call or a private think)', 'a later wording']) {
    const worded = { ...delivered, content: [{ type: 'text', text: words }] };
    expect<unknown>(receiptOf([...turn, worded])).toBe(worded);
  }
  // What comes after it is judged on its own; the receipt stays the turn's.
  expect<unknown>(receiptOf([...turn, delivered, { ...asked, id: 'h', sequence: 22 }])).toBe(delivered);
  // Recognising it changes nothing stored: the rejected first attempt keeps its failure marker.
  expect(failed.content[0]).toEqual({ type: 'tool_result', toolUseId: 'w', content: 'memory--okfy_write is not available to Agent', isError: true });
  expect(delivered.content).toEqual([{ type: 'text', text: receiptText }]);
});

test('another shape, another agent, extra input, imitation, drafts, failures and altered metadata are not the receipt', () => {
  const withMeta = (m: Record<string, unknown>) => ({ ...delivered, metadata: m });
  const meta = delivered.metadata;
  const human = { id: 'h', sequence: 18, participant: 'User', content: [{ type: 'text', text: 'Also, Friday?' }],
    metadata: { audience, inboundSource: { kind: 'surface', surface: 'tui', acceptedAt: 2 } } };
  const cases: Record<string, unknown[]> = {
    // Another shape.
    'a second block': [...turn, { ...delivered, content: [...delivered.content, { type: 'text', text: 'more' }] }],
    'an image': [...turn, { ...delivered, content: [...delivered.content, { type: 'image' }] }],
    // Another agent.
    'another owner': [...turn, withMeta({ ...meta, ownRowOf: 'Other' })],
    'another audience': [...turn, withMeta({ ...meta, audience: ['Other'] })],
    'a shared audience': [...turn, withMeta({ ...meta, audience: ['Agent', 'Other'] })],
    // Extra human input.
    'input before it': [...turn, human, delivered],
    // Imitation.
    'a human row with the text': [...turn, { ...human, sequence: 20, content: delivered.content }],
    'the text without the stamp': [...turn, withMeta({ audience })],
    'the agent\'s own row with the text': [...turn, { ...delivered, participant: 'Agent', metadata: own }],
    // Drafts.
    'draft ids': [...turn, withMeta({ ...meta, draftOwner: 'Agent', draftIds: ['d1'] })],
    'words that could not be held': [...turn, withMeta({ ...meta, notHeld: 1 })],
    // Delivery failure.
    'a send failure before it': [...turn, { ...delivered, id: 'f', sequence: 18, metadata: { ...meta, kind: 'discord-send-failed', outcome: 'failed' } }, delivered],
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
  expect(receiptOf(turn)).toBeUndefined();
});
