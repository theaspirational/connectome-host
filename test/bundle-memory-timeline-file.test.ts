import { describe, expect, test } from 'bun:test';
import { buildTimelineFile, timelineFileKind, timelineStamp } from '../extensions/bundle-memory/timeline-file.js';

describe('timeline-file: the page the Host builds for one Review (v1TimelineFiles)', () => {
  const start = new Date('2026-12-16T14:15:02.345Z');
  const end = new Date('2026-12-16T18:30:00.000Z');

  test('kinds: the two idle starts are one kind; an unknown start is a plain review', () => {
    expect(timelineFileKind('early')).toBe('idle');
    expect(timelineFileKind('cache-ttl')).toBe('idle');
    expect(timelineFileKind('context-full')).toBe('full');
    expect(timelineFileKind('gap')).toBe('gap');
    expect(timelineFileKind('manual')).toBe('manual');
    expect(timelineFileKind('proactive')).toBe('review');
    expect(timelineFileKind('unknown')).toBe('review');
  });

  test('path and frontmatter come from the period and the kind; the summary gives the title and description, the handoff the body', () => {
    expect(timelineStamp(start)).toBe('20261216t141502z');
    const page = buildTimelineFile({ kind: 'idle', periodStart: start, periodEnd: end,
      summary: 'Settled the CRM setup. Friday plan is open.', handoff: 'Decided: CRM.\nOpen: Friday.' })!;
    expect(page.path).toBe('notes/timeline/2026-12/20261216t141502z--20261216t183000z-idle');
    expect(page.path).toMatch(/^notes(?:\/[a-z0-9][a-z0-9_-]*)+$/);
    expect(page.content).toBe([
      '---',
      'type: timeline',
      'title: "Idle Review: Settled the CRM setup"',
      'description: "Settled the CRM setup. Friday plan is open."',
      'tags: [d20261216, m202612, review-idle]',
      'period_start: 2026-12-16T14:15:02Z',
      'period_end: 2026-12-16T18:30:00Z',
      'folded: false',
      '---',
      '',
      'Decided: CRM.',
      'Open: Friday.',
      '',
    ].join('\n'));
    // As the window after the cut shows it (v1LatestTimelineEntry): the title, the period, the body.
    expect(page.entry).toBe('Idle Review: Settled the CRM setup\n2026-12-16T14:15:02Z to 2026-12-16T18:30:00Z\n\nDecided: CRM.\nOpen: Friday.');
  });

  test('a period over two days and months names both; quotes and new lines in the summary stay inside the YAML strings', () => {
    const page = buildTimelineFile({ kind: 'full', periodStart: new Date('2026-11-30T23:00:00Z'), periodEnd: new Date('2026-12-01T01:00:00Z'),
      summary: 'Said "yes" to\nthe \\ plan' })!;
    expect(page.path).toBe('notes/timeline/2026-11/20261130t230000z--20261201t010000z-full');
    expect(page.content).toContain('tags: [d20261130, d20261201, m202611, m202612, review-full]\n');
    expect(page.content).toContain('title: "Context Full Review: Said \\"yes\\" to"\n');
    expect(page.content).toContain('description: "Said \\"yes\\" to the \\\\ plan"\n');
    // No handoff: the summary is the body.
    expect(page.content.endsWith('---\n\nSaid "yes" to\nthe \\ plan\n')).toBe(true);
  });

  test('no summary and no handoff still make a page; an end before the start is put at the start; a bad time makes none; a long summary is cut', () => {
    const bare = buildTimelineFile({ kind: 'gap', periodStart: end, periodEnd: start, summary: '' })!;
    expect(bare.path).toBe('notes/timeline/2026-12/20261216t183000z--20261216t183000z-gap');
    expect(bare.content).toContain('title: "Gap Review"\n');
    expect(bare.content.endsWith('---\n\nNo change.\n')).toBe(true);
    expect(buildTimelineFile({ kind: 'idle', periodStart: new Date(NaN), periodEnd: end, summary: 'x' })).toBeNull();
    const long = buildTimelineFile({ kind: 'idle', periodStart: start, periodEnd: end, summary: 'word '.repeat(200) })!;
    const title = /title: "(.*)"\n/.exec(long.content)![1]!;
    const description = /description: "(.*)"\n/.exec(long.content)![1]!;
    expect([...title].length).toBeLessThanOrEqual(120);
    expect(title.endsWith('…')).toBe(true);
    expect([...description].length).toBeLessThanOrEqual(300);
  });
});
