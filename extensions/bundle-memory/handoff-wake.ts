/**
 * nativeReview.v1HandoffWake: the one message the Host stores, and the one turn it asks for, after a credited
 * Review left a handoff for the next window and nobody has woken the resident since.
 * The window is opened by the first ordinary turn after the credit, so this turn is the one that opens it:
 * the resident then reads the handoff with this message after it.
 */
import type { Sequence } from '@animalabs/context-manager';

/** The module's own event: the bound strategy asks, the module stores the row and requests the turn. */
export const V1_HANDOFF_WAKE_EVENT = 'bundle-memory:handoff-wake';
/** `metadata.kind` of the stored row (a framework-style marker: `system: true`, not said by anyone). */
export const V1_HANDOFF_WAKE_KIND = 'bundle-memory-handoff-wake';
/** How often the Host asks for the turn of one window move, restarts included. */
export const V1_HANDOFF_WAKE_MAX_ASKS = 2;
/** After an ask that could not be handed to the framework, the pause before the next one. */
export const V1_HANDOFF_WAKE_PAUSE_MS = 60_000;

/** The stored text. Fixed: nothing of the handoff, the conversation or the bundle is in it. */
export const V1_HANDOFF_WAKE_TEXT =
  '[memory-window] Automatic wake from the Host after your memory window was renewed. Nobody wrote to you: ' +
  'this is not a message from a user and it asks for nothing new. Read the handoff at the start of this ' +
  'window. If it names an unfinished step that a user already asked for and that needs no new decision from ' +
  'anyone, continue that step. If there is no such step, end this turn without a reply and without a tool ' +
  'call. Do not repeat an action that is already done; if the outcome of an earlier action is unknown, check ' +
  'it before anything else.';

/** The row of one window move's wake: `through` is the credited boundary the move was owed for. */
export function handoffWakeMessage(through: Sequence): {
  participant: string;
  content: Array<{ type: 'text'; text: string }>;
  metadata: Record<string, unknown>;
} {
  return {
    participant: 'user',
    content: [{ type: 'text', text: V1_HANDOFF_WAKE_TEXT }],
    metadata: { system: true, kind: V1_HANDOFF_WAKE_KIND, through },
  };
}
