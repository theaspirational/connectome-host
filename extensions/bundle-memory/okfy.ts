import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { McplServerConfig } from '@animalabs/agent-framework';
import { noteId, notesQuery } from './notes-scope.js';
import { OkfyNoAnswerError, OkfyProcess } from './okfy-process.js';
import {
  ledgerStandsText, linkPublications, PUBLICATION_SCRATCH_ENV, type LedgerBeforeWrite, type PublicationClient, type PublicationJournalSource,
} from './publication-link.js';
import { digest, SHA256_RE } from './digests.js';
export { digest };
import { AnswerCheckError, type PublicationPlan, type StagedCorePage } from './publication-plan.js';
import type { ReviewProvenanceEntry, SharedNote } from './types.js';
import { compactReviewEvidenceRef, reviewProvenanceView, type ReviewEvidenceScope } from './review-provenance.js';
import {
  FIRST_REVIEW_WRITE_TRIGGERS, reviewWriteNote, reviewWriteWire, type ReviewWriteOrigin, type ReviewWriteTrigger,
} from './write-origin.js';

export type CallTool = (
  tool: 'okfy_query' | 'okfy_show' | 'okfy_write' | 'okfy_links' | 'okfy_reorganize' | 'okfy_overview', input: Record<string, unknown>,
) => Promise<string>;

export const writableMemoryId = /^(?:core|notes)(?:\/[a-z0-9][a-z0-9_-]*)+$/;

const MAX_QUERY_TEXT_CHARS = 500;
const MAX_HIT_TITLE_CHARS = 200;
const MAX_HIT_DESCRIPTION_CHARS = 500;
const MAX_HIT_DATE_CHARS = 64;
const MAX_OMITTED_IDS = 20;
/**
 * What a Review read fetches from OKFy (characters), above the Review's own
 * show cap: enough for the Host to verify the whole file against its sha256
 * and show the Review its body without spending the cap on a legacy
 * Host-generated provenance ref. Only the Review's view leaves the Host,
 * and it is bounded by `maxChars`; a longer file stays truncated.
 */
export const REVIEW_SHOW_FETCH_MAX_CHARS = 262_144;

export interface ReviewQueryHit {
  id: string;
  type: string | null;
  title: string;
  description: string;
  score: number | null;
  view?: 'full' | 'truncated';
  stale?: boolean;
  staleReason?: string;
  /** Size of the page file in bytes, when the OKFy query reports it (okfy_query page facts). */
  bytes?: number;
  /** The page's `verified_at` frontmatter, when set and reported (UTC timestamp, or as written). */
  verifiedAt?: string;
  /** The page's `expires` frontmatter, when set and reported (UTC timestamp, or as written). */
  expires?: string;
}

export interface ReviewQueryResult {
  query: string;
  /**
   * `timeline`: the search asked for the Host's timeline records (notes/timeline/) and holds only them. Absent: the
   * search left them out.
   */
  type?: 'timeline';
  /** Review search is notes-only: `core/` is never a search hit (the active core is already in context). */
  scope?: 'notes';
  results: ReviewQueryHit[];
  omitted: string[];
  incomplete?: boolean;
  incompleteReason?: string;
  /**
   * The search reached its hit cap (or listed more lower-ranked IDs than it
   * returns): further matching notes may exist beyond the hits shown. A
   * statement of what the search did not cover, shown to the Review with the
   * result. It does not refuse a create: in a bundle larger than the cap every
   * search is capped, and a duplicate ranked below the shown hits is a known,
   * accepted risk of judging by the top hits, not a confirmed absence.
   */
  capped?: boolean;
  cappedNote?: string;
  emptyReason?: string;
}

export interface ReviewShowResult {
  id: string;
  exists: boolean;
  /** The Review's view of the file (reviewProvenanceView), at most the show cap plus a truncation marker. */
  content?: string;
  /** The FILE's sha256 (every byte, frontmatter and stored evidence included): the write base. */
  sha256?: string;
  /** The view was cut at the show cap (or the file exceeded the fetch): never a full read. */
  truncated: boolean;
  /** Set when a legacy Host-generated provenance ref was shown in compact form: its stored length. */
  provenanceCompacted?: { storedRefChars: number };
  /** The commit it was read of (ReviewPublications.head); absent: the files. */
  commit?: string;
}

