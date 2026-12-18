/**
 * nativeReview.v1HandoffWake: the one message the Host stores, and the one turn it asks for, after a credited
 * Review left a handoff for the next window and nobody has woken the resident since.
 * The window is opened by the first ordinary turn after the credit, so this turn is the one that opens it:
 * the resident then reads the handoff with this message after it.
 */
import type { Sequence } from '@animalabs/context-manager';
import { DEFAULT_REVIEW_PROMPTS } from './review-prompts.js';

/** The module's own event: the bound strategy asks, the module stores the row and requests the turn. */
export const V1_HANDOFF_WAKE_EVENT = 'bundle-memory:handoff-wake';
/** `metadata.kind` of the stored row (a framework-style marker: `system: true`, not said by anyone). */
export const V1_HANDOFF_WAKE_KIND = 'bundle-memory-handoff-wake';
/** How often the Host asks for the turn of one window move, restarts included. */
export const V1_HANDOFF_WAKE_MAX_ASKS = 2;
/** After an ask that could not be handed to the framework, the pause before the next one. */
export const V1_HANDOFF_WAKE_PAUSE_MS = 60_000;

/**
 * The stored text, as the Host words it (prompts.handoffWake). Fixed per recipe: nothing of the handoff, the
 * conversation or the bundle is in it.
 */
export const V1_HANDOFF_WAKE_TEXT = DEFAULT_REVIEW_PROMPTS.text('handoffWake');

/** The row of one window move's wake: `through` is the credited boundary the move was owed for. */
export function handoffWakeMessage(through: Sequence, text: string = V1_HANDOFF_WAKE_TEXT): {
  participant: string;
  content: Array<{ type: 'text'; text: string }>;
  metadata: Record<string, unknown>;
} {
  return {
    participant: 'user',
    content: [{ type: 'text', text }],
    metadata: { system: true, kind: V1_HANDOFF_WAKE_KIND, through },
  };
}
