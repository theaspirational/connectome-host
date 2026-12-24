/**
 * Bounded Review provenance for a memory write's OKFy `evidence.ref`, and the
 * Review's own read view of a concept whose frontmatter still carries an
 * earlier, unbounded one.
 *
 * Until this module, a Review write sent `evidence.ref` as the JSON list of
 * every reviewed Chronicle row (`JSON.stringify(provenance)`). Pinned OKFy
 * (ebb8827d, `_write_direct`) stores that ref in the concept's YAML
 * frontmatter, so a long reviewed span grew the file by thousands of
 * characters: past the Review's show cap the note came back truncated and
 * could no longer be updated (full replacement of a truncated read is
 * refused).
 *
 * The ref is now one compact JSON object, at most
 * MAX_REVIEW_EVIDENCE_REF_CHARS characters for any span:
 *
 *   {"ns":"connectome-host/review-provenance/2","authority":"chronicle",
 *    "branch":"main","messages":412,"seq":[12,931],
 *    "time":["2026-11-30T10:00:00.000Z","2026-12-03T22:00:00.000Z"],
 *    "notes":1,"sha256":"<64 hex>"}
 *
 * - `authority: "chronicle"`: the Chronicle rows stay the authority; the ref
 *   only locates them and commits to the exact list the Host cited.
 * - `branch`: the Chronicle branch the Host reviewed, from the Host's own
 *   store (never from model output), when it is a plain token of at most 48
 *   characters; otherwise `branchSha256` (its digest's first 16 hex). Absent
 *   when the caller did not name one.
 * - `messages`: how many Chronicle rows are cited. `seq`: the lowest and
 *   highest of their sequences; it is NOT a claim that every sequence
 *   between them was cited (`messages` says how many were; rows may be
 *   skipped). `unsequenced`: rows without a sequence, when any.
 * - `time`: the earliest and latest of the rows' ISO-8601 UTC timestamps,
 *   when any row has one; `untimed`: rows without one, then.
 * - `notes`: cited bundle-note reads; `other`: any other entries.
 * - `sha256`: the SHA-256 of the full legacy-format list
 *   (`JSON.stringify(provenance)`), so the exact cited list the Host keeps
 *   (pending generation provenance), or one rebuilt from Chronicle, can be
 *   checked against the ref. Nothing of the list is lost to the check.
 */
import { createHash } from 'node:crypto';
import type { ReviewProvenanceEntry } from './types.js';

export const REVIEW_PROVENANCE_NS = 'connectome-host/review-provenance/2';
export const MAX_REVIEW_EVIDENCE_REF_CHARS = 300;

/** A Chronicle branch name that may be written as is. */
const BRANCH_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,47}$/;
/** An ISO-8601 UTC instant as Chronicle rows carry it (Date#toISOString and the like). */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

