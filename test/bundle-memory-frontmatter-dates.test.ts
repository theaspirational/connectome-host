import './bundle-memory-host.js';
import { describe, expect, test } from 'bun:test';
import { isIsoPageDate, pageDateFault } from '../extensions/bundle-memory/frontmatter-dates.js';

const page = (...front: string[]) => ['---', 'type: Memory', 'title: Venue', 'description: Where.', ...front, '---', '', 'Body.', ''].join('\n');

describe('bundle-memory page facts: verified_at and expires', () => {
  test('ISO dates and date-times are dates; anything else is not', () => {
    for (const ok of ['2026-12-18', '2026-12-18T14:30Z', '2026-12-18T14:30:00Z', '2026-12-18T14:30:00.123+02:00',
      '2026-12-18 14:30:00', '2024-02-29', '2026-12-18T23:59:59-0500']) expect(isIsoPageDate(ok)).toBe(true);
    for (const bad of ['', 'soon', 'end of January', '18.12.2026', '2026-12', '2026-13-01', '2026-02-29', '2026-04-31',
      '2026-12-18T24:00:00Z', '2026-12-18T12:60Z', '2026-12-18T12:00:00 UTC']) expect(isIsoPageDate(bad)).toBe(false);
  });

  test('both fields are optional; set, each must be a date (plain, quoted or with a comment)', () => {
    expect(pageDateFault(page())).toBeNull();
    expect(pageDateFault(page('verified_at: 2026-12-18'))).toBeNull();
    expect(pageDateFault(page("verified_at: '2026-12-18'", 'expires: "2027-01-31T00:00:00Z"'))).toBeNull();
    expect(pageDateFault(page('expires: 2027-01-31 # end of the lease'))).toBeNull();
    expect(pageDateFault(page('verified_at: yesterday'))).toMatchObject({ field: 'verified_at' });
    expect(pageDateFault(page('verified_at: 2026-12-18', 'expires: next spring'))).toMatchObject({ field: 'expires' });
    expect(pageDateFault(page('expires:'))).toMatchObject({ field: 'expires' });
    // Only top-level keys count, and a body line is not frontmatter.
    expect(pageDateFault(page('notes:', '  expires: whenever'))).toBeNull();
    expect(pageDateFault('---\ntype: Memory\n---\n\nexpires: never\n')).toBeNull();
    expect(pageDateFault('No frontmatter.\nexpires: never\n')).toBeNull();
    expect(pageDateFault(page('verified_at: yesterday').replaceAll('\n', '\r\n'))).toMatchObject({ field: 'verified_at' });
  });

  test('an update may keep a line the page already had, but not write a new undated one', () => {
    const before = page('expires: when the lease ends');
    expect(pageDateFault(page('expires: when the lease ends'), before)).toBeNull();
    expect(pageDateFault(page('expires: when the new lease ends'), before)).toMatchObject({ field: 'expires' });
    expect(pageDateFault(page('expires: 2027-06-30'), before)).toBeNull();
  });
});
