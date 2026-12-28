/**
 * The page facts a Review may set in a page's frontmatter: `verified_at` (when the page was last checked) and
 * `expires` (when it stops holding). Both are optional; where a Review write sets one, it is an ISO 8601 date
 * (`2026-12-18`) or date and time (`2026-12-18T14:30:00Z`, an offset or none), plain or quoted, so that the store
 * reports it as a date and the idle task list can read it. Anything else is refused before any write
 * (`plan-frontmatter-date`), unless the update keeps the very line the page already had.
 */

/** The frontmatter fields checked here, in the order they are reported. */
export const PAGE_DATE_FIELDS = ['verified_at', 'expires'] as const;
export type PageDateField = typeof PAGE_DATE_FIELDS[number];

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/;

/** Whether `value` (a frontmatter scalar, quotes removed) is an ISO 8601 date or date and time that exists. */
export function isIsoPageDate(value: string): boolean {
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (month < 1 || month > 12 || day < 1) return false;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > days) return false;
  if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59 || (m[6] !== undefined && Number(m[6]) > 59))) return false;
  return true;
}

/** The top-level `verified_at` and `expires` lines of a file's frontmatter (LF or CRLF), by field; none when it has no block. */
function pageDateLines(file: string): Map<PageDateField, string> {
  const out = new Map<PageDateField, string>();
  const text = file.replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n')) return out;
  const end = text.indexOf('\n---', 3);
  if (end === -1) return out;
  for (const line of text.slice(4, end).split('\n')) {
    const m = /^(verified_at|expires):(.*)$/.exec(line);
    if (m && !out.has(m[1] as PageDateField)) out.set(m[1] as PageDateField, m[2]!.trim());
  }
  return out;
}

/** A frontmatter scalar without its comment and its quotes (`'2026-12-18'`, `"2026-12-18"`, `2026-12-18 # checked`). */
function scalar(raw: string): string {
  const quoted = /^(['"])(.*)\1\s*(?:#.*)?$/.exec(raw);
  if (quoted) return quoted[2]!;
  return raw.replace(/\s+#.*$/, '').trim();
}

/** The page facts a file sets, as written: what a reader needs beside a part of the page that leaves its frontmatter out. */
export function pageDates(file: string): Partial<Record<PageDateField, string>> {
  return Object.fromEntries([...pageDateLines(file)].map(([field, raw]) => [field, scalar(raw)]).filter(([, value]) => value !== ''));
}

/**
 * When a page's `expires` ends, in milliseconds since the epoch: a date holds through its whole day (UTC), a time
 * without an offset is UTC. Null when the frontmatter sets none, or something that is not an ISO date.
 */
export function pageExpiresAt(frontmatter: string): number | null {
  const raw = pageDateLines(frontmatter).get('expires');
  const value = raw === undefined ? '' : scalar(raw);
  if (!isIsoPageDate(value)) return null;
  const [, year, month, day, hour, minute, second, sign, offsetHours, offsetMinutes] = ISO_DATE.exec(value)!;
  if (hour === undefined) return Date.UTC(Number(year), Number(month) - 1, Number(day) + 1);
  const offset = sign === undefined ? 0 : (sign === '-' ? -1 : 1) * (Number(offsetHours) * 60 + Number(offsetMinutes));
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute) - offset, Number(second ?? 0));
}

/**
 * The first page-date field of `content` that is not an ISO date, with its value, or null when every one set is one. A field whose
 * line is exactly the line `before` (the page as this pass read it) has is kept as it is: an update never has to
 * mend what it did not write.
 */
export function pageDateFault(content: string, before?: string): { field: PageDateField; value: string } | null {
  const lines = pageDateLines(content);
  const kept = before !== undefined ? pageDateLines(before) : new Map<PageDateField, string>();
  for (const field of PAGE_DATE_FIELDS) {
    const raw = lines.get(field);
    if (raw === undefined) continue;
    if (kept.get(field) === raw) continue;
    if (!isIsoPageDate(scalar(raw))) return { field, value: scalar(raw) };
  }
  return null;
}