/** Host-trusted scope of a Review write's provenance. */
export interface ReviewEvidenceScope {
  /** The Chronicle branch the Host reviewed (from its own store). */
  branch?: string;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * The bounded `evidence.ref` for a Review write. `fullRef` is the exact
 * legacy-format text the digest is taken over (default: the list's own
 * `JSON.stringify`); a caller summarising a stored legacy ref passes the
 * stored text so the digest names those exact bytes.
 */
export function compactReviewEvidenceRef(
  provenance: readonly ReviewProvenanceEntry[],
  scope?: ReviewEvidenceScope,
  fullRef: string = JSON.stringify(provenance),
): string {
  let messages = 0;
  let notes = 0;
  let other = 0;
  let unsequenced = 0;
  let untimed = 0;
  let seqMin: number | undefined;
  let seqMax: number | undefined;
  let timeMin: { at: number; text: string } | undefined;
  let timeMax: { at: number; text: string } | undefined;
  for (const entry of provenance) {
    if (entry.sourceType === 'chronicle-message') {
      messages++;
      const seq = entry.sequence;
      if (typeof seq === 'number' && Number.isSafeInteger(seq)) {
        if (seqMin === undefined || seq < seqMin) seqMin = seq;
        if (seqMax === undefined || seq > seqMax) seqMax = seq;
      } else {
        unsequenced++;
      }
      const ts = entry.timestamp;
      const at = typeof ts === 'string' && ISO_UTC.test(ts) ? Date.parse(ts) : NaN;
      if (Number.isFinite(at)) {
        if (!timeMin || at < timeMin.at) timeMin = { at, text: ts! };
        if (!timeMax || at > timeMax.at) timeMax = { at, text: ts! };
      } else {
        untimed++;
      }
    } else if (entry.sourceType === 'bundle-note') {
      notes++;
    } else {
      other++;
    }
  }
  const branch = scope?.branch;
  const branchField = typeof branch === 'string' && branch.length > 0
    ? BRANCH_TOKEN.test(branch) ? { branch } : { branchSha256: sha256(branch).slice(0, 16) }
    : {};
  const build = (withTime: boolean, withBranch: boolean) => JSON.stringify({
    ns: REVIEW_PROVENANCE_NS,
    authority: 'chronicle',
    ...(withBranch ? branchField : {}),
    messages,
    ...(seqMin !== undefined && seqMax !== undefined ? { seq: [seqMin, seqMax] } : {}),
    ...(unsequenced > 0 ? { unsequenced } : {}),
    ...(withTime && timeMin && timeMax ? { time: [timeMin.text, timeMax.text], ...(untimed > 0 ? { untimed } : {}) } : {}),
    notes,
    ...(other > 0 ? { other } : {}),
    sha256: sha256(fullRef),
  });
  // Every field is bounded (two sequence integers, two ISO instants, a
  // 48-character branch); the fallbacks only guard the bound itself.
  for (const [withTime, withBranch] of [[true, true], [false, true], [false, false]] as const) {
    const ref = build(withTime, withBranch);
    if (ref.length <= MAX_REVIEW_EVIDENCE_REF_CHARS) return ref;
  }
  return JSON.stringify({ ns: REVIEW_PROVENANCE_NS, authority: 'chronicle', sha256: sha256(fullRef) });
}

const LEGACY_ENTRY_KEYS = new Set(['sourceType', 'id', 'sequence', 'channelId', 'participant', 'timestamp']);
const LEGACY_SOURCE_TYPES = new Set(['chronicle-message', 'bundle-note', 'external']);

/**
 * The entries of a legacy Host-generated ref (`JSON.stringify` of a
 * ReviewProvenanceEntry list), or null for any other text. Only that exact
 * shape is recognised: an unknown key, type or source is not this Host's.
 */
export function parseLegacyReviewProvenanceRef(ref: string): ReviewProvenanceEntry[] | null {
  if (!ref.startsWith('[{')) return null;
  let value: unknown;
  try {
    value = JSON.parse(ref);
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length === 0) return null;
  for (const entry of value as unknown[]) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const e = entry as Record<string, unknown>;
    for (const key of Object.keys(e)) if (!LEGACY_ENTRY_KEYS.has(key)) return null;
    if (typeof e.sourceType !== 'string' || !LEGACY_SOURCE_TYPES.has(e.sourceType) || typeof e.id !== 'string') return null;
    if ('sequence' in e && (typeof e.sequence !== 'number' || !Number.isFinite(e.sequence))) return null;
    for (const key of ['channelId', 'participant', 'timestamp']) {
      if (key in e && typeof e[key] !== 'string') return null;
    }
  }
  return value as ReviewProvenanceEntry[];
}

/**
 * Decode a PyYAML single-quoted flow scalar as pinned OKFy writes it
 * (`frontmatter.serialize`: `yaml.safe_dump`, block style): the first line
 * after the opening quote, then continuation lines, each folded back into
 * the single space PyYAML broke the line at; `''` is one quote. Anything
 * else (a blank line, a tab, text after the closing quote) is null.
 */
export function decodeSingleQuoted(first: string, continuation: readonly string[]): string | null {
  let raw = first;
  for (const line of continuation) {
    const t = line.replace(/^ +/, '');
    if (t === '' || /[\t\r]/.test(line)) return null;
    raw += ' ' + t;
  }
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c !== "'") {
      out += c;
      continue;
    }
    if (raw[i + 1] === "'") {
      out += "'";
      i++;
      continue;
    }
    return i === raw.length - 1 ? out : null;
  }
  return null;
}

/**
 * The end (index past the closing quote) of a YAML quoted scalar opened by
 * `quote` before `from` in `line`, or -1 when it is still open at the line's
 * end. Single-quoted: `''` is one quote. Double-quoted: `\` escapes the next
 * character (at the line's end, the line break).
 */
function quotedScalarEnd(line: string, from: number, quote: "'" | '"'): number {
  for (let i = from; i < line.length; i++) {
    const c = line[i]!;
    if (quote === '"' && c === '\\') {
      i++;
      continue;
    }
    if (c !== quote) continue;
    if (quote === "'" && line[i + 1] === "'") {
      i++;
      continue;
    }
    return i + 1;
  }
  return -1;
}

