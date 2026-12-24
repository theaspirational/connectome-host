/**
 * Whether a request opens with one already sent, so the input its provider
 * reported for that one can stand for the opening (nativeReview.v1AutoStart).
 *
 * No package holds both sides of this comparison: the request guard sees what
 * was handed to the adapter, and the framework gives the Host the next
 * request (an ordinary start at admission, or a private pass's base) before
 * it is sent. Digests only are kept, in memory only. Anything that cannot be
 * shown to be the same is not: the caller then counts the whole request.
 */
import { createHash } from 'node:crypto';
import { OpenAIResponsesFormatter, type NormalizedMessage, type NormalizedRequest } from '@animalabs/membrane';
import { canonicalJson } from './native-review.js';

const RESPONSES_ROUTES: ReadonlySet<string> = new Set(['openai-responses', 'openai-codex']);
/**
 * The recipe providers whose membrane adapter declares how its input count
 * treats cached tokens (`usageCacheConvention`). For any other, a reported
 * input may count them twice or not at all.
 */
const READABLE_ROUTES: ReadonlySet<string> = new Set([...RESPONSES_ROUTES, 'anthropic', 'bedrock']);

export interface SentRequest {
  /** Route and everything of the request but its messages: model, settings, system, tools in order. */
  readonly head: string;
  /** Its input in order: the wire items on a Responses route, else the normalized messages. */
  readonly input: readonly string[];
}

/**
 * A message as input. Its cache marker is none, and moves on with each request (planCacheMarkers), so the same
 * message marked in one request and not in the next is still the same.
 */
const unmarked = ({ cacheBreakpoint: _marker, ...message }: NormalizedMessage): unknown => message;

const digest = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex');

/** The digest of what `request` holds beside its messages; null on a route with no usable reading, or where it can't be taken. */
export function requestHead(route: string | undefined, request: Readonly<Partial<NormalizedRequest>>): string | null {
  if (route === undefined || !READABLE_ROUTES.has(route)) return null;
  const { messages: _messages, ...rest } = request;
  try {
    return digest({ route, request: rest });
  } catch {
    return null;
  }
}

/**
 * A request the guard saw, as handed to the adapter (`raw`) and as assembled
 * (`normalized`). On a Responses route `raw` holds the input of every round.
 * Elsewhere a continuation round's own messages are not visible (`normalized`
 * stays the one the stream opened with), so only an opening round is known.
 */
export function sentRequest(
  route: string | undefined, raw: unknown, normalized: Readonly<NormalizedRequest>, opening: boolean,
): SentRequest | null {
  const head = requestHead(route, normalized);
  if (head === null) return null;
  const input: unknown = RESPONSES_ROUTES.has(route!) ? (raw as { messages?: unknown } | null)?.messages
    : opening ? normalized.messages.map(unmarked) : undefined;
  if (!Array.isArray(input) || input.length === 0) return null;
  try {
    return { head, input: input.map(digest) };
  } catch {
    return null;
  }
}

const responsesFormatter = new OpenAIResponsesFormatter();

/** What one message is on the wire of `route`, in the form `sentRequest` takes. */
function inputOf(route: string, request: Readonly<Partial<NormalizedRequest>>, message: NormalizedMessage): readonly unknown[] {
  if (!RESPONSES_ROUTES.has(route)) return [unmarked(message)];
  if (request.assistantParticipant === undefined) throw new Error('the request does not name its assistant');
  return responsesFormatter.buildMessages([message], {
    participantMode: 'multiuser', assistantParticipant: request.assistantParticipant,
  }).messages;
}

/**
 * The messages of `request` after the whole of `sent`, or null unless
 * `request` has the same head and opens with all of its input, unchanged and
 * in order, ending where one of its messages ends.
 */
export function messagesAfter(
  sent: SentRequest, route: string | undefined, request: Readonly<Partial<NormalizedRequest>>,
): NormalizedMessage[] | null {
  if (route === undefined || requestHead(route, request) !== sent.head) return null;
  const messages = request.messages ?? [];
  let at = 0;
  try {
    for (const [i, message] of messages.entries()) {
      if (at === sent.input.length) return messages.slice(i);
      for (const item of inputOf(route, request, message)) {
        if (at === sent.input.length || digest(item) !== sent.input[at]) return null;
        at++;
      }
    }
  } catch {
    return null;
  }
  return at === sent.input.length ? [] : null;
}
