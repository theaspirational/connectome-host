/**
 * One page of a plan that cannot be written does not lose the others: with no correction left for it the Host leaves it out,
 * writes the rest, and keeps what it was to say on the pass's timeline page for Idle Review (leaveOut).
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { OkfyWriteRefusedError } from '../extensions/bundle-memory/okfy.js';
import { json, lookup, page, scene as open, type ReviewScene, type Scene } from './fixtures/review-pass.js';
import { timelineFoldState, timelineNeedsNotes } from '../extensions/bundle-memory/timeline-file.js';

const scenes: ReviewScene[] = [];
const scene = (input?: Scene) => { const s = open(input); scenes.push(s); return s; };
afterEach(() => { for (const s of scenes.splice(0)) s.close(); });

const NOTE = 'notes/meetings';
const plan = (updates: unknown[], over: Record<string, unknown> = {}) =>
  json({ action: 'plan', summary: 'Day.', candidates: ['day'], handoff: 'Decided: Thursdays.', updates, ...over });
const create = (path: string, body: string, head?: string) => ({ path, mode: 'create', content: page(body, head) });
const KEYS = create('notes/keys', 'Boris has the spare key.');
const undated = create('notes/lease', 'The lease ends soon.', 'type: Memory\ntitle: Lease\ndescription: Lease.\nexpires: soon');

/** OKFy refuses the plan as a whole, `times` times: as it opens, or as it is published. */
const refusePlan = (s: ReviewScene, where: 'opening' | 'publication', times: number) => {
  const memory = s.coordinator.reviewMemory as unknown as { openPlan: (id: string, ...rest: unknown[]) => Promise<{ publish: (...a: unknown[]) => Promise<unknown> }> };
  const openPlan = memory.openPlan.bind(memory);
  memory.openPlan = async (id, ...rest) => {
    const refuse = (at: typeof where) => {
      if (at === where && times-- > 0) throw new OkfyWriteRefusedError(id, 'E_MEMORY_OPERATION: the branch moved', { code: 'E_MEMORY_OPERATION', message: 'the branch moved' });
    };
    refuse('opening');
    const plan = await openPlan(id, ...rest);
    const publish = plan.publish.bind(plan);
    plan.publish = async (...args) => { refuse('publication'); return publish(...args); };
    return plan;
  };
};

