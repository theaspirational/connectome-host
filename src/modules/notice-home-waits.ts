/** Provider waits as the service home reads them: agent-framework's own
 * listing (`providerWaitSnapshot`), reduced to typed values. A wait is a
 * provider's stated retry-after, kept per agent and model across restarts;
 * while it binds, the framework makes no call to that model for that agent.
 *
 * The home publishes a model name, two instants and a fixed reason class. The
 * provider's own words (the listing's `reason`, an alert's message) are never
 * published: they stay in the host's logs. */
import { createHash } from 'node:crypto';
import type { MembraneErrorType } from '@animalabs/membrane';

/** A model name the home prints and accepts in a command: one token of these
 * characters. `*` (the framework's "every model") never matches. */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]+=_-]{0,127}$/;
// Accept the old syntax so an already-posted ID answers stale rather than help. It never matches a new ID.
export const WAIT_ID = /^(?:w2-[A-Za-z0-9_-]{43}|w-[0-9a-f]{8})$/;
/** The framework's name for every model: the hold that stands for unreadable recorded waits. */
const EVERY_MODEL = '*';
/** agent-framework alerts on a wait stated for longer than this, or with no usable end (PROVIDER_WAIT_ALERT_MS). */
const LONG_WAIT_MS = 60 * 60_000;

export interface ListedWait {
  model: string;
  /** Epoch ms before which no call is made; null holds until released. */
  until: number | null;
  setAt: number;
  /** Names this exact wait: a changed deadline is another ID. */
  id: string;
}
export interface WaitListing {
  /** This agent's waits on models the home can name. */
  waits: ListedWait[];
  /** This agent's waits on a model name the home will not print; never releasable from the home. */
  unnamed: number;
  /** Every model of this agent is held: the recorded waits are unreadable. Never releasable from the home. */
  everyModel: boolean;
}
/** What the provider stated, as agent-framework classified it. */
export interface StatedReason { type: MembraneErrorType; status: number | null; retryAfterMs: number | null }
const ERROR_TYPES = [
  'rate_limit', 'context_length', 'invalid_request', 'auth', 'server', 'network',
  'timeout', 'abort', 'safety', 'unsupported', 'unknown',
] as const satisfies readonly MembraneErrorType[];

/** Rebuild safe fields at both boundaries (provider alert and previous host journal). */
export function safeStatedReason(value: unknown): StatedReason | null {
  if (!value || typeof value !== 'object') return null;
  const { type, status, retryAfterMs } = value as Record<string, unknown>;
  if (typeof type !== 'string') return null;
  return {
    type: ERROR_TYPES.find((known) => known === type) ?? 'unknown',
    status: typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    retryAfterMs: typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? Math.round(retryAfterMs) : null,
  };
}

const instant = (v: unknown): number | undefined => {
  const ms = typeof v === 'string' && v.length <= 40 ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
};

export const waitId = (agent: string, model: string, until: number | null, setAt: number): string =>
  // Hash the complete listing identity, without truncation. Base64url keeps even the longest shared-stream command within 256 chars.
  `w2-${createHash('sha256').update(JSON.stringify([agent, model, until, setAt])).digest('base64url')}`;

/** One agent's waits from the framework's listing. null when there is no
 * listing or any row cannot be read: unknown, never "no waits". */
export function readWaits(raw: unknown, agent: string): WaitListing | null {
  if (!Array.isArray(raw)) return null;
  const listing: WaitListing = { waits: [], unnamed: 0, everyModel: false };
  for (const row of raw as Array<Record<string, unknown> | null>) {
    if (!row || typeof row !== 'object' || typeof row.agent !== 'string' || typeof row.model !== 'string') return null;
    if (row.agent !== agent && !(row.agent === EVERY_MODEL && row.model === EVERY_MODEL)) continue;
    const until = row.until === null ? null : instant(row.until);
    const setAt = instant(row.setAt);
    if (until === undefined || setAt === undefined) return null;
    if (row.model === EVERY_MODEL) listing.everyModel = true;
    else if (!MODEL_NAME.test(row.model)) listing.unnamed++;
    else listing.waits.push({ model: row.model, until, setAt, id: waitId(agent, row.model, until, setAt) });
  }
  return listing;
}

/** How many waits the listing holds for agents other than this one; null when unknown. The row that stands for
 * unreadable records (agent `*`) is no agent's wait. */
export function otherAgentsWaits(raw: unknown, agent: string): number | null {
  if (!Array.isArray(raw) || raw.some((row) => !row || typeof row !== 'object' || typeof row.agent !== 'string')) return null;
  return raw.filter((row) => row.agent !== agent && row.agent !== EVERY_MODEL).length;
}

/** A wait the framework itself alerts on when it first binds. Shorter ones are pacing. */
export const longWait = (w: ListedWait): boolean => w.until === null || w.until - w.setAt > LONG_WAIT_MS;

/** The class, HTTP status and stated wait from the framework's own alert
 * wording, `provider wait on <model> holds until <when> (<type>[ HTTP <status>],
 * retry-after <n>ms: <the provider's words>)`. Matched against that shape and
 * nothing else, as a refusal is; the words after the colon are not read. */
export function statedReason(message: unknown, model: string): StatedReason | null {
  const prefix = `provider wait on ${model} holds until `;
  if (typeof message !== 'string' || !message.startsWith(prefix)) return null;
  const m = /^(?:[0-9T:.Z-]{20,30}|an operator releases it \(the stated wait cannot be represented as an instant\)) \(([^\s(),]{1,64})(?: HTTP ([1-5][0-9]{2}))?, retry-after ([-+.0-9A-Za-z]{1,32})ms: /
    .exec(message.slice(prefix.length, prefix.length + 256));
  if (!m) return null;
  return safeStatedReason({ type: m[1], status: Number(m[2]), retryAfterMs: Number(m[3]) });
}

const iso = (ms: number) => new Date(ms).toISOString();
export const heldUntil = (w: { until: number | null }): string =>
  w.until === null ? 'held until an operator releases it (the stated wait is not a usable time)' : `held until ${iso(w.until)}`;
