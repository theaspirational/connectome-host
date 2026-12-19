/**
 * Classes of ops alerts a recipe extension registers for the service home
 * (extensions.ts registerNoticeHomeClass): the home tells an alert of such a
 * kind as the class says, under the class's own name, with fixed text the
 * class builds from typed values. Every other alert, and an alert the class
 * doesn't claim, is told as the home tells an alert of an unknown kind.
 *
 * The producer's message never enters a post or the journal: a class reads
 * it, and the alert's data, only to decide.
 */

/** An `ops:alert` trace as a class reads it. */
export interface NoticeHomeAlert {
  kind: string;
  /** The agent it names, if any. */
  agentName: string | null;
  message: string;
  data?: Record<string, unknown>;
}

/** Plain JSON values: what a class keeps on the journal's record of an alert
 *  and gets back to build its text. At most 4 KiB as JSON; a key whose value
 *  is undefined is left out. */
export type NoticeHomeDetail = string | number | boolean | null | NoticeHomeDetail[] | { [key: string]: NoticeHomeDetail };

/** What an alert of the class is. */
export interface NoticeHomeClassified {
  /** The home's name for it (the post's `<phase>: <name>` line, status and
   *  journal): lower-case letters, digits and hyphens, starting with a letter,
   *  at most 64, and none of the home's own alert kinds. */
  name: string;
  /** `incident`: tracked until the class's clear (or the agent's end);
   *  another alert of the same identity counts on it without a new post.
   *  `announcement`: one post for each alert, never tracked, no status. */
  mode: 'incident' | 'announcement';
  /** Which incident of the class this is, for the same agent (default: the
   *  name). At most 128 characters, no control characters. */
  identity?: string;
  /** Kept on the record; given back to `text`. */
  detail?: NoticeHomeDetail;
}

/** What a `<kind>-clear` alert closes. */
export interface NoticeHomeClassClear {
  /** The identities of the class's incidents for the same agent it closes; `*`: all of them. */
  closes: string[] | '*';
  /** Kept on each recovery record; given back to `text`. */
  detail?: NoticeHomeDetail;
}

/** A record of the class, as `text` reads it. */
export interface NoticeHomeClassRecord {
  phase: 'incident' | 'recovery-observed';
  name: string;
  identity: string;
  detail?: NoticeHomeDetail;
}

export interface NoticeHomeClass {
  /** The class of an alert of the registered kind, or null to tell it as an alert of an unknown kind. */
  classify(alert: NoticeHomeAlert): NoticeHomeClassified | null;
  /** For `<kind>-clear`: which of the class's incidents it closes. A clear the
   *  class claims also closes an alert of the kind told as unknown, and posts
   *  nothing when nothing it closes is tracked. Without it, or when it returns
   *  null, the clear is told as an unknown kind's. */
  clear?(alert: NoticeHomeAlert): NoticeHomeClassClear | null;
  /** Whether an alert of another kind for the same agent is already told by
   *  `incident`, an incident of this class being tracked: then it is not posted. */
  covers?(alert: NoticeHomeAlert, incident: NoticeHomeClassRecord): boolean;
  /** Fixed text added to the post of one of the class's records (its own
   *  paragraphs, under the `<phase>: <name>` line), or null for none. */
  text(record: NoticeHomeClassRecord): string | null;
}

const NAME = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_DETAIL_BYTES = 4096;

/** A plain-JSON copy of `value`, or undefined when it isn't plain JSON of at most 4 KiB. */
export function noticeHomeDetail(value: unknown): NoticeHomeDetail | undefined {
  if (value === undefined) return undefined;
  let text: string | undefined;
  try { text = JSON.stringify(value); } catch { return undefined; }
  if (text === undefined || Buffer.byteLength(text) > MAX_DETAIL_BYTES) return undefined;
  const copy = JSON.parse(text) as NoticeHomeDetail;
  // A value JSON can't keep as it is (a function, NaN, a Date) changes in the round trip.
  return JSON.stringify(copy) === text && sameJson(value, copy) ? copy : undefined;
}

function sameJson(value: unknown, copy: NoticeHomeDetail): boolean {
  if (copy === null || typeof copy !== 'object') return Object.is(value, copy);
  if (Array.isArray(copy)) return Array.isArray(value) && value.length === copy.length && copy.every((c, i) => sameJson(value[i], c));
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  // A key whose value is undefined is left out, as JSON leaves it out.
  const keys = Object.keys(value).filter(k => (value as Record<string, unknown>)[k] !== undefined);
  return keys.length === Object.keys(copy).length && keys.every(k => sameJson((value as Record<string, unknown>)[k], copy[k]!));
}

const identityOk = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128 && !/[\u0000-\u001f\u007f]/.test(v);

/** `value` as a classification, or a reason it isn't one. */
export function checkClassified(value: unknown, reserved: readonly string[]): NoticeHomeClassified | string {
  if (!value || typeof value !== 'object') return 'it returned something other than a classification or null';
  const { name, mode, identity, detail } = value as Record<string, unknown>;
  if (typeof name !== 'string' || !NAME.test(name) || reserved.includes(name)) return `its name ${JSON.stringify(name)} is not a usable name`;
  if (mode !== 'incident' && mode !== 'announcement') return 'its mode is neither incident nor announcement';
  if (identity !== undefined && !identityOk(identity)) return 'its identity is not a usable identity';
  const kept = noticeHomeDetail(detail);
  if (detail !== undefined && kept === undefined) return 'its detail is not plain JSON of at most 4 KiB';
  return { name, mode, identity: identity ?? name, ...(kept !== undefined ? { detail: kept } : {}) };
}

/** `value` as a clear, or a reason it isn't one. */
export function checkClear(value: unknown): NoticeHomeClassClear | string {
  if (!value || typeof value !== 'object') return 'it returned something other than a clear or null';
  const { closes, detail } = value as Record<string, unknown>;
  if (closes !== '*' && !(Array.isArray(closes) && closes.length <= 64 && closes.every(identityOk))) {
    return 'its closes is neither "*" nor a list of identities';
  }
  const kept = noticeHomeDetail(detail);
  if (detail !== undefined && kept === undefined) return 'its detail is not plain JSON of at most 4 KiB';
  return { closes: closes === '*' ? '*' : [...closes as string[]], ...(kept !== undefined ? { detail: kept } : {}) };
}