describe('one unusable page of a plan', () => {
  test('refused twice: the other page is written, its text is on the open timeline page, and the log says so', async () => {
    const s = scene();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { result } = await s.run('manual', [lookup(['day']), plan([undated, KEYS]), plan([undated, KEYS], { for_notes: 'ignored' })]);
      expect(result).toMatchObject({ ok: true, handoff: 'Decided: Thursdays.', nativeCorrection: 'plan-frontmatter-date', confirmedWrites: { notesCreated: 2 } });
      expect(warn.mock.calls.flat().join('\n')).toContain('left one page out of its plan (plan-frontmatter-date)');
    } finally { warn.mockRestore(); }
    expect([s.text('notes/lease'), s.text('notes/keys') !== null]).toEqual([null, true]);
    const record = s.text(s.timeline()[0]!)!;
    expect(record).toContain('For notes:\nNot written: notes/lease (the host left it out of the plan: plan-frontmatter-date). What it was to say:\nThe lease ends soon.\n');
    expect([timelineFoldState(record), timelineNeedsNotes(record)]).toEqual(['unfolded', true]);
  });

  test('the only page of the plan, and two of them: the record alone is written and the stretch is credited', async () => {
    const s = scene();
    const other = create('notes/part-2', 'More of it.');
    const { result } = await s.run('manual', [lookup(['day']), plan([undated]), plan([undated, other])]);
    expect(result).toMatchObject({ ok: true, reviewedThroughSequence: 2, confirmedWrites: { notesCreated: 1 } });
    expect(s.text(s.timeline()[0]!)).toMatch(/Not written: notes\/(?:lease|part-2)[^]*Not written: notes\/(?:lease|part-2)/);
  });

  test.skipIf(!process.env.OKFY_PYTHON).each([
    'type: Memory\ntitle: 2026-12-26\ndescription: The day of the move.', 'type: Memory\ntitle: 42\ndescription: x', 'type: Memory\ntitle: Keys',
  ])('a title or description that is no text, by the code of the real OKFy: corrected, or left out (%j)', async (head) => {
    const code = (content: string) => {
      const { stdout, stderr } = spawnSync(process.env.OKFY_PYTHON!, ['-I', '-c', `import sys
from okfy import evolution, frontmatter
try: evolution.validate_fields(frontmatter.parse(sys.stdin.read())[0])
except ValueError as error: print(str(error).split(":")[0])`], { input: content, encoding: 'utf8' });
      if (stderr) throw new Error(stderr);
      return stdout.trim() || null;
    };
    const bad = create('notes/move-day', 'Moved.', head);
    const s = scene({ refuse: (_id, content) => code(content) });
    expect((await s.run('manual', [lookup(['day']), plan([KEYS, bad]), plan([KEYS, bad])])).result).toMatchObject({ ok: true, nativeCorrection: 'write-refused-okfy-e-direct-invalid' });
    expect([s.text('notes/move-day'), s.text('notes/keys') !== null]).toEqual([null, true]);
  });

  test('refused by the store: left out by its name alone; the plan is published once, whole', async () => {
    const s = scene({ refuse: (id) => (id === 'notes/keys' ? 'E_PROPOSAL_SECRET' : null) });
    const { result } = await s.run('quiet', [lookup(['day']), plan([create(NOTE, 'Thursdays. [Keys](/notes/standing.md)'), KEYS]), plan([create(NOTE, 'Thursdays. [Keys](/notes/standing.md)'), KEYS])]);
    expect(result).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 2 } });
    const record = s.text(s.timeline()[0]!)!;
    expect(record).toContain('Not written: notes/keys');
    expect(record).not.toContain('Boris');
    expect(s.git('rev-list', '--count', 'main')).toBe('2');
  });

  test('a page the plan did not read: a Pressure and a Gap Review put a page they may not write there too', async () => {
    const s = scene({ pages: { [NOTE]: page('Tuesdays.') } });
    const topic = plan([{ path: NOTE, mode: 'update', content: page('Tuesdays.\nThursdays from May.') }, { path: 'core/standing', mode: 'update', patch: [{ old: 'team', new: 'crew' }] }]);
    expect((await s.run('context-full', [topic, topic])).result).toMatchObject({ ok: true, confirmedWrites: { coreUpdated: 1, notesUpdated: 0 } });
    expect(s.text(s.timeline()[0]!)).toContain('What it was to say:\nTuesdays.\nThursdays from May.');
    const gap = scene();
    const dated = json({ action: 'plan', summary: 'Keys.', candidates: ['key'], handoff: 'Decided.', idle_work: false, updates: [KEYS] });
    expect((await gap.run('gap', [lookup(['key']), dated, dated])).result).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 1 } });
    expect(gap.text(gap.timeline()[0]!)).toContain('Boris has the spare key.');
    expect(timelineFoldState(gap.text(gap.timeline()[0]!)!)).toBe('unfolded');
  });
});