function clampString(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…`;
}

/** A successful MCP call can carry an OKFy refusal as its JSON text. */
async function call(callTool: CallTool, tool: Parameters<CallTool>[0], input: Record<string, unknown>) {
  const value = JSON.parse(await callTool(tool, input));
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.error) {
    throw new Error(value?.message ?? value?.error ?? 'missing OKFy result');
  }
  return value;
}

async function readSharedNote(callTool: CallTool, note: SharedNote): Promise<string> {
  if (!noteId.test(note.id)) throw new Error('Review needs a canonical notes/ ID');
  const result = await call(callTool, 'okfy_show', { concept_id: note.id });
  if (result.id !== note.id || result.truncated || typeof result.content !== 'string' ||
      result.sha256 !== note.sha256 || digest(result.content) !== note.sha256)
    throw new Error('Review note is missing, changed or truncated');
  return result.content;
}

/** A Host timeline record (timeline-file.ts). A page elsewhere that has the type was misfiled, and is a note to find and correct. */
export function isTimelineRecord(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith('notes/timeline/');
}

/**
 * Exported for offline parsing tests with a synthetic `callTool`; production reaches it only via openReviewMemory.
 * `type: 'timeline'` searches the Host's timeline records alone (OKFy's `type` filter, and every other hit dropped);
 * without it they are left out (OKFy's `exclude_prefix`, which an OKFy without it ignores, and dropped here as well), so
 * dated records never crowd topic pages out of the hits.
 */
export async function queryMemory(
  callTool: CallTool,
  text: string,
  /** `facts`: the `facts` option is on, and its pages are no hits. */
  options?: { n?: number; maxTokens?: number; type?: 'timeline'; facts?: boolean },
  /** The version to read (ReviewPublications.head); absent: the files. Here and in the two reads below. */
  commit?: string,
): Promise<ReviewQueryResult> {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed || trimmed.length > MAX_QUERY_TEXT_CHARS) {
    throw new Error(`Review okfy_query requires non-empty text (max ${MAX_QUERY_TEXT_CHARS} chars)`);
  }
  const n = options?.n ?? 5;
  if (!Number.isSafeInteger(n) || n < 1 || n > 20) {
    throw new Error('Review okfy_query n must be an integer between 1 and 20');
  }
  const maxTokens = options?.maxTokens ?? 2000;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 200 || maxTokens > 4000) {
    throw new Error('Review okfy_query maxTokens must be an integer between 200 and 4000');
  }
  // Request slightly more than n so out-of-scope concepts (core/, dna/, protocols/) do not crowd out note hits.
  const rawLimit = Math.min(20, n + 5);
  const timeline = options?.type === 'timeline';
  if (options?.type !== undefined && !timeline) throw new Error('Review okfy_query type must be "timeline" when given');
  const value = await call(callTool, 'okfy_query', {
    text: trimmed,
    n: rawLimit,
    max_tokens: maxTokens,
    include_stale: true,
    passages: false,
    // What the agent's own search asks, so both find the same pages. An OKFy without these ignores them; its
    // rows outside the scope are dropped below.
    ...notesQuery(timeline, options?.facts),
    ...(timeline ? { type: 'timeline' } : {}),
    ...(commit ? { commit } : {}),
  });
  if (!Array.isArray(value.results)) {
    throw new Error('Review okfy_query returned malformed results');
  }
  if (value.omitted !== undefined && !Array.isArray(value.omitted)) {
    throw new Error('Review okfy_query returned malformed omitted list');
  }
  let incompleteReason: string | undefined;
  const markIncomplete = (reason: string) => {
    if (!incompleteReason) incompleteReason = reason;
  };
  const writableHits: ReviewQueryHit[] = [];
  for (const item of value.results as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') {
      markIncomplete('malformed query hit entry');
      continue;
    }
    // Notes-only search scope. A core/ concept is never a search hit: the
    // active core is already injected, and a core target is read by its
    // exact ID (`show`), which is a read, not a search. OKFy is asked for
    // notes/ alone; a row of another folder is dropped here all the same.
    if (!noteId.test(item.id)) {
      if (item.id.startsWith('notes/')) {
        markIncomplete(`non-canonical writable hit "${item.id}"`);
      }
      continue;
    }
    // Timeline records only when asked for, and then nothing else.
    if (isTimelineRecord(item.id) !== timeline) continue;
    const hit: ReviewQueryHit = {
      id: item.id,
      type: typeof item.type === 'string' ? clampString(item.type, 64) : null,
      title: clampString(item.title, MAX_HIT_TITLE_CHARS),
      description: clampString(item.description, MAX_HIT_DESCRIPTION_CHARS),
      score: typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : null,
      ...(item.view === 'full' || item.view === 'truncated' ? { view: item.view } : {}),
      ...(item.stale === true
        ? { stale: true, ...(typeof item.stale_reason === 'string' ? { staleReason: clampString(item.stale_reason, 200) } : {}) }
        : {}),
      // Page facts, only when the OKFy query reports them (feature-detected:
      // an older OKFy sends none and the hit is unchanged).
      ...(typeof item.bytes === 'number' && Number.isSafeInteger(item.bytes) && item.bytes >= 0 ? { bytes: item.bytes } : {}),
      ...(typeof item.verified_at === 'string' && item.verified_at.trim()
        ? { verifiedAt: clampString(item.verified_at, MAX_HIT_DATE_CHARS) } : {}),
      ...(typeof item.expires === 'string' && item.expires.trim()
        ? { expires: clampString(item.expires, MAX_HIT_DATE_CHARS) } : {}),
    };
    writableHits.push(hit);
  }
  const results = writableHits.slice(0, n);
  const omittedSet = new Set<string>();
  for (const extra of writableHits.slice(n)) {
    omittedSet.add(extra.id);
  }
  if (Array.isArray(value.omitted)) {
    for (const id of value.omitted) {
      if (typeof id !== 'string') {
        markIncomplete('malformed omitted hit entry');
        continue;
      }
      if (!noteId.test(id)) {
        if (id.startsWith('notes/')) {
          markIncomplete(`non-canonical omitted hit "${id}"`);
        }
        continue;
      }
      // OKFy's own filter chose it, and a timeline page is dropped from a search that did not ask for one.
      if (!timeline && isTimelineRecord(id)) continue;
      omittedSet.add(id);
    }
  }
  // Reaching the hit cap (or more omitted IDs than are listed) is the normal
  // case in any bundle larger than the cap, not a fault: the search is a
  // relevance ranking, and the Review judges duplicates against the top hits
  // it is shown. It is reported as `capped` (visible, never "complete"), and
  // only a malformed or non-canonical entry leaves the result incomplete.
  const cappedNote =
    value.results.length + (Array.isArray(value.omitted) ? value.omitted.length : 0) >= rawLimit
      ? `search reached its hit cap (${rawLimit}); more matching notes may exist beyond the hits listed, so this result does not show that no duplicate exists`
      : omittedSet.size > MAX_OMITTED_IDS
        ? `more than ${MAX_OMITTED_IDS} lower-ranked matches; not all are listed, so this result does not show that no duplicate exists`
        : undefined;
  const omitted = [...omittedSet].slice(0, MAX_OMITTED_IDS);
  const emptyReason =
    results.length === 0
      ? (typeof value.empty_reason === 'string' && value.empty_reason.trim()
          ? value.empty_reason.trim()
          : 'no-writable-match')
      : undefined;
  return {
    query: trimmed,
    ...(timeline ? { type: 'timeline' as const } : {}),
    scope: 'notes',
    results,
    omitted,
    ...(incompleteReason ? { incomplete: true, incompleteReason } : {}),
    ...(cappedNote ? { capped: true, cappedNote } : {}),
    ...(emptyReason ? { emptyReason } : {}),
  };
}

/**
 * The notes-only search scope, enforced again where the Review consumes a
 * query result (whatever client produced it): every core/ hit and omitted ID
 * is removed, so none is shown to the Review or counted as a search hit; so
 * is every timeline record unless the search asked for type "timeline", and
 * then every other hit.
 */
export function scopeReviewQueryToNotes(result: ReviewQueryResult, type?: 'timeline'): ReviewQueryResult {
  const isCore = (id: unknown) => typeof id === 'string' && (id === 'core' || id.startsWith('core/'));
  // The Host's timeline records only in a search that asked for them, and then nothing else.
  const timeline = type === 'timeline';
  return {
    ...result,
    ...(timeline ? { type: 'timeline' as const } : {}),
    scope: 'notes',
    results: result.results.filter(hit => !isCore(hit?.id) && isTimelineRecord(hit?.id) === timeline),
    omitted: (result.omitted ?? []).filter(id => !isCore(id) && (timeline || !isTimelineRecord(id))),
  };
}

async function showMemory(
  callTool: CallTool,
  conceptId: string,
  options?: { maxChars?: number },
  commit?: string,
): Promise<ReviewShowResult> {
  if (typeof conceptId !== 'string' || !writableMemoryId.test(conceptId)) {
    throw new Error('Review okfy_show requires a canonical writable core/ or notes/ concept ID');
  }
  const maxChars = options?.maxChars ?? 8000;
  if (!Number.isSafeInteger(maxChars) || maxChars < 500 || maxChars > REVIEW_SHOW_FETCH_MAX_CHARS) {
    throw new Error(`Review okfy_show maxChars must be an integer between 500 and ${REVIEW_SHOW_FETCH_MAX_CHARS}`);
  }
  const value = JSON.parse(await callTool('okfy_show', {
    concept_id: conceptId, max_chars: Math.max(maxChars, REVIEW_SHOW_FETCH_MAX_CHARS), ...(commit ? { commit } : {}),
  }));
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('missing OKFy show result');
  }
  if (typeof value.error === 'string' && value.error.length > 0) {
    // Pinned OKFy reports missing concept IDs as E_MCP_REFUSAL: concept not found: <id>.
    if (
      value.error === 'E_MCP_REFUSAL' &&
      typeof value.message === 'string' &&
      value.message.includes(`concept not found: ${conceptId}`)
    ) {
      return { id: conceptId, exists: false, truncated: false };
    }
    throw new Error(typeof value.message === 'string' && value.message ? value.message : value.error);
  }
  if (
    value.id !== conceptId ||
    typeof value.content !== 'string' ||
    typeof value.sha256 !== 'string' ||
    !SHA256_RE.test(value.sha256)
  ) {
    throw new Error(`Review okfy_show returned invalid payload for ${conceptId}`);
  }
  const fetchTruncated = value.truncated === true;
  if (!fetchTruncated && digest(value.content) !== value.sha256) {
    throw new Error(`Review note digest mismatch for ${conceptId}`);
  }
  // Only a whole file verified against its sha256 is given a compact view;
  // a file past the fetch is shown as cut, exactly as before.
  const view = fetchTruncated ? { text: value.content as string, compacted: null } : reviewProvenanceView(value.content);
  const truncated = fetchTruncated || view.text.length > maxChars;
  return {
    id: conceptId,
    exists: true,
    content: truncated ? `${view.text.slice(0, maxChars)}…[truncated at ${maxChars} chars]` : view.text,
    sha256: value.sha256,
    truncated,
    ...(commit ? { commit } : {}),
    ...(view.compacted ? { provenanceCompacted: { storedRefChars: view.compacted.storedRefChars } } : {}),
  };
}

/** One core/ or notes/ concept as the live listing shows it (okfy_overview listing=true). */
export interface ReviewListedConcept {
  id: string;
  title: string;
  /** Size of the page file in bytes, when the listing reports it. */
  bytes?: number;
}

/** The core/ and notes/ concepts on disk now, as far as the listing could read them. */
export interface ReviewListing {
  concepts: ReviewListedConcept[];
  /** Set when the listing is not the whole set: a page it could not read, a malformed row, or more than it reads. */
  incomplete?: string;
}

/** The most concepts one Review listing reads (in pages of LISTING_PAGE). */
export const MAX_REVIEW_LISTING_CONCEPTS = 10_000;
const LISTING_PAGE = 500;
const MAX_LISTED_TITLE_CHARS = 120;

/**
 * The live listing of the bundle's core/ and notes/ concepts (okfy_overview listing=true, paged), for a Review
 * tree. Every other concept (meta/, dna/, protocols/ ...) is dropped. Exported for offline tests with a synthetic
 * `callTool`. `without`: a type left out, of which there may be thousands of pages: they count for no limit here, and the pages of the
 * listing are larger, since OKFy reads the whole bundle anew for each.
 */
export async function listMemory(callTool: CallTool, commit?: string, without?: string): Promise<ReviewListing> {
  const page = without === undefined ? LISTING_PAGE : 10 * LISTING_PAGE;
  const concepts: ReviewListedConcept[] = [];
  let incomplete: string | undefined;
  let offset = 0;
  for (;;) {
    const value = await call(callTool, 'okfy_overview', { listing: true, max_items: page, offset, ...(commit ? { commit } : {}) });
    if (!Array.isArray(value.concepts)) throw new Error('Review okfy_overview listing returned malformed concepts');
    if (Array.isArray(value.unreadable) && value.unreadable.length > 0) incomplete ??= 'the store could not read every concept';
    for (const row of value.concepts as Array<Record<string, unknown>>) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string') {
        incomplete ??= 'malformed listing row';
        continue;
      }
      if (!writableMemoryId.test(row.id) || (without !== undefined && row.type === without)) continue;
      concepts.push({
        id: row.id,
        title: clampString(row.title, MAX_LISTED_TITLE_CHARS),
        ...(typeof row.bytes === 'number' && Number.isSafeInteger(row.bytes) && row.bytes >= 0 ? { bytes: row.bytes } : {}),
      });
    }
    const next = value.next_offset;
    if (next === undefined || next === null) break;
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next <= offset) {
      incomplete ??= 'malformed listing page';
      break;
    }
    if ((without === undefined ? next : concepts.length) >= MAX_REVIEW_LISTING_CONCEPTS) {
      incomplete ??= `the bundle holds more than ${MAX_REVIEW_LISTING_CONCEPTS} concepts`;
      break;
    }
    offset = next;
  }
  return { concepts, ...(incomplete ? { incomplete } : {}) };
}

/** The operation ID form the pinned OKFy accepts (`evolution.Operation`). */
export const OPERATION_ID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/** The form of an OKFy refusal code (`E_UNKNOWN_TYPE`); anything else is not taken as a code. */
export const OKFY_REFUSAL_CODE_RE = /^E_[A-Z0-9]+(?:_[A-Z0-9]+){0,7}$/;

export class OkfyWriteRefusedError extends Error {
  readonly operationId: string;
  /**
   * OKFy's own refusal code (`error`), only when it has the code form and
   * the refusal was explicit (`effect: "refused"`). Absent otherwise.
   */
  readonly okfyCode?: string;
  /** OKFy's refusal text (store text, may echo the request): local evidence only, never logged or noticed as is. */
  readonly okfyMessage?: string;
  constructor(operationId: string, detail: string, refusal?: { code?: unknown; message?: unknown }) {
    super(`Memory write not confirmed (${operationId}): ${detail}`);
    this.name = 'OkfyWriteRefusedError';
    this.operationId = operationId;
    if (typeof refusal?.code === 'string' && refusal.code.length <= 64 && OKFY_REFUSAL_CODE_RE.test(refusal.code)) {
      this.okfyCode = refusal.code;
    }
    if (typeof refusal?.message === 'string' && refusal.message) this.okfyMessage = refusal.message.slice(0, 2000);
  }
}

export class OkfyWriteAmbiguousError extends Error {
  readonly operationId: string;
  /** OKFy answered the write as published; the answer failed the Host's check (AnswerCheckError). */
  readonly answered: boolean;
  constructor(operationId: string, err: unknown) {
    super(`Memory write not confirmed (${operationId}): ${err}`);
    this.name = 'OkfyWriteAmbiguousError';
    this.operationId = operationId;
    this.answered = err instanceof AnswerCheckError;
  }
}

/**
 * The `okfy_write` request of one Review write, from its recorded parts alone: the same operation, body,
 * base, provenance and origin always give the same request. OKFy binds an operation ID to its whole request
 * (the note included) and answers the same ID with another request as a conflict, so nothing here may
 * depend on anything but the record. `origin` (write-origin.ts) becomes the `note`, one fixed line for
 * OKFy's log; without a record the key is absent and the request is the one it always was.
 * `structured` is recorded with the plan too (ReviewWriteJournal.originStructured): the same record is also
 * sent as OKFy's field `write_origin`, from which OKFy forms the commit subject. An OKFy that does not list the
 * field is never sent it: it would drop the key unread and bind the operation to a request without it.
 */
export function okfyWriteInput(operation: string, id: string, content: string, base: string,
                               provenance: ReviewProvenanceEntry[], scope?: ReviewEvidenceScope,
                               origin?: ReviewWriteOrigin, structured = false): Record<string, unknown> {
  const note = reviewWriteNote(origin);
  const wire = structured ? reviewWriteWire(origin) : undefined;
  return {
    actor: 'memory-review/1', operation_id: operation, concept_id: id, expect_sha256: base,
    // Bounded for any span (review-provenance.ts); the stored ref replaces the concept's previous one.
    content, evidence: { kind: 'external-source', ref: compactReviewEvidenceRef(provenance, scope) },
    ...(note !== undefined ? { note } : {}),
    ...(wire !== undefined ? { write_origin: wire } : {}),
  };
}

/**
 * True when a `tools/list` inventory shows that `okfy_write` takes the field `write_origin`: the tool's own input
 * schema lists it. Anything else (no such tool, no schema, an inventory that is not a list) is false. With a
 * trigger that not every such OKFy knows (write-origin.ts, FIRST_REVIEW_WRITE_TRIGGERS), also only when the tool's
 * description names it in its list of triggers (`trigger: early|cache-ttl|...`).
 */
export function okfyWriteTakesOrigin(tools: unknown, trigger?: ReviewWriteTrigger): boolean {
  if (!Array.isArray(tools)) return false;
  const tool = tools.find(t => t !== null && typeof t === 'object' && (t as { name?: unknown }).name === 'okfy_write');
  const schema = (tool as { inputSchema?: unknown } | undefined)?.inputSchema;
  const properties = schema !== null && typeof schema === 'object' ? (schema as { properties?: unknown }).properties : undefined;
  if (!(properties !== null && typeof properties === 'object' && !Array.isArray(properties) && Object.hasOwn(properties, 'write_origin'))) {
    return false;
  }
  if (trigger === undefined || FIRST_REVIEW_WRITE_TRIGGERS.includes(trigger)) return true;
  const description = (tool as { description?: unknown }).description;
  const listed = typeof description === 'string' ? /trigger:\s*([a-z|-]+)/.exec(description)?.[1] : undefined;
  return listed !== undefined && listed.split('|').includes(trigger);
}

async function writeMemory(callTool: CallTool, id: string, content: string, base: string,
                                  provenance: ReviewProvenanceEntry[], operationId?: string, scope?: ReviewEvidenceScope,
                                  origin?: ReviewWriteOrigin, structured = false) {
  if (!writableMemoryId.test(id) || !content.trim()) throw new Error('Review needs a writable memory ID and nonempty body');
  if (operationId !== undefined && !OPERATION_ID_RE.test(operationId)) {
    throw new Error('Review write operation ID must be a lowercase hyphenated UUID');
  }
  // A caller that recorded the operation durably before this dispatch supplies
  // its ID; the request then carries exactly the recorded identity.
  const operation = operationId ?? randomUUID();
  try {
    const value = JSON.parse(await callTool('okfy_write', okfyWriteInput(operation, id, content, base, provenance, scope, origin, structured)));
    if (value && typeof value === 'object' && !Array.isArray(value) &&
        typeof value.error === 'string' && value.error.length > 0 &&
        value.error !== 'E_MEMORY_UNCERTAIN' &&
        value.persisted !== true &&
        (value.effect === undefined || value.effect === 'refused')) {
      throw new OkfyWriteRefusedError(
        operation,
        typeof value.message === 'string' && value.message ? value.message : value.error,
        // Only an explicit refusal names its code: a refusal without `effect` stays uncoded.
        value.effect === 'refused' ? { code: value.error, message: value.message } : undefined,
      );
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.error) {
      throw new Error(
        typeof value?.message === 'string' && value.message
          ? value.message
          : typeof value?.error === 'string' && value.error
            ? value.error
            : 'missing OKFy result',
      );
    }
    const version = value.versions?.[id];
    if (value.channel !== 'direct' || value.effect !== 'committed' || value.persisted !== true ||
        value.operation_id !== operation || value.bases?.[id] !== base ||
        typeof value.commit !== 'string' || !/^[0-9a-f]{40,64}$/.test(value.commit) ||
        typeof version !== 'string' || !/^[0-9a-f]{64}$/.test(version))
      throw new AnswerCheckError('no confirmed OKFy direct receipt');
    return { commit: value.commit, sha256: version };
  } catch (err) {
    if (err instanceof OkfyWriteRefusedError) throw err;
    throw new OkfyWriteAmbiguousError(operation, err);
  }
}

/** An idle Review delete the store will not make, said before anything was sent (a link to the page, no delete action). */
export class OkfyDeleteRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OkfyDeleteRefusedError';
  }
}

/** The ids of the pages that link to a page (okfy_links), each a writable id. */
async function backlinksOf(callTool: CallTool, id: string): Promise<string[]> {
  const value = await call(callTool, 'okfy_links', { concept_id: id });
  if (value.id !== id || !Array.isArray(value.backlinks) ||
      !value.backlinks.every((b: unknown) => typeof b === 'string' && b.length > 0)) {
    throw new Error(`Review okfy_links returned invalid payload for ${id}`);
  }
  return value.backlinks as string[];
}

/**
 * The `bases` of an idle Review delete of `id` (okfy_reorganize action "delete"): the page's own base, and,
 * when `replacedBy` names the page that replaces it, the current sha256 of each other page that links to it,
 * `replacedBy` too when it does (OKFy rewrites those links to `replacedBy`, and takes exactly the pages it
 * changes as bases). With no `replacedBy`, a page that still links to `id` refuses the delete here, before
 * anything is sent; so does a core/ page that links to it, since an idle delete changes notes/ only. Read just
 * before the request, so the request recorded in the journal is the one sent; OKFy checks every base again.
 */
async function deleteBases(callTool: CallTool, id: string, base: string, replacedBy?: string,
                           writtenFirst: ReadonlySet<string> = new Set()): Promise<Record<string, string>> {
  // `writtenFirst`: pages the same plan writes before the delete. Before the plan, their links are not yet the
  // ones the delete will meet, so they are left to the read just before the delete.
  const linking = (await backlinksOf(callTool, id)).filter(b => b !== id && !writtenFirst.has(b));
  if (replacedBy === undefined) {
    if (linking.length > 0) {
      throw new OkfyDeleteRefusedError(`${linking[0]} links to ${id}; name the page that replaces it`);
    }
    return { [id]: base };
  }
  const bases: Record<string, string> = { [id]: base };
  for (const b of [...linking].sort()) {
    if (!writableMemoryId.test(b) || !b.startsWith('notes/')) {
      throw new OkfyDeleteRefusedError(`${b} links to ${id} and is not a notes/ page the Review may change`);
    }
    const shown = await showMemory(callTool, b, { maxChars: 500 });
    if (!shown.exists || typeof shown.sha256 !== 'string') throw new Error(`Review could not read ${b}, which links to ${id}`);
    bases[b] = shown.sha256;
  }
  return bases;
}

/**
 * The journal's `requestSha256` of an idle Review delete: sha256 of its canonical request (the action, the
 * page, the page that replaces it and every base, keys sorted). A digest, never the request.
 */
export function reviewDeleteRequestSha256(source: string, bases: Record<string, string>, destination?: string): string {
  const sorted = Object.fromEntries(Object.entries(bases).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return digest(JSON.stringify({ action: 'delete', bases: sorted, destination: destination ?? null, source }));
}

/** The `okfy_reorganize` request of one idle Review delete, from its recorded parts alone. */
export function okfyDeleteInput(operation: string, id: string, bases: Record<string, string>, replacedBy?: string): Record<string, unknown> {
  return {
    action: 'delete', source: id, bases, operation_id: operation, actor: 'memory-review/1',
    ...(replacedBy !== undefined ? { destination: replacedBy } : {}),
  };
}

async function deleteMemory(callTool: CallTool, id: string, bases: Record<string, string>, operationId: string,
                            replacedBy?: string): Promise<{ commit: string }> {
  if (!writableMemoryId.test(id) || !id.startsWith('notes/')) throw new Error('Review may delete only a notes/ page');
  if (!OPERATION_ID_RE.test(operationId)) throw new Error('Review delete operation ID must be a lowercase hyphenated UUID');
  try {
    const value = JSON.parse(await callTool('okfy_reorganize', okfyDeleteInput(operationId, id, bases, replacedBy)));
    if (value && typeof value === 'object' && !Array.isArray(value) &&
        typeof value.error === 'string' && value.error.length > 0 &&
        value.error !== 'E_MEMORY_UNCERTAIN' && value.persisted !== true &&
        (value.effect === undefined || value.effect === 'refused')) {
      throw new OkfyWriteRefusedError(
        operationId,
        typeof value.message === 'string' && value.message ? value.message : value.error,
        value.effect === 'refused' ? { code: value.error, message: value.message } : undefined,
      );
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.error) {
      throw new Error(typeof value?.message === 'string' && value.message ? value.message : 'missing OKFy result');
    }
    if (value.channel !== 'direct' || value.effect !== 'committed' || value.persisted !== true ||
        value.operation_id !== operationId || value.bases?.[id] !== bases[id] ||
        (value.versions && Object.hasOwn(value.versions, id) && value.versions[id] !== 'absent') ||
        typeof value.commit !== 'string' || !/^[0-9a-f]{40,64}$/.test(value.commit)) {
      throw new AnswerCheckError('no confirmed OKFy direct delete receipt');
    }
    return { commit: value.commit };
  } catch (err) {
    if (err instanceof OkfyWriteRefusedError) throw err;
    throw new OkfyWriteAmbiguousError(operationId, err);
  }
}

/**
 * True when a `tools/list` inventory shows an `okfy_reorganize` that deletes (its description lists the action
 * `delete`) and an `okfy_links`: an idle Review may then plan a delete. Anything else is false.
 */
export function okfyTakesDelete(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false;
  const named = (name: string) => tools.find(t => t !== null && typeof t === 'object' && (t as { name?: unknown }).name === name) as
    { description?: unknown } | undefined;
  const reorganize = named('okfy_reorganize');
  const description = typeof reorganize?.description === 'string' ? reorganize.description : '';
  const actions = /action=([a-z|]+)/.exec(description)?.[1]?.split('|') ?? [];
  return actions.includes('delete') && named('okfy_links') !== undefined;
}

/** An idle Review move the store will not make, said before anything was sent (a page it may not change links to it). */
export class OkfyMoveRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OkfyMoveRefusedError';
  }
}

/**
 * The `bases` of an idle Review move of `id` to the new page `destination` (okfy_reorganize action "move"): the
 * page's own base, `destination` as `absent` (a move creates it), and the current sha256 of each other page that
 * links to `id` (OKFy rewrites those links to `destination` and takes exactly the pages it changes as bases). A
 * page that links to `id` and is not a notes/ page refuses the move here, before anything is sent: an idle Review
 * changes notes/ only. Read just before the request, as for a delete; OKFy checks every base again.
 */
export async function moveBases(callTool: CallTool, id: string, base: string, destination: string,
                         writtenFirst: ReadonlySet<string> = new Set()): Promise<Record<string, string>> {
  const linking = (await backlinksOf(callTool, id)).filter(b => b !== id && !writtenFirst.has(b));
  const bases: Record<string, string> = { [id]: base, [destination]: 'absent' };
  for (const b of [...linking].sort()) {
    if (b === destination) throw new OkfyMoveRefusedError(`${destination} already links to ${id} and so is not a new page`);
    if (!writableMemoryId.test(b) || !b.startsWith('notes/')) {
      throw new OkfyMoveRefusedError(`${b} links to ${id} and is not a notes/ page the Review may change`);
    }
    const shown = await showMemory(callTool, b, { maxChars: 500 });
    if (!shown.exists || typeof shown.sha256 !== 'string') throw new Error(`Review could not read ${b}, which links to ${id}`);
    bases[b] = shown.sha256;
  }
  return bases;
}

/** The journal's `requestSha256` of an idle Review move: sha256 of its canonical request (keys sorted). A digest only. */
export function reviewMoveRequestSha256(source: string, bases: Record<string, string>, destination: string): string {
  const sorted = Object.fromEntries(Object.entries(bases).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return digest(JSON.stringify({ action: 'move', bases: sorted, destination, source }));
}

/** The `okfy_reorganize` request of one idle Review move, from its recorded parts alone. */
export function okfyMoveInput(operation: string, id: string, bases: Record<string, string>, destination: string): Record<string, unknown> {
  return { action: 'move', source: id, destination, bases, operation_id: operation, actor: 'memory-review/1' };
}

export async function moveMemory(callTool: CallTool, id: string, bases: Record<string, string>, operationId: string,
                          destination: string): Promise<{ commit: string; sha256: string }> {
  if (!writableMemoryId.test(id) || !id.startsWith('notes/') || !writableMemoryId.test(destination) ||
      !destination.startsWith('notes/') || destination === id) {
    throw new Error('Review may move only a notes/ page to another notes/ page');
  }
  if (!OPERATION_ID_RE.test(operationId)) throw new Error('Review move operation ID must be a lowercase hyphenated UUID');
  try {
    const value = JSON.parse(await callTool('okfy_reorganize', okfyMoveInput(operationId, id, bases, destination)));
    if (value && typeof value === 'object' && !Array.isArray(value) &&
        typeof value.error === 'string' && value.error.length > 0 &&
        value.error !== 'E_MEMORY_UNCERTAIN' && value.persisted !== true &&
        (value.effect === undefined || value.effect === 'refused')) {
      throw new OkfyWriteRefusedError(
        operationId,
        typeof value.message === 'string' && value.message ? value.message : value.error,
        value.effect === 'refused' ? { code: value.error, message: value.message } : undefined,
      );
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.error) {
      throw new Error(typeof value?.message === 'string' && value.message ? value.message : 'missing OKFy result');
    }
    const version = value.versions?.[destination];
    if (value.channel !== 'direct' || value.effect !== 'committed' || value.persisted !== true ||
        value.operation_id !== operationId || value.bases?.[id] !== bases[id] ||
        (value.versions && Object.hasOwn(value.versions, id) && value.versions[id] !== 'absent') ||
        typeof version !== 'string' || !/^[0-9a-f]{64}$/.test(version) ||
        typeof value.commit !== 'string' || !/^[0-9a-f]{40,64}$/.test(value.commit)) {
      throw new AnswerCheckError('no confirmed OKFy direct move receipt');
    }
    return { commit: value.commit, sha256: version };
  } catch (err) {
    if (err instanceof OkfyWriteRefusedError) throw err;
    throw new OkfyWriteAmbiguousError(operationId, err);
  }
}

/**
 * True when a `tools/list` inventory shows an `okfy_reorganize` that moves (its description lists the action
 * `move`) and an `okfy_links`: an idle Review may then plan a move. Anything else is false.
 */
export function okfyTakesMove(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false;
  const named = (name: string) => tools.find(t => t !== null && typeof t === 'object' && (t as { name?: unknown }).name === name) as
    { description?: unknown } | undefined;
  const reorganize = named('okfy_reorganize');
  const description = typeof reorganize?.description === 'string' ? reorganize.description : '';
  const actions = /action=([a-z|]+)/.exec(description)?.[1]?.split('|') ?? [];
  return actions.includes('move') && named('okfy_links') !== undefined;
}

/**
 * `gitPublication`: one whole Review plan (publication-plan.ts). Its steps are staged, in order, in OKFy's private clone, and
 * its reads see them; nothing is live before `publish` answered. Every step that fails throws OkfyWriteRefusedError (or the
 * delete's or move's own refusal) and then nothing of the plan was published.
 */
export interface ReviewWritePlan {
  /** Every core/ page after the steps so far. */
  readonly core: readonly StagedCorePage[];
  /** A page's sha256 (or `absent`) after the steps so far, or undefined: no step changed it. */
  version(conceptId: string): string | undefined;
  show(conceptId: string, options?: { maxChars?: number }): Promise<ReviewShowResult>;
  deleteBases(id: string, base: string, replacedBy?: string): Promise<Record<string, string>>;
  moveBases(id: string, base: string, destination: string): Promise<Record<string, string>>;
  /** Each step answers whether it changed anything: false when its page is as requested already. */
  write(
    id: string, content: string, base: string, evidence: ReviewProvenanceEntry[], operationId: string,
    scope?: ReviewEvidenceScope, origin?: ReviewWriteOrigin, structured?: boolean,
  ): Promise<boolean>;
  remove(id: string, bases: Record<string, string>, operationId: string, replacedBy?: string): Promise<boolean>;
  move(id: string, bases: Record<string, string>, operationId: string, destination: string): Promise<boolean>;
  /**
   * Publish all of it as one commit (PublicationPlan.publish), after the wait for the memory ledger. Null: nothing to
   * commit, every page ends as it began. OkfyWriteRefusedError: nothing was published. OkfyWriteAmbiguousError: not known.
   */
  publish(authorize: () => boolean, opened: () => void): Promise<{ commit: string } | null>;
  /** Give up what is staged. Nothing to do once it was published. */
  discard(): Promise<void>;
}

function reviewWritePlan(plan: PublicationPlan, ledgerBeforePublication: LedgerBeforeWrite): ReviewWritePlan {
  const read: CallTool = (tool, input) => plan.read(tool, input);
  const relocates = (id: string, bases: Record<string, string>, destination?: string) => {
    if ([id, ...(destination !== undefined ? [destination] : [])].some(page => !writableMemoryId.test(page) || !page.startsWith('notes/')) ||
        destination === id || !Object.hasOwn(bases, id)) throw new Error('Review may delete or move only a notes/ page');
  };
  return {
    get core() { return plan.core; },
    version: id => plan.version(id),
    show: (id, options) => showMemory(read, id, options),
    deleteBases: (id, base, replacedBy) => deleteBases(read, id, base, replacedBy),
    moveBases: (id, base, destination) => moveBases(read, id, base, destination),
    write: async (id, content, base, evidence, operationId, scope, origin, structured) => {
      if (!writableMemoryId.test(id) || !content.trim()) throw new Error('Review needs a writable memory ID and nonempty body');
      return (await plan.step('okfy_write', okfyWriteInput(operationId, id, content, base, evidence, scope, origin, structured), { [id]: base })).effect;
    },
    remove: async (id, bases, operationId, replacedBy) => {
      relocates(id, bases, replacedBy);
      return (await plan.step('okfy_reorganize', okfyDeleteInput(operationId, id, bases, replacedBy), bases)).effect;
    },
    move: async (id, bases, operationId, destination) => {
      relocates(id, bases, destination);
      return (await plan.step('okfy_reorganize', okfyMoveInput(operationId, id, bases, destination), bases)).effect;
    },
    publish: async (authorize, opened) => {
      const stands = await ledgerBeforePublication();
      if (stands !== null) throw new OkfyWriteRefusedError(plan.id, ledgerStandsText(stands));
      try {
        return await plan.publish(authorize, opened);
      } catch (err) {
        throw err instanceof OkfyWriteRefusedError ? err : new OkfyWriteAmbiguousError(plan.id, err);
      }
    },
    discard: () => plan.discard(),
  };
}

export interface ReviewMemory {
  readNote(note: SharedNote): Promise<string>;
  /** `type: 'timeline'`: the Host's timeline records alone; without it they are left out (queryMemory). */
  query?(text: string, options?: { n?: number; maxTokens?: number; type?: 'timeline'; facts?: boolean }): Promise<ReviewQueryResult>;
  show?(conceptId: string, options?: { maxChars?: number }): Promise<ReviewShowResult>;
  /** The core/ and notes/ concepts on disk now (listMemory), for a lookup's "tree"; `without`: a type left out. Absent: no tree is served. */
  list?(without?: string): Promise<ReviewListing>;
  /**
   * `operationId`: the caller's durably recorded OKFy operation ID for this
   * request (a lowercase UUID). Absent: the client generates one.
   * `scope`: Host-trusted provenance scope (the reviewed Chronicle branch) for the bounded ref.
   * `origin`: why the Review that makes this write started (write-origin.ts), as recorded with the operation.
   * `structured`: also send the record as OKFy's field `write_origin`, as recorded with the plan.
   * A client with `publications` has no `write`, `remove` or `move` of its own: each is refused, and `openPlan` is the way.
   */
  write(
    id: string, content: string, base: string, evidence: ReviewProvenanceEntry[], operationId?: string,
    scope?: ReviewEvidenceScope, origin?: ReviewWriteOrigin, structured?: boolean,
  ): Promise<{ commit: string; sha256: string }>;
  /**
   * Whether this client's OKFy takes the structured `write_origin` of a write with this trigger. Asked once per
   * plan, before its journal is saved. Absent, false or failing: the write carries the `note` alone, as before.
   */
  takesOrigin?(trigger?: ReviewWriteTrigger): Promise<boolean>;
  /** Whether this client's OKFy can delete a page (okfyTakesDelete). Absent or false: no idle Review delete. */
  takesDelete?(): Promise<boolean>;
  /**
   * The `bases` of a delete (deleteBases); throws OkfyDeleteRefusedError when the store would refuse it.
   * `writtenFirst`: pages the plan writes before the delete, left out of this read (the plan's own check).
   */
  deleteBases?(id: string, base: string, replacedBy?: string, writtenFirst?: ReadonlySet<string>): Promise<Record<string, string>>;
  /** Delete a notes/ page (okfy_reorganize action "delete") with the recorded operation ID and bases. */
  remove?(id: string, bases: Record<string, string>, operationId: string, replacedBy?: string): Promise<{ commit: string }>;
  /** Whether this client's OKFy can move a page (okfyTakesMove). Absent or false: no idle Review move. */
  takesMove?(): Promise<boolean>;
  /**
   * The `bases` of a move (moveBases); throws OkfyMoveRefusedError when the store would refuse it.
   * `writtenFirst`: pages the plan writes before the move, left out of this read.
   */
  moveBases?(id: string, base: string, destination: string, writtenFirst?: ReadonlySet<string>): Promise<Record<string, string>>;
  /** Move a notes/ page to a new notes/ ID (okfy_reorganize action "move"); `sha256` is the new page's version. */
  move?(id: string, bases: Record<string, string>, operationId: string, destination: string): Promise<{ commit: string; sha256: string }>;
  /** `gitPublication`: every write of this client is published by Git refs (publication-link.ts). Absent: OKFy commits in place. */
  publications?: PublicationClient;
  /** With `publications` only: the one way to change anything. `origin`, `structured`: as for `write`. Throws OkfyWriteRefusedError. */
  openPlan?(planId: string, origin?: ReviewWriteOrigin, structured?: boolean): Promise<ReviewWritePlan>;
  /**
   * Close the client. Must resolve only once every OKFy process it started is confirmed
   * exited, and reject otherwise: reconciliation takes a resolved close as
   * proof that no writer of this client can still commit.
   */
  close(): Promise<void>;
}

/**
 * How long a call of the Review's private client may take where facts are on, at least. A Review then writes one page for each
 * subject it met, and OKFy publishes them in one call whose time grows with the pages; so does the recovery of an attempt that
 * was cut off. With the framework's own minute a long publication was cut, and so was each recovery after it: nothing could be
 * written any more. 0 (no deadline) and a longer time of the recipe stand.
 */
export const FACTS_CALL_DEADLINE_MS = 5 * 60_000;

export const withFactsDeadline = (config: McplServerConfig): McplServerConfig =>
  config.requestTimeoutMs === 0 || (config.requestTimeoutMs ?? 0) >= FACTS_CALL_DEADLINE_MS
    ? config : { ...config, requestTimeoutMs: FACTS_CALL_DEADLINE_MS };

/** This client is owned by the review module, never registered in AF's
 * connector registry. It is not reachable by tool name (or a caller claim).
 * The closure only lends the bounded operations of the review runner.
 * Opening it starts nothing: OKFy runs while the Review reads or publishes (okfy-process.ts), and is ended when idle.
 * `publications`: write only by Git refs, one plan at a time. */
export async function openReviewMemory(config: McplServerConfig, publications?: ReviewPublications, idleMs?: number): Promise<ReviewMemory> {
  if (!publications) return reviewMemoryOver(config, publications, idleMs);
  const { scratch } = publications;
  preparePublicationScratch(scratch);
  return reviewMemoryOver({
    ...config, allowHostCommands: true, env: { ...config.env, [PUBLICATION_SCRATCH_ENV]: scratch },
  }, publications, idleMs);
}

/**
 * OKFy's private directory for the clones of one bundle's open plans, in the system's temporary directory: a clone holds the
 * whole memory and is worth nothing afterwards, so it is not in the session store, which is backed up. The same path for the
 * same user and bundle after every restart.
 */
export function publicationScratchPath(bundlePath: string): string {
  const [bundle, temp] = [realpathSync(bundlePath), realpathSync(tmpdir())];
  if (temp === bundle || temp.startsWith(bundle + sep)) throw new Error('the system\'s temporary directory is inside the bundle');
  return join(temp, `okfy-publication-${process.getuid?.() ?? 'user'}-${digest(bundle).slice(0, 32)}`);
}

/**
 * Make the directory, or take the one that is there as it is; one that is not this user's own with mode 0700 is refused, never
 * changed. Asked when a client is opened and again ahead of each plan, because whoever cleans the temporary directory may take
 * an idle one away. It says nothing about any plan: what became of one, only its attempt and OKFy tell.
 *
 * The empty directory stays after a plan; OKFy removed the clone itself. Emptiness is no proof that nobody is about to use
 * it: another Host or OKFy of this user looks at it when it starts and at each `begin`, before it has any lock, and makes its
 * clone only afterwards. An rmdir in between would end that one's plan or start, and no lock covers both.
 */
function preparePublicationScratch(scratch: string): void {
  let made = true;
  try {
    mkdirSync(scratch, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    made = false;
  }
  if (made) {
    // A parent with setgid hands that bit on. Taken off the directory just made, through its own descriptor.
    const fd = openSync(scratch, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (fstatSync(fd).uid === process.getuid?.()) fchmodSync(fd, 0o700);
    } finally {
      closeSync(fd);
    }
  }
  const found = lstatSync(scratch);
  if (!found.isDirectory() || found.uid !== process.getuid?.() || (found.mode & 0o7777) !== 0o700) {
    throw new Error(`the scratch directory of memory publications must be a directory of this user with mode 0700: ${scratch}`);
  }
}

/** Whether a clone of OKFy's naming is there. Whose it is, and whether somebody works in it, only OKFy says. */
const clonesLeft = (scratch: string): boolean => readdirSync(scratch).some(name => /^okfy-plan-[0-9a-f]{32}$/.test(name));

/** `gitPublication`: what a Review client needs to publish. */
export interface ReviewPublications {
  /** Where the attempts are recorded. */
  journal: PublicationJournalSource;
  /**
   * OKFy's private directory for the clones of open plans (publicationScratchPath): absolute, outside the bundle, made here
   * with mode 0700 when it is not there, also between two plans. The same one after every restart, and never emptied or removed here: a clone that a killed
   * child left is removed by OKFy (PublicationClient.removeLeftClones), which proves that nobody works in it.
   */
  scratch: string;
  /**
   * The commit that the checked-out branch names now (BundleStore.gitHead). Each search, page and listing that the
   * Review asks for is of that one version, as the ordinary turn's are, so it never shows the files of a publication
   * or a checkout that is under way, or an uncommitted draft. Asked at every read: a later read follows a new commit,
   * and the plan's bases refuse a page that changed since it was shown.
   */
  head?: () => string;
  /** Asked ahead of each plan, and again ahead of its publication. */
  ledgerBeforeWrite?: LedgerBeforeWrite;
}

/** The reads among OKFy's tools. One of an open plan is of the clone in its own process, and is asked of no other. */
const OKFY_READS: ReadonlySet<string> = new Set(['okfy_query', 'okfy_show', 'okfy_overview', 'okfy_links']);

function reviewMemoryOver(config: McplServerConfig, publications: ReviewPublications | undefined, idleMs: number | undefined): ReviewMemory {
  const said = (result: Awaited<ReturnType<OkfyProcess['read']>>): string => {
    if (result.isError || result.content[0]?.type !== 'text' || typeof result.content[0].text !== 'string') {
      throw new Error('Review OKFy MCP call failed');
    }
    return result.content[0].text;
  };
  const read = async (tool: string, input: Record<string, unknown>) => said(await okfy.read(tool, input));
  const call = async (tool: string, input: Record<string, unknown>) => said(await okfy.call(tool, input).catch((err: unknown) => {
    throw err instanceof OkfyNoAnswerError ? new OkfyWriteRefusedError(String(input.operation_id ?? input.plan_id), `${err.message}; nothing was sent`) : err;
  }));
  // One `tools/list` per client, once it was answered; one that failed is asked again.
  let tools: Promise<unknown> | undefined;
  const listTools = () => tools ??= okfy.tools().catch((error: unknown) => {
    tools = undefined;
    throw error;
  });
  // With publications there is no other way to write: an OKFy without them is refused, never written to directly.
  const link = publications && linkPublications({ read, call, tools: listTools, alive: () => okfy.alive },
    publications.journal, publications.ledgerBeforeWrite, () => clonesLeft(publications.scratch),
    () => preparePublicationScratch(publications.scratch));
  const okfy = new OkfyProcess(config, publications && {
    ...link!.owner,
    // OKFy does not start without its private directory, which whoever cleans the temporary directory may have taken since the last start.
    starting() {
      try {
        preparePublicationScratch(publications.scratch);
      } catch (err) {
        throw new OkfyNoAnswerError(`OKFy was not started: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    },
  }, idleMs);
  const callTool: CallTool = (tool, input) => (OKFY_READS.has(tool) ? read : call)(tool, input);
  const callWrite: CallTool = link
    ? async (_tool, input) => { throw new OkfyWriteRefusedError(String(input.operation_id), 'over Git publication a change is a step of a plan; nothing was sent'); }
    : callTool;
  return {
    ...(link ? {
      publications: link.client,
      openPlan: async (planId: string, origin?: ReviewWriteOrigin, structured = false): Promise<ReviewWritePlan> => {
        const wire = structured ? reviewWriteWire(origin) : undefined;
        return reviewWritePlan(await link.openPlan(planId, { actor: 'memory-review/1', ...(wire !== undefined ? { write_origin: wire } : {}) }),
          link.ledgerBeforePublication);
      },
    } : {}),
    readNote: note => readSharedNote(callTool, note),
    query: async (text, options) => queryMemory(callTool, text, options, publications?.head?.()),
    show: async (conceptId, options) => showMemory(callTool, conceptId, options, publications?.head?.()),
    list: async (without) => listMemory(callTool, publications?.head?.(), without),
    write: (id, content, base, evidence, operationId, scope, origin, structured) =>
      writeMemory(callWrite, id, content, base, evidence, operationId, scope, origin, structured),
    // One `tools/list` per client, at the first plan that has an origin. A list that fails is not an answer
    // "yes": the write goes with the note alone, and the Review is not failed for a label.
    takesOrigin: (trigger) => listTools().catch(() => undefined)
      .then(list => okfyWriteTakesOrigin(list, trigger)),
    takesDelete: () => listTools().catch(() => undefined)
      .then(list => okfyTakesDelete(list)),
    deleteBases: (id, base, replacedBy, writtenFirst) => deleteBases(callTool, id, base, replacedBy, writtenFirst),
    remove: (id, bases, operationId, replacedBy) => deleteMemory(callWrite, id, bases, operationId, replacedBy),
    takesMove: () => listTools().catch(() => undefined)
      .then(list => okfyTakesMove(list)),
    moveBases: (id, base, destination, writtenFirst) => moveBases(callTool, id, base, destination, writtenFirst),
    move: (id, bases, operationId, destination) => moveMemory(callWrite, id, bases, operationId, destination),
    close: () => okfy.close(),
  };
}