/** A top-level plain key exactly as PyYAML writes one (`key:` or `key: value`). */
const TOP_LEVEL_PLAIN_KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?: |$)/;
/**
 * Characters pinned OKFy's PyYAML never writes raw in frontmatter, and that
 * would make a line split here disagree with PyYAML's: a tab (a YAML
 * separator after `:`; PyYAML escapes tabs), and the YAML 1.1 line breaks
 * JavaScript does not split on (CR, NEL, LS, PS), plus a byte-order mark.
 */
const UNSAFE_FRONTMATTER_CHAR = /[\t\r\u0085\u2028\u2029\ufeff]/;

/**
 * The top-level keys of frontmatter `lines`, each with the line it starts
 * on, when the frontmatter is within the block-style subset pinned OKFy's
 * serializer (`yaml.safe_dump(..., allow_unicode=True, sort_keys=False)`)
 * writes; otherwise null. Not a YAML parser: it only establishes that every
 * top-level key is a plain key at column 0, that nothing else at column 0
 * can be one, and that no key repeats. So a quoted (`"evidence":`), explicit
 * (`? evidence`), tagged, anchored or merged key, a flow mapping, a comment
 * or document marker at column 0, a quoted scalar or flow collection that
 * runs onto a column-0 line (whose `evidence:` YAML would read as text), and
 * a duplicate key of any spelling all give null. PyYAML writes none of
 * these for the metadata OKFy keeps (it indents every continuation line,
 * writes only empty flow collections, never anchors a tree it dumps once,
 * and a mapping it dumps cannot repeat a key); pinned OKFy's own reader
 * refuses a duplicate key outright.
 *
 * PyYAML folds a long plain scalar at a space, so a continuation line may
 * start with anything (`'Pier Seven'`, `[a link](a.md)`). A line indented
 * past the key (or `-`) of the plain scalar above it is that scalar's text.
 * PyYAML never folds in a blank line, and a plain scalar holds no `: `, ` #`
 * or final `:`, so such a line that does, or starts with `#`, gives null.
 */
