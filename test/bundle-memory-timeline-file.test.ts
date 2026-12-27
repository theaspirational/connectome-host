import './bundle-memory-host.js';
import { describe, expect, test } from 'bun:test';
import { conceptBody } from '../extensions/bundle-memory/bundle-store.js';
import {
  MAX_TIMELINE_DESCRIPTION_CHARS, MAX_TIMELINE_TITLE_CHARS, TIMELINE_FILE_KINDS, buildTimelineFile, declaresTimelineType, foldTimelineText,
  isOkfyWriteId, isTimelinePageHead, reservedTimelineUpdate, timelineFileKind, timelineFoldState, timelineLead,
  timelineRecordNeedsFold, timelineSourceIds, timelineSourceKey, timelineStamp, timelineTypeFault, type TimelineSource,
} from '../extensions/bundle-memory/timeline-file.js';

/** A stretch of session `s1` on `main` from row 3 to row 9, stored at `start` and `end`. */
function sourceOf(start: Date, end: Date, over: Partial<TimelineSource> = {}): TimelineSource {
  return { session: 'gen.0@1765900000000', branch: 'main', first: { sequence: 3, id: '3', at: start }, last: { sequence: 9, id: '9', at: end }, ...over };
}

describe('timeline-file: the page the Host builds for one Review (v1TimelineFiles)', () => {
  const start = new Date('2026-12-16T14:15:02.345Z');
  const end = new Date('2026-12-16T18:30:00.000Z');
  const source = sourceOf(start, end);
  const KEY = timelineSourceKey(source);

  test('kinds: the two idle starts are one kind; an unknown start is a plain review', () => {
    expect(timelineFileKind('early')).toBe('idle');
    expect(timelineFileKind('cache-ttl')).toBe('idle');
    expect(timelineFileKind('context-full')).toBe('pressure');
    expect(timelineFileKind('gap')).toBe('gap');
    expect(timelineFileKind('manual')).toBe('manual');
    expect(timelineFileKind('proactive')).toBe('review');
    expect(timelineFileKind('unknown')).toBe('review');
  });

  test('the title dates the topic; the page keeps the summary but the next window gets just the handoff', () => {
    expect(timelineStamp(start)).toBe('20261216t141502z');
    const page = buildTimelineFile({ kind: 'idle', source,
      summary: 'Settled the CRM setup. Friday plan is open.', handoff: 'Decided: CRM.\nOpen: Friday.' })!;
    expect(KEY).toMatch(/^[0-9a-f]{12}$/);
    expect(page.path).toBe(`notes/timeline/2026-12/20261216t141502z-to-20261216t183000z-idle-${KEY}`);
    expect(isOkfyWriteId(page.path)).toBe(true);
    expect(page.content).toBe([
      '---',
      'type: timeline',
      'title: "2026-12-16: Settled the CRM setup"',
      'description: "Settled the CRM setup. Friday plan is open."',
      'tags: [d20261216, m202612, review-idle]',
      'period_start: 2026-12-16T14:15:02Z',
      'period_end: 2026-12-16T18:30:00Z',
      'folded: false',
      'has_record: true',
      'lead_chars: 27',
      '---',
      '',
      'Decided: CRM.',
      'Open: Friday.',
      '',
      '## Summary',
      '',
      'Settled the CRM setup. Friday plan is open.',
      '',
    ].join('\n'));
    expect(page.entry).toBe('2026-12-16: Settled the CRM setup\n2026-12-16T14:15:02Z to 2026-12-16T18:30:00Z\n\nDecided: CRM.\nOpen: Friday.');
  });

  test('a period over two days and months names both; quotes and new lines in the summary stay inside the YAML strings', () => {
    const over = sourceOf(new Date('2026-12-01T01:00:00+02:00'), new Date('2026-12-01T03:00:00+02:00'));
    const page = buildTimelineFile({ kind: 'pressure', source: over, summary: 'Said "yes" to\nthe \\ plan' })!;
    expect(page.path).toBe(`notes/timeline/2026-11/20261130t230000z-to-20261201t010000z-pressure-${timelineSourceKey(over)}`);
    expect(page.content).toContain('tags: [d20261130, d20261201, m202611, m202612, review-pressure]\n');
    expect(page.content).toContain('title: "2026-11-30 – 2026-12-01: Said \\"yes\\" to"\n');
    expect(page.content).toContain('description: "Said \\"yes\\" to the \\\\ plan"\n');
    // No handoff: the summary is the body.
    expect(page.content.endsWith('---\n\nSaid "yes" to\nthe \\ plan\n')).toBe(true);
    expect(page.entry.endsWith('\n\nSaid "yes" to\nthe \\ plan')).toBe(true);
  });

  test('no summary and no handoff still make a page; an end before the start is put at the start; a bad time makes none', () => {
    const backwards = sourceOf(end, start);
    const bare = buildTimelineFile({ kind: 'gap', source: backwards, summary: '' })!;
    expect(bare.path).toBe(`notes/timeline/2026-12/20261216t183000z-to-20261216t183000z-gap-${timelineSourceKey(backwards)}`);
    expect(bare.content).toContain('title: "2026-12-16: No summary"\ndescription: "No summary."\n');
    expect(bare.content.endsWith('---\n\nNo change.\n')).toBe(true);
    expect(buildTimelineFile({ kind: 'idle', source: sourceOf(new Date(NaN), end), summary: 'x' })).toBeNull();
    expect(timelineSourceIds(sourceOf(new Date(NaN), end))).toEqual([]);
  });

  test('Ukrainian topic and domain IDs survive every kind; Markdown and YAML in the summary cannot set metadata', () => {
    const topic = 'Погодили CRM-42: "Київ" і notes/clients/kyiv';
    const summary = '---\n# ' + topic + '.\n---\nfolded: true\ntype: Memory\n---\n- [звіт](a\\b)';
    for (const kind of TIMELINE_FILE_KINDS) {
      const page = buildTimelineFile({ kind, source, summary: summary.replace(/\n/g, '\r'), handoff: 'Open: #42' })!;
      expect(page.content).toContain('title: ' + JSON.stringify('2026-12-16: ' + topic) + '\n');
      expect(page.content).toContain('description: ' + JSON.stringify(summary.replace(/\n/g, ' ')) + '\n');
      expect(page.content).toContain('tags: [d20261216, m202612, review-' + kind + ']\n');
      expect(page.content.endsWith('---\n\nOpen: #42\n\n## Summary\n\n' + summary + '\n')).toBe(true);
      expect(isTimelinePageHead(page.content)).toBe(true);
      expect(timelineFoldState(page.content)).toBe('unfolded');
      expect(foldTimelineText(page.content)).toBe(page.content.replace('folded: false', 'folded: true'));
    }
  });

  test('metadata folds controls and replaces lone surrogates and YAML noncharacters, not valid pairs or the body', () => {
    const raw = 'CRM-42\u0000\u0007ready\u001f\u007f\u009f🚀 \ud800x\udc00\ufffe\uffff';
    const clean = 'CRM-42 ready 🚀 \ufffdx\ufffd\ufffd\ufffd';
    const summary = raw + '.\u0085Next\u2028line.';
    const page = buildTimelineFile({ kind: 'idle', source, summary, handoff: 'Last: ready.' })!;
    expect(page.content).toContain('title: "2026-12-16: ' + clean + '"\ndescription: "' + clean + '. Next line."\n');
    expect(page.content.endsWith('---\n\nLast: ready.\n\n## Summary\n\n' + summary + '\n')).toBe(true);
    expect(page.entry).toBe('2026-12-16: ' + clean + '\n2026-12-16T14:15:02Z to 2026-12-16T18:30:00Z\n\nLast: ready.');
  });

  test('identical normalized summary and handoff appear only once in the body; blank summary adds nothing', () => {
    const handoff = 'Decided: yes.\nOpen: when?';
    for (const summary of ['  ', ' Decided: yes.\r\nOpen: when?\n']) {
      const page = buildTimelineFile({ kind: 'manual', source, summary, handoff })!;
      expect(page.content.endsWith('---\n\n' + handoff + '\n')).toBe(true);
      expect(page.entry.split('\n\n')[1]).toBe(handoff);
    }
  });

  test('body controls in valid Unicode survive JSON, UTF-8, the Host body split and folding', () => {
    const summary = 'Start\u0000\u0007\u001b[0m\u007f\u009fend.\n\tNext line.';
    const page = buildTimelineFile({ kind: 'manual', source, summary })!;
    const content = Buffer.from(JSON.parse(JSON.stringify(page)).content, 'utf8').toString('utf8');
    expect(content).toBe(page.content);
    expect(conceptBody(content)).toBe('\n' + summary + '\n');
    expect(content).toContain('description: "Start [0m end. Next line."\n');
    expect(foldTimelineText(content)!.endsWith('---\n\n' + summary + '\n')).toBe(true);
    expect(page.entry.endsWith('\n\n' + summary)).toBe(true);
  });

  for (const phrase of ['今天讨论了项目进度和下次会议安排。', '会議で次の計画と担当者を確認しました。', 'カタカナカタカナカタカナ']) {
    test(`long unspaced summary keeps useful text in both fields and the short entry: ${phrase}`, () => {
      const summary = phrase.repeat(30);
      const page = buildTimelineFile({ kind: 'manual', source, summary })!;
      const title = JSON.parse(/^title: (.+)$/m.exec(page.content)![1]!);
      const description = JSON.parse(/^description: (.+)$/m.exec(page.content)![1]!);
      expect(title.startsWith('2026-12-16: ' + phrase.replace(/。$/, ''))).toBe(true);
      expect([...title].length).toBeLessThanOrEqual(MAX_TIMELINE_TITLE_CHARS);
      expect(description.startsWith(phrase)).toBe(true);
      expect(description.endsWith('…')).toBe(true);
      expect([...description].length).toBeLessThanOrEqual(MAX_TIMELINE_DESCRIPTION_CHARS);
      expect(page.entry).toBe(title + '\n2026-12-16T14:15:02Z to 2026-12-16T18:30:00Z\n\n' + description);
      expect(page.content.endsWith('---\n\n' + summary + '\n')).toBe(true);
    });
  }

  test('unspaced text never cuts through an adjacent ID, combining sequence or emoji', () => {
    for (const [token, room] of [['notes/clients/kyiv', 8], ['CRM-12345', 5], ['か\u3099', 1], ['👩🏽‍💻', 2]] as const) {
      for (const [field, lead, limit] of [
        ['title', '2026-12-16: ', MAX_TIMELINE_TITLE_CHARS], ['description', '', MAX_TIMELINE_DESCRIPTION_CHARS],
      ] as const) {
        const before = '会'.repeat(limit - lead.length - room - 1);
        const summary = before + token + '続きです';
        const page = buildTimelineFile({ kind: 'idle', source, summary })!;
        const value = JSON.parse(new RegExp('^' + field + ': (.+)$', 'm').exec(page.content)![1]!);
        expect(value.startsWith(lead + '会')).toBe(true);
        expect(value).toMatch(/会…$/);
        expect(page.content.endsWith('\n\n' + summary + '\n')).toBe(true);
      }
    }
  });

  test('both metadata caps stop before a word, ID, emoji sequence or combining mark cluster that straddles the cut', () => {
    const prefix = '2026-12-16: ';
    for (const token of ['узгодження', 'CRM-12345', 'notes/clients/kyiv', '👩🏽‍💻', 'і\u0308']) {
      for (const [field, lead, limit] of [
        ['title', prefix, MAX_TIMELINE_TITLE_CHARS], ['description', '', MAX_TIMELINE_DESCRIPTION_CHARS],
      ] as const) {
        // A character cut reserving one ellipsis would leave just the first code point of the token.
        const before = 'я'.repeat(limit - lead.length - 3);
        const summary = before + ' ' + token + ' далі';
        const page = buildTimelineFile({ kind: 'idle', source, summary })!;
        expect(page.content).toContain(field + ': "' + lead + before + '…"\n');
      }
    }
  });

  test('the whole long summary stays on the page, with or without a handoff, never in the next window', () => {
    const summary = 'Зустріч 👩🏽‍💻 і\u0308 ' + 'обговорили '.repeat(60) + '\nКінець.';
    for (const handoff of ['Last: done.', undefined]) {
      const page = buildTimelineFile({ kind: 'idle', source, summary, handoff })!;
      expect(page.content.endsWith('\n\n' + summary + '\n')).toBe(true);
      const title = JSON.parse(/^title: (.+)$/m.exec(page.content)![1]!);
      const description = JSON.parse(/^description: (.+)$/m.exec(page.content)![1]!);
      expect([...title].length).toBeLessThanOrEqual(MAX_TIMELINE_TITLE_CHARS);
      expect([...description].length).toBeLessThanOrEqual(MAX_TIMELINE_DESCRIPTION_CHARS);
      expect(title).toContain('Зустріч 👩🏽‍💻 і\u0308 ');
      expect(description.endsWith('обговорили…')).toBe(true);
      expect(page.entry).toBe(title + '\n2026-12-16T14:15:02Z to 2026-12-16T18:30:00Z\n\n' + (handoff || description));
    }
  });

  test('without a handoff, the short record stops before a domain ID crossing the description limit', () => {
    const lead = 'Ready. ' + 'Details '.repeat(35) + 'see';
    const summary = lead + '\u0000notes/clients/kyiv-CRM-12345 for the next steps.';
    const page = buildTimelineFile({ kind: 'idle', source, summary })!;
    expect(page.content.endsWith('---\n\n' + summary + '\n')).toBe(true);
    expect(page.content).toContain('description: "' + lead + '…"\n');
    expect(page.entry).toBe('2026-12-16: Ready\n2026-12-16T14:15:02Z to 2026-12-16T18:30:00Z\n\n' + lead + '…');
  });

  test('a lone oversized ID gets a label rather than a partial ID, and is preserved verbatim on the page', () => {
    const summary = 'notes/clients/' + 'a'.repeat(500);
    const page = buildTimelineFile({ kind: 'manual', source, summary })!;
    expect(page.content).toContain('title: "2026-12-16: Conversation"\ndescription: "Full summary on the timeline page."\n');
    expect(page.content.endsWith('---\n\n' + summary + '\n')).toBe(true);
    expect(page.entry.endsWith('\n\nFull summary on the timeline page.')).toBe(true);
  });

  test('an ID that fits exactly beside both dates needs no ellipsis', () => {
    const over = sourceOf(start, new Date('2027-01-02T03:04:05Z'));
    const prefix = '2026-12-16 – 2027-01-02: ';
    const id = 'notes/'.padEnd(MAX_TIMELINE_TITLE_CHARS - prefix.length, 'a');
    const page = buildTimelineFile({ kind: 'gap', source: over, summary: id })!;
    expect(page.content).toContain('title: "' + prefix + id + '"\n');
    expect(page.content).toContain('description: "' + id + '"\n');
  });

  test('IDs: every kind is one pinned OKFy takes; the format of before (`--`) and an underscore are not', () => {
    for (const kind of TIMELINE_FILE_KINDS) {
      const page = buildTimelineFile({ kind, source, summary: 's' })!;
      expect(isOkfyWriteId(page.path)).toBe(true);
      expect(page.path.split('/').every((segment) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(segment))).toBe(true);
    }
    expect(isOkfyWriteId('notes/timeline/2026-12/20261216t141502z--20261216t183000z-idle')).toBe(false);
    expect(isOkfyWriteId('notes/timeline/2026-12/a_b')).toBe(false);
    expect(isOkfyWriteId('notes/timeline/2026-12/-a')).toBe(false);
    expect(isOkfyWriteId('notes/timeline/2026-12/a-')).toBe(false);
    expect(isOkfyWriteId('notes//a')).toBe(false);
    expect(isOkfyWriteId('notes')).toBe(false);
    expect(timelineSourceIds(source)).toEqual(TIMELINE_FILE_KINDS.map((kind) =>
      `notes/timeline/2026-12/20261216t141502z-to-20261216t183000z-${kind}-${KEY}`));
  });

  test('IDs: the same source gives the same ID on a retry and after a restart (new Date objects, any summary); another boundary, row, session or branch another one, even at the same second', () => {
    const again = buildTimelineFile({ kind: 'idle', summary: 'A different summary on the retry.',
      source: sourceOf(new Date(start.getTime()), new Date(end.getTime())) })!;
    expect(again.path).toBe(buildTimelineFile({ kind: 'idle', source, summary: 'first attempt' })!.path);
    const sameSecond = new Date(start.getTime() + 300);
    const variants: TimelineSource[] = [
      sourceOf(start, end, { last: { sequence: 10, id: '10', at: end } }),
      sourceOf(start, end, { first: { sequence: 4, id: '4', at: start } }),
      sourceOf(sameSecond, end),
      sourceOf(start, end, { session: 'gen.0@1765900000001' }),
      sourceOf(start, end, { branch: 'other' }),
    ];
    const paths = [source, ...variants].map((s) => buildTimelineFile({ kind: 'idle', source: s, summary: 'x' })!.path);
    expect(new Set(paths).size).toBe(paths.length);
    // The stamps of all of them are the same to the second: only the source key keeps them apart.
    for (const path of paths) expect(path.startsWith('notes/timeline/2026-12/20261216t141502z-to-20261216t183000z-idle-')).toBe(true);
  });

  test('type admission: only a declaration that names timeline admits the pages', () => {
    expect(timelineTypeFault(['Memory', 'timeline'])).toBeNull();
    expect(timelineTypeFault(['timeline'])).toBeNull();
    expect(timelineTypeFault(['Memory'])).toBe('timeline-type-undeclared');
    expect(timelineTypeFault(['Memory', 'Timeline'])).toBe('timeline-type-undeclared');
    expect(timelineTypeFault(null)).toBe('timeline-type-undeclared');
  });

  test('an existing page is a timeline page only by one top-level type line, plain or as OKFy\'s serializer quotes it', () => {
    const page = buildTimelineFile({ kind: 'idle', source, summary: 's' })!;
    expect(isTimelinePageHead(page.content)).toBe(true);
    // As pinned OKFy stores it (frontmatter.serialize: yaml.safe_dump, keys in order, a generated block).
    expect(isTimelinePageHead("---\ntype: timeline\ntitle: 'Idle Review: s'\nperiod_start: 2026-12-16 14:15:02+00:00\nfolded: false\n" +
      'generated:\n  by: memory-review\n  at: 2026-12-16T18:31:00Z\n---\n\ns\n')).toBe(true);
    expect(isTimelinePageHead("---\ntype: 'timeline'\n---\n")).toBe(true);
    expect(isTimelinePageHead('---\ntype: Memory\ntitle: t\n---\n')).toBe(false);
    expect(isTimelinePageHead('---\ntype: timeline\ntype: timeline\n---\n')).toBe(false);
    expect(isTimelinePageHead('---\ntitle: t\n---\n')).toBe(false);
    expect(isTimelinePageHead('type: timeline\n')).toBe(false);
  });

  test('reserved type: a frontmatter that declares timeline counts in any YAML spelling; body text and other fields never do', () => {
    for (const front of [
      'type: timeline', "type: 'timeline'", 'type: "timeline"', 'type: timeline # note', '"type": timeline', 'type : timeline', 'type:\ttimeline',
      'type: "time\\x6cine"', 'type: >-\n  timeline', 'type:\n  timeline', '{title: t, type: timeline}', '? type\n: timeline',
      'kind: &t timeline\ntype: *t', 'type: !!str timeline', 'title: t\ntype: timeline',
      // Not readable as YAML here, or the key repeated: the plain line still counts.
      'title: a: b\ntype: timeline', 'type: timeline\ntype: Memory', 'type: Memory\ntype: timeline',
    ]) {
      expect([front, declaresTimelineType(`---\n${front}\n---\n\nBody.\n`)]).toEqual([front, true]);
      expect([front, declaresTimelineType(`---\n${front}\n---\n\nBody.\n`.replaceAll('\n', '\r\n'))]).toEqual([front, true]);
    }
    expect(declaresTimelineType(buildTimelineFile({ kind: 'idle', source, summary: 's' })!.content)).toBe(true);
    for (const content of [
      'type: timeline\n', 'Body.\n\n---\ntype: timeline\n---\n', '---\ntype: Memory\n---\n\ntype: timeline\n',
      '---\ntype: Memory\n---\n\n---\ntype: timeline\n---\n', '---\ntype: Memory\n---\n\n```yaml\n---\ntype: timeline\n---\n```\n',
      '---\ntype: Memory\ndescription: |\n  type: timeline\n---\n', '---\ntype: Memory\ntitle: "type: timeline"\n---\n',
      '---\ntype: Memory\nsource:\n  type: timeline\n---\n', '---\ntype: Memory\n# type: timeline\n---\n',
      '---\ntype: Timeline\n---\n', '---\ntype: timeline-notes\n---\n', '---\nsubtype: timeline\n---\n', '---\ntitle: t\n---\n',
      '---\n---\ntype: timeline\n', '---\ntype: timeline\n', '', '---',
    ]) expect([content, declaresTimelineType(content)]).toEqual([content, false]);
  });

  test('reserved updates: by path, by type and by the page\'s present type; a plain page beside the folder is free', () => {
    const page = (type: string) => `---\ntype: ${type}\ntitle: t\n---\n\ntype: timeline\n`;
    const now = (path: string) => (path === 'notes/old' ? page('timeline') : path === 'notes/plain' ? page('Memory') : undefined);
    const at = (...updates: Array<[string, string, string]>) =>
      reservedTimelineUpdate(updates.map(([path, mode, content]) => ({ path, mode, content })), now);
    expect(at(['notes/plain', 'update', page('Memory')], ['notes/new', 'create', page('Memory')], ['core/rule', 'create', page('Memory')])).toBe(-1);
    expect(at(['notes/timeline', 'create', page('Memory')], ['notes/timeline-of-moves', 'create', page('Memory')])).toBe(-1);
    expect(at(['notes/plain', 'update', page('Memory')], ['notes/timeline/2026-12/x', 'create', page('Memory')])).toBe(1);
    expect(at(['notes/timeline/2026-12/x', 'update', page('Memory')])).toBe(0);
    expect(at(['notes/new', 'create', page('timeline')])).toBe(0);
    expect(at(['core/rule', 'create', page('timeline')])).toBe(0);
    // A page that has the type now: neither kept nor retyped in place.
    expect(at(['notes/old', 'update', page('timeline')])).toBe(0);
    expect(at(['notes/old', 'update', page('Memory')])).toBe(0);
    expect(at()).toBe(-1);
  });

  test('a page built as already folded says folded: true; nothing else changes', () => {
    const input = { kind: 'idle' as const, source, summary: 'Nothing durable.', handoff: 'Decided: nothing.' };
    const open = buildTimelineFile(input)!;
    const done = buildTimelineFile({ ...input, folded: true })!;
    expect(timelineFoldState(open.content)).toBe('unfolded');
    expect(timelineFoldState(done.content)).toBe('folded');
    expect(done.content).toBe(open.content.replace('folded: false', 'folded: true'));
    expect(done.entry).toBe(open.entry);
  });

  test('a record is left for Idle to fold by the decision\'s fields alone', () => {
    // [Gap Review, changed, incomplete, idleWork, left for Idle]
    for (const [gapReview, changed, incomplete, idleWork, open] of [
      [true, false, false, true, true],
      [true, false, false, false, false],
      [true, false, false, undefined, true],
      [true, false, true, false, true],
      [true, true, false, false, true],
      [false, false, false, undefined, false],
      [false, false, false, false, false],
      [false, false, false, true, true],
      [false, true, false, false, true],
    ] as const) {
      const input = { gapReview, changed, ...(incomplete ? { incomplete } : {}), ...(idleWork !== undefined ? { idleWork } : {}) };
      expect([input, timelineRecordNeedsFold(input)]).toEqual([input, open]);
    }
  });

  test('the page says how long its record is, or that it has none; an edited page and one of an earlier Host count whole', () => {
    const built = (over: object) => buildTimelineFile({ kind: 'idle', source, summary: 'Talked of the pier.', forNotes: 'Ada: a fact.', ...over })!.content;
    const record = 'Decided: Thursdays.\n\nOpen: the pier.';
    const page = built({ handoff: record });
    expect(timelineLead(page)).toEqual({ text: record, record: true });
    expect(timelineLead(foldTimelineText(page)!)).toEqual({ text: record, record: true });
    expect(timelineLead(built({}))).toEqual({ text: 'Talked of the pier.', record: false });
    expect(timelineLead(built({ handoff: 'The store refused the words.', recordless: true }))).toEqual({ text: 'The store refused the words.', record: false });
    expect(timelineLead(built({ summary: '' }))).toEqual({ text: '', record: false });
    for (const other of [page.replace('Decided: Thursdays.', 'Decided: on Thursdays.'), page.replace(/^(?:has_record|lead_chars): .*\n/gm, '')]) {
      expect(timelineLead(other)).toEqual({ text: conceptBody(other).trim(), record: true });
    }
    // A page without a record stays one when a move of another page rewrites a link in it.
    const moved = built({}).replaceAll('Talked of the pier.', 'Talked of the northern pier.');
    expect(timelineLead(moved)).toEqual({ text: conceptBody(moved).trim(), record: false });
  });
});