describe('the whole plan is refused, as before', () => {
  const twice = async (s: ReviewScene, updates: unknown[], over: Record<string, unknown> = {}, shows: string[] = []) =>
    (await s.run('manual', [lookup(['day'], shows), plan(updates, over), plan(updates, over)])).result;

  test('another page links to it, or gave lines to it', async () => {
    const linked = scene();
    expect(await twice(linked, [undated, create('notes/index', 'See [lease](/notes/lease.md).')])).toMatchObject({ ok: false, nativeFailureCode: 'plan-scope-refused' });
    const moved = scene({ pages: { [NOTE]: page('Tuesdays.\nThe lease ends soon.') } });
    expect(await twice(moved, [undated, { path: NOTE, mode: 'update', content: page('Tuesdays.') }], {}, [NOTE])).toMatchObject({ ok: false });
    expect(moved.text(NOTE)).toContain('The lease ends soon.');
    for (const s of [linked, moved]) expect([s.timeline(), s.plans]).toEqual([[], []]);
  });

  test('a page that changed on disk; no fold; a stretch whose timeline page stands', async () => {
    const base = scene({ refuse: (id) => (id === 'notes/keys' ? 'E_WRITE_BASE_MOVED' : null) });
    expect(await twice(base, [KEYS])).toMatchObject({ ok: false, nativeFailureCode: 'write-refused' });
    const off = scene({ nativeReview: { v1IdleReview: { fold: false } } });
    expect(await twice(off, [undated, KEYS])).toMatchObject({ ok: false });
    const kept = scene();
    await kept.run('manual', [json({ action: 'no_change', summary: 's', candidates: [] })]);
    expect(await twice(kept, [undated, KEYS])).toMatchObject({ ok: false });
    expect(kept.text('notes/keys')).toBeNull();
  });

  test('a plan that deletes: nothing of it is written', async () => {
    const s = scene({ pages: { [NOTE]: page('Tuesdays.') } });
    Object.assign(s.coordinator.reviewMemory!, { takesDelete: async () => true, remove: async () => {}, deleteBases: async () => ({}) });
    const p = plan([undated, KEYS, { path: NOTE, mode: 'delete', baseSha256: s.sha(NOTE), replacedBy: 'notes/keys' }]);
    const { result } = await s.run('quiet', [lookup(['day'], [NOTE]), p, p], {}, { idleReview: { maxPlanUpdates: 8 } as never });
    expect(result).toMatchObject({ ok: false, nativeFailureCode: 'plan-scope-refused' });
    expect([s.text(NOTE) !== null, s.text('notes/keys'), s.timeline()]).toEqual([true, null, []]);
  });

  test('refused by the store for its format: its text is on the timeline page, and the log says so', async () => {
    const s = scene({ refuse: (id) => (id === 'notes/keys' ? 'E_FRONTMATTER' : null) });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await twice(s, [KEYS])).toMatchObject({ ok: true });
      expect(warn.mock.calls.flat().join('\n')).toContain('its timeline page keeps its text for Idle Review');
    } finally { warn.mockRestore(); }
    expect(s.text(s.timeline()[0]!)).toContain('What it was to say:\nBoris has the spare key.');
  });

  test('a page the pass did not read is left out of a manual and of a Pressure Review as of a Gap Review', async () => {
    const manual = scene({ pages: { [NOTE]: page('Tuesdays.') } });
    expect(await twice(manual, [{ path: NOTE, mode: 'update', content: page('Thursdays.') }, KEYS])).toMatchObject({ ok: true });
    expect([manual.text(NOTE), manual.text('notes/keys') !== null]).toEqual([page('Tuesdays.'), true]);
    const pressure = scene();
    const p = plan([create('core/new-rule', 'Always lock the shed.'), { path: 'core/standing', mode: 'update', patch: [{ old: 'team', new: 'crew' }] }], { for_notes: 'A fact.' });
    expect((await pressure.run('context-full', [p, p])).result).toMatchObject({ ok: true });
    expect([pressure.text('core/new-rule'), pressure.text('core/standing')]).toEqual([null, expect.stringContaining('crew')]);
    const record = pressure.text(pressure.timeline()[0]!)!;
    for (const part of ['A fact.', 'Not written: core/new-rule', 'Always lock the shed.']) expect(record).toContain(part);
  });

  for (const where of ['opening', 'publication'] as const) {
    test(`the plan as a whole is refused at its ${where}: no page is blamed; it is tried once more, and then nothing of it is written`, async () => {
      const core = plan([{ path: 'core/standing', mode: 'update', patch: [{ old: 'team', new: 'crew' }] }], { for_notes: 'A fact.' });
      const alone = json({ action: 'no_change', summary: 'Day.', candidates: [], handoff: 'Decided: Thursdays.', for_notes: 'A fact.' });
      for (const reply of [core, alone]) {
        const once = scene();
        refusePlan(once, where, 1);
        expect((await once.run('context-full', [reply])).result).toMatchObject({ ok: true, handoff: 'Decided: Thursdays.' });
        const record = once.text(once.timeline()[0]!)!;
        expect([record.includes('Decided: Thursdays.'), record.includes('A fact.'), record.includes('Not written')]).toEqual([true, true, false]);
        expect(once.text('core/standing')).toContain(reply === core ? 'crew' : 'team');
        const longer = scene();
        refusePlan(longer, where, 2);
        expect((await longer.run('context-full', [reply])).result).toMatchObject({ ok: false, nativeFailureCode: 'write-refused' });
        expect([longer.timeline(), longer.text('core/standing')!.includes('team')]).toEqual([[], true]);
      }
    });
  }

  test('a plan without a page that gives its record is a no_change, whatever the kind of Review', async () => {
    for (const [trigger, native] of [['quiet', { recordOnly: true }], ['manual', {}]] as const) {
      const s = scene();
      const { result } = await s.run(trigger, [plan([], { candidates: [], ...(trigger === 'quiet' ? { idle_work: false } : {}) })], {}, native as never);
      expect(result).toMatchObject({ ok: true, handoff: 'Decided: Thursdays.' });
      expect(s.timeline()).toHaveLength(1);
    }
  });
});
