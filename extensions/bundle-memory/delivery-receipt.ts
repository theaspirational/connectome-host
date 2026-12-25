import type { StoredMessage } from '@animalabs/context-manager';
import { isDeepStrictEqual } from 'node:util';

/**
 * AF's turn-end `[delivered]` receipt for the confirmed turn: AF's own row for the resident, stored next after
 * the turn's last reply (`call.end`). It says where the turn's plain speech went, or that none was to go
 * anywhere, so it is the turn's own account and no input the turn has not read.
 *
 * It is known by AF's stamp alone, never by a channel's name or by the wording. A receipt with drafts carries
 * their ids (`draftIds`), and one for words AF could not even hold carries their count (`notHeld`): those name
 * something the resident may still have to act on, so the exact stamp leaves them out and they wait for the
 * turn that reads them. A failed send is a row of another kind, stored before this one, and waits too. A reply the
 * console showed leaves no row at all (AF's `speechSurfaces`).
 */
export function turnDeliveryReceipt(
  rows: readonly StoredMessage[], own: string, call: { end: number },
): StoredMessage | undefined {
  const receipt = rows.find((m) => m.sequence > call.end);
  if (receipt?.participant !== 'user' || receipt.content.length !== 1 || receipt.content[0]?.type !== 'text') return;
  if (isDeepStrictEqual(receipt.metadata, { system: true, kind: 'delivery-receipt', audience: [own], ownRowOf: own })) return receipt;
}
