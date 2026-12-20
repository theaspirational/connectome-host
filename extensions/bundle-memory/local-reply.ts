import type { StoredMessage } from '@animalabs/context-manager';
import { isDeepStrictEqual } from 'node:util';

// AF records this constant even when plain speech answers an attached
// terminal. No channel was involved. Match the pinned AF contract exactly:
// a new wording or extra metadata means we wait for an ordinary turn.
const reason = 'this turn came from no channel, and it had no home or recent channel to reply in; ' +
  'if it should have had one, ask whoever runs this host';

export function localReplyStatus(
  rows: readonly StoredMessage[], own: string,
  call: { through: number; end: number; read: ReadonlyMap<string, string> },
): StoredMessage | undefined {
  const input = rows.at(-3);
  const answer = rows.at(-2);
  const status = rows.at(-1);
  if (!input || !answer || !status || input.sequence !== call.through || !call.read.has(input.id) ||
      input.participant !== 'user' || answer.sequence <= call.through || answer.sequence !== call.end ||
      status.sequence <= call.end || status.participant !== 'user') return;
  const source = (input.metadata as { inboundSource?: { acceptedAt?: unknown } } | undefined)?.inboundSource;
  if (!Number.isSafeInteger(source?.acceptedAt) || !isDeepStrictEqual(input.metadata, {
    inboundSource: { kind: 'surface', surface: 'tui', acceptedAt: source?.acceptedAt }, audience: [own],
  })) return;
  if (answer.participant !== own || !isDeepStrictEqual(answer.metadata, { audience: [own], ownRowOf: own })) return;
  const block = answer.content[0];
  if (answer.content.length !== 1 || block?.type !== 'text' || !block.text?.trim()) return;
  const textLen = block.text.length;
  if (!isDeepStrictEqual(status.metadata, {
    system: true, kind: 'discord-send-failed', channelId: '', reason, textLen, outcome: 'failed', audience: [own],
  })) return;
  const text = `[send-undeliverable] Your previous reply (${textLen} chars) had no channel to go to — ${reason}. ` +
    'This is a routing/configuration situation, not a channel failure. This route delivered it nowhere; ' +
    'if another surface showed it (a reply thread, the console), that copy stands. It is saved in your archive.';
  if (isDeepStrictEqual(status.content, [{ type: 'text', text }])) return status;
}

// AF's turn-end `[delivered]` receipt under proseRouting=disabled. AF posted no plain speech to any channel,
// held no draft and kept nothing private. The receipt only counts the segments left in the transcript.
// Match the pinned AF wording exactly. A shown channel, a draft, a private note or any other text means
// we wait for an ordinary turn.
const disabledReceipt = new RegExp('^\\[delivered\\] plain speech → no channel — [1-9][0-9]* plain-speech ' +
  'segment\\(s\\) kept in the transcript \\(proseRouting=disabled — post to a channel only with an explicit send tool\\)$');

/**
 * AF stores this receipt as the agent's own row after the turn's answered-request receipt. It therefore
 * follows the confirmed turn's last reply (`call.end`) directly, with no row in between. Its metadata is
 * exactly the system delivery-receipt stamp for this agent, with no draft ids. It records that nothing
 * was delivered. It stays in the window that Review reads.
 */
export function disabledProseReceipt(
  rows: readonly StoredMessage[], own: string,
  call: { through: number; end: number },
): StoredMessage | undefined {
  const answer = rows.at(-2);
  const receipt = rows.at(-1);
  if (!answer || !receipt || answer.sequence <= call.through || answer.sequence !== call.end ||
      receipt.sequence <= call.end || receipt.participant !== 'user') return;
  const answerMeta = answer.metadata as Record<string, unknown> | undefined;
  if (answer.participant !== own || answerMeta?.ownRowOf !== own || answerMeta.contextInjection !== undefined ||
      answer.content.some((block) => block.type === 'tool_use') ||
      !answer.content.some((block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')) return;
  if (!isDeepStrictEqual(receipt.metadata, { system: true, kind: 'delivery-receipt', audience: [own], ownRowOf: own })) return;
  const block = receipt.content[0];
  if (receipt.content.length === 1 && block?.type === 'text' && typeof block.text === 'string' &&
      disabledReceipt.test(block.text)) return receipt;
}