export function emittedTopLevelKeys(lines: readonly string[]): { key: string; line: number }[] | null {
  const keys: { key: string; line: number }[] = [];
  const seen = new Set<string>();
  let open: "'" | '"' | null = null;
  // Whether the last top-level key has an empty value, the one place
  // PyYAML writes a column-0 sequence item (`tags:` then `- a`).
  let topItems = false;
  // The column a plain scalar's continuation lines are indented past, -1 when none may follow.
  let plainIndent = -1;
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!;
    if (open) {
      // Inside a quoted scalar: PyYAML indents every continuation line.
      if (line !== '' && !line.startsWith(' ')) return null;
      const end = quotedScalarEnd(line, 0, open);
      if (end === -1) continue;
      open = null;
      if (line.slice(end).trim() !== '') return null;
      continue;
    }
    if (line === '') {
      plainIndent = -1;
      continue;
    }
    let pos = 0;
    while (line[pos] === ' ') pos++;
    if (plainIndent !== -1 && pos > plainIndent) {
      const text = line.slice(pos);
      if (text.startsWith('#') || /: |:$| #/.test(text) || UNSAFE_FRONTMATTER_CHAR.test(text)) return null;
      continue;
    }
    plainIndent = -1;
    if (pos === 0) {
      const top = TOP_LEVEL_PLAIN_KEY.exec(line);
      if (top) {
        if (seen.has(top[1]!)) return null;
        seen.add(top[1]!);
        keys.push({ key: top[1]!, line: n });
        topItems = line.slice(top[0].length).trim() === '';
      } else if (!topItems || !/^-(?: |$)/.test(line)) {
        return null;
      }
    }
    // Sequence item indicators (`- `, `- - `), as PyYAML writes them.
    let dash = -1;
    while (line.startsWith('- ', pos) || (line[pos] === '-' && pos === line.length - 1)) {
      dash = pos;
      pos += 2;
      while (line[pos] === ' ') pos++;
    }
    let value = line.slice(pos);
    // The column of what holds a plain scalar on this line: its key, else its sequence item's `-`.
    let holder = pos;
    if (value.startsWith("'") || value.startsWith('"')) {
      // A quoted key (`'a: b': x`) or a quoted scalar.
      const quote = value[0] as "'" | '"';
      const end = quotedScalarEnd(value, 1, quote);
      if (end === -1) {
        open = quote;
        continue;
      }
      const after = value.slice(end);
      if (after.trim() === '') continue;
      if (after !== ':' && !after.startsWith(': ')) return null;
      value = after.slice(1);
    } else {
      // A plain key (`key:`, `key: value`) or a plain scalar, which ends at
      // its line or an indented continuation.
      if (/^[?[{|>&*!%@`#]/.test(value) && value !== '[]' && value !== '{}') return null;
      const sep = value.indexOf(': ');
      if (sep !== -1) value = value.slice(sep + 2);
      else if (dash !== -1 && !value.endsWith(':')) holder = dash;
      else value = '';
    }
    value = value.replace(/^ +/, '');
    if (value.startsWith("'") || value.startsWith('"')) {
      const quote = value[0] as "'" | '"';
      const end = quotedScalarEnd(value, 1, quote);
      if (end === -1) open = quote;
      else if (value.slice(end).trim() !== '') return null;
    } else if (
      (value !== '[]' && value !== '{}' && /^(?:[?[{|>&*!%@`#]|-(?: |$))/.test(value)) || value.includes(': ')
    ) {
      // Flow collections, block scalars, anchors, aliases, tags, comments, a
      // second key on the line: not what PyYAML writes for OKFy metadata.
      return null;
    } else if (value !== '' && value !== '[]' && value !== '{}' && !value.includes(' #')) {
      plainIndent = holder;
    }
  }
  return open ? null : keys;
}

/** The Review's view of a concept, and what of it was compacted. */
export interface ReviewProvenanceView {
  text: string;
  /** Set when a legacy Host-generated `evidence.ref` was shown in compact form. */
  compacted: { storedRefChars: number; ref: string } | null;
}

/**
 * The text a Review read shows for a concept: the file exactly, except that
 * a frontmatter `evidence` block that is exactly a legacy Host-generated
 * Review provenance list (`kind: external-source`, `ref` the JSON list) is
 * rendered with its compact ref (compactReviewEvidenceRef over the stored
 * text, so the digest names the stored list). Only frontmatter within the
 * subset pinned OKFy writes (emittedTopLevelKeys) is recognised: a second
 * `evidence` key in any spelling, or anything that leaves which key is
 * `evidence` to a YAML reading, leaves the whole file as it is. Any other
 * evidence, and every other field, line and byte, is left as it is; nothing
 * is reserialized. Not the file: the caller
 * keeps the file's own sha256 as the write base, and a Review write's
 * evidence replaces the stored one in any case (OKFy `_write_direct`).
 */
export function reviewProvenanceView(text: string): ReviewProvenanceView {
  const verbatim: ReviewProvenanceView = { text, compacted: null };
  if (!text.startsWith('---\n')) return verbatim;
  const end = text.indexOf('\n---\n', 4);
  if (end === -1) return verbatim;
  const front = text.slice(4, end);
  if (UNSAFE_FRONTMATTER_CHAR.test(front)) return verbatim;
  const lines = front.split('\n');
  // Frontmatter as pinned OKFy writes it, with one top-level block-style
  // `evidence:` key and no other key of any spelling that could also be it.
  const keys = emittedTopLevelKeys(lines);
  const key = keys?.findIndex((k) => k.key === 'evidence') ?? -1;
  if (!keys || key === -1 || lines[keys[key]!.line] !== 'evidence:') return verbatim;
  const at = keys[key]!.line;
  const stop = keys[key + 1]?.line ?? lines.length;
  const block = lines.slice(at + 1, stop);
  const refPrefix = "  ref: '";
  if (block.length < 2 || block[0] !== '  kind: external-source' || !block[1]!.startsWith(refPrefix)) return verbatim;
  const continuation = block.slice(2);
  // Continuation lines of the ref scalar only (deeper than its key); a
  // sibling key (`quote`, anything else) is not this Host's evidence.
  if (continuation.some((line) => !line.startsWith('    '))) return verbatim;
  const stored = decodeSingleQuoted(block[1]!.slice(refPrefix.length), continuation);
  if (stored === null) return verbatim;
  const entries = parseLegacyReviewProvenanceRef(stored);
  if (!entries) return verbatim;
  const ref = compactReviewEvidenceRef(entries, undefined, stored);
  const shown = ['evidence:', '  kind: external-source', `  ref: '${ref.replaceAll("'", "''")}'`];
  return {
    text: `---\n${[...lines.slice(0, at), ...shown, ...lines.slice(stop)].join('\n')}${text.slice(end)}`,
    compacted: { storedRefChars: stored.length, ref },
  };
}
