/**
 * The size nativeReview.maxNoteBytes is about: a page's UTF-8 bytes without the frontmatter fields that OKFy adds to a
 * Review write. The plan check, the split check and the idle task list all count with this, so a page a plan was let
 * write is not listed as oversized for what the store added to it.
 *
 * Left out, each only in the exact block form pinned OKFy writes:
 * - `okf_id: <uuid>`;
 * - `generated:` with `by` and `at` and nothing else;
 * - `evidence:` of `kind: external-source` whose `ref` is this Host's Review provenance (compact or legacy form).
 * Every other byte counts: other keys, other evidence, body lines that look like these, and all of a frontmatter
 * outside the subset OKFy writes (emittedTopLevelKeys). That includes the bytes OKFy's formatting adds: each fold of
 * a long line adds 2 (a description planned in a 1670-byte page and folded once counts 1672). The idle list reads only
 * a bounded head (BundleStore.conceptHead), so a page whose frontmatter does not close within it counts at its size on
 * disk. It changes no page and no hash.
 */
import {
  MAX_REVIEW_EVIDENCE_REF_CHARS, REVIEW_PROVENANCE_NS, decodeSingleQuoted, emittedTopLevelKeys, parseLegacyReviewProvenanceRef,
} from './review-provenance.js';

const OKF_ID = /^okf_id: [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GENERATED_BY = /^ {2}by: [A-Za-z0-9][A-Za-z0-9._:/@-]{0,254}$/;
const GENERATED_AT = /^ {2}at: '?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z'?$/;
const COMPACT_REF_KEYS = new Set(['ns', 'authority', 'branch', 'branchSha256', 'messages', 'seq', 'unsequenced', 'time',
  'untimed', 'notes', 'other', 'sha256']);

function hostRef(ref: string): boolean {
  if (parseLegacyReviewProvenanceRef(ref)) return true;
  if (ref.length > MAX_REVIEW_EVIDENCE_REF_CHARS) return false;
  try {
    const value = JSON.parse(ref) as Record<string, unknown> | null;
    return value?.ns === REVIEW_PROVENANCE_NS && value.authority === 'chronicle' &&
      Object.keys(value).every((key) => COMPACT_REF_KEYS.has(key)) && JSON.stringify(value) === ref;
  } catch {
    return false;
  }
}

/** Whether `block` (one top-level key's line and the lines under it) is a field OKFy added. */
function addedByOkfy(key: string, block: readonly string[]): boolean {
  if (key === 'okf_id') return block.length === 1 && OKF_ID.test(block[0]!);
  if (key === 'generated') {
    return block.length === 3 && block[0] === 'generated:' && GENERATED_BY.test(block[1]!) && GENERATED_AT.test(block[2]!);
  }
  const prefix = "  ref: '";
  if (key !== 'evidence' || block[0] !== 'evidence:' || block[1] !== '  kind: external-source' || !block[2]?.startsWith(prefix)) return false;
  const rest = block.slice(3);
  if (rest.some((line) => !line.startsWith('    '))) return false;
  const ref = decodeSingleQuoted(block[2].slice(prefix.length), rest);
  return ref !== null && hostRef(ref);
}

/**
 * The bytes of the added fields in the frontmatter at the start of `text` (a whole page, or its head up to at least the
 * closing `---` line), 0 when there is none or it is not one OKFy wrote (LF only).
 */
export function okfyAddedBytes(text: string): number {
  if (!text.startsWith('---\n')) return 0;
  const end = text.indexOf('\n---\n', 4);
  if (end === -1) return 0;
  const lines = text.slice(4, end).split('\n');
  const keys = emittedTopLevelKeys(lines);
  if (!keys) return 0;
  let bytes = 0;
  for (const [n, { key, line }] of keys.entries()) {
    const block = lines.slice(line, keys[n + 1]?.line ?? lines.length);
    if (addedByOkfy(key, block)) bytes += Buffer.byteLength(`${block.join('\n')}\n`, 'utf8');
  }
  return bytes;
}

/** A page's UTF-8 bytes as maxNoteBytes counts them. */
export function noteBytes(text: string): number {
  return Buffer.byteLength(text, 'utf8') - okfyAddedBytes(text);
}
