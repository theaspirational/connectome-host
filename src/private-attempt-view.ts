// Which resident Membranes the Host registers as supported private-attempt
// views (private-provider-attempt.ts registerPrivateAttemptView), for an
// extension module's background private rounds. Both supported paths keep a private attempt's
// payloads out of their provider log and its error text from their observers:
//
// - a LoggingProviderAdapter whose inner adapter proves a finished response
//   (supportsPrivateAttempts: membrane's OpenAIResponsesAPIAdapter, i.e.
//   Codex and the Responses API), whatever its formatter, registered on its
//   fixed structure (privateAttemptsEligible: Codex with a fixed gate token
//   or the in-memory snapshot of the Host's own sign-in, without starting or
//   awaiting login or refresh). Fast mode is checked at each call. Over openrouter,
//   openai-compatible or mock it is not registered: their stop token
//   ('stop') is bound to no protocol reader here, so the pass is declined
//   before anything is sent rather than failing every answer after it;
// - a LoggingAnthropicAdapter (the ordinary Anthropic Messages route) with
//   membrane's native formatter only. The XML formatter (recipe
//   `formatter: 'anthropic-xml'`) replays raw XML in place of the normalized
//   fields, and the adapter itself refuses a private attempt on a request
//   that is not native Messages. It must also have found membrane's
//   per-request session seam, through which it reads the private stream
//   (private-messages-gate.ts).
//
// Every other adapter (Bedrock, anything unrecognized) is not registered, so
// the pass is declined before anything is sent. The Membrane's only request
// hooks must be the extensions' refusal guards (src/index.ts), and it must
// carry hostMembraneRegistry() (registerPrivateAttemptView declines one
// without it), which keeps a private round out of membrane's unpriced-model
// warning.

import { NativeFormatter } from '@animalabs/membrane';
import { LoggingAnthropicAdapter } from './logging-adapter.js';
import { LoggingProviderAdapter } from './logging-provider-wrapper.js';

export function supportsPrivateAttemptView(adapter: unknown, formatter: unknown): boolean {
  // Structural eligibility only: a mode that changes at run time (Codex
  // fast mode) is checked at each private call's start, where the attempt
  // is refused before sending.
  if (adapter instanceof LoggingProviderAdapter) return adapter.privateAttemptsEligible;
  return adapter instanceof LoggingAnthropicAdapter && adapter.supportsPrivateAttempts && formatter instanceof NativeFormatter;
}
