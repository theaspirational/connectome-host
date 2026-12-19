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
