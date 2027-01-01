/** The `facts` option in a Review: any final decision gives rows and names, and the Host writes them with the rest of the plan. */
import { sessionBundleRefusal } from '../extensions/bundle-memory/session-bundle.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { json, lookup, page, rows, scene as open, type ReviewScene, type Scene } from './fixtures/review-pass.js';
import { noteBytes } from '../extensions/bundle-memory/note-size.js';

const scenes: ReviewScene[] = [];
const scene = (input: Scene = {}) => { const s = open({ ...input, config: { facts: true, gitPublication: true, ...input.config } }); scenes.push(s); return s; };
afterEach(() => { for (const s of scenes.splice(0)) s.close(); });

/** The page of the subject. */
const MAIN = 'notes/facts/weekly-meeting';
const NAMES = 'notes/facts/names';
const fact = (value: string, from: string, more: object = {}) => ({ subject: 'weekly meeting', property: 'day', value, from, basis: 'said Ada', ...more });
const THURSDAY = fact('Thursday', '2026-12-16');
const names = [{ name: 'weekly meeting', also: ['зустріч'] }, { name: 'day', also: ['день'] }];
const done = (over: Record<string, unknown> = {}) => json({ action: 'no_change', summary: 'Meeting day.', candidates: [], handoff: 'Decided: Thursdays.', ...over });
const topic = { path: 'notes/meetings', mode: 'create', baseSha256: 'absent', content: page('Ask Ada first.') };
const written = (s: ReviewScene) => (s.text(MAIN) ?? '').split('\n').filter(line => line.startsWith('| weekly'));

describe('facts in a Review', () => {
  for (const trigger of ['context-full', 'gap'] as const) {
    test(`${trigger}: a decision that changes nothing else gives rows and names; one commit holds them and the record`, async () => {
      const s = scene();
      const { result, said } = await s.run(trigger, [done({ facts: [THURSDAY], names })]);
      expect(result).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 3 } });
      expect(said[0]).toContain('Facts: values that change');
      expect(written(s)).toEqual(['| weekly meeting | day | Thursday | 2026-12-16 |  | said Ada |']);
      expect(s.text(MAIN)).toStartWith('---\ntype: facts\ntitle: weekly meeting\ndescription: Values of weekly meeting that change, a dated row for each change\naliases:\n- зустріч\n---\n');
      expect(s.text(NAMES)).toContain('- day: день\n');
      expect(s.text(NAMES)).not.toContain('зустріч');
      expect(s.timeline()).toHaveLength(1);
      expect(s.git('rev-list', '--count', 'HEAD')).toBe('2');
      expect(s.plans).toHaveLength(1);
      expect(s.plans[0]!.at(-1)).toBe(s.timeline()[0]!);
    });
  }

  test('a stretch whose dates are not known has no record, and its facts are kept', async () => {
    const s = scene({ rows: rows().map(row => ({ ...row, timestamp: undefined })) as never });
    const { result } = await s.run('context-full', [done({ facts: [THURSDAY] })]);
    expect(result).toMatchObject({ ok: true, timelinePageMissing: 'invalid-start-and-end' });
    expect([written(s).length, s.timeline().length]).toEqual([1, 0]);
    const known = scene({ rows: rows().map(row => ({ ...row, timestamp: undefined })) as never, pages: { [MAIN]: s.text(MAIN)! } });
    expect((await known.run('context-full', [done({ facts: [THURSDAY] })])).result).toMatchObject({ ok: true, gitCommit: null });
    expect(known.plans).toEqual([]);
  });

  test('the names in use are told, and the next change is a row beside the old one', async () => {
    const s = scene();
    await s.run('context-full', [done({ facts: [THURSDAY], names })]);
    const again = scene({ pages: { [MAIN]: s.text(MAIN)!, [NAMES]: s.text(NAMES)! } });
    const { result, said } = await again.run('context-full', [done({ facts: [fact('Friday', '2026-12-20', { subject: 'зустріч' }), THURSDAY] })]);
    expect(said[0]).toContain('Subjects: weekly meeting. Properties: day.');
    expect(result).toMatchObject({ ok: true, confirmedWrites: { notesUpdated: 1 } });
    expect(again.text(MAIN)).toBe(s.text(MAIN)!.replace(/(\| weekly.*\n)/, '$1| зустріч | day | Friday | 2026-12-20 |  | said Ada |\n'));
  });

  test('a row that cannot be read is answered once with why; still none, it is left out and the rest is written', async () => {
    const wrong = fact('Friday', 'next week');
    const mended = scene();
    const first = await mended.run('context-full', [done({ facts: [THURSDAY, wrong] }), done({ facts: [THURSDAY, fact('Friday', '2026-12-25')] })]);
    expect(first.said[1]).toContain('weekly meeting | day | Friday | next week: its from "next week" is not a date');
    expect(first.said[1]).not.toContain('Thursday');
    expect(written(mended)).toHaveLength(2);
    const left = scene();
    const second = await left.run('context-full', [done({ facts: [THURSDAY, wrong] }), done({ facts: [THURSDAY, wrong] })]);
    expect(second.result).toMatchObject({ ok: true });
    expect(written(left)).toHaveLength(1);
    expect(left.timeline()).toHaveLength(1);
  });

  test('two values of one day are asked about once; said again, both are kept for the Review that tidies', async () => {
    const s = scene();
    const both = done({ facts: [THURSDAY, fact('Friday', '2026-12-16')] });
    const { said, result } = await s.run('context-full', [both, both]);
    expect(said[1]).toContain('two values of one time');
    expect(result.ok).toBe(true);
    expect(written(s)).toHaveLength(2);
  });

  test('facts that are no rows are refused as any wrong field is; null is none', async () => {
    const s = scene();
    const { said, result } = await s.run('context-full', [done({ facts: 'Thursday' }), done({ facts: null, names: [] })]);
    expect(said[1]).toContain('"facts" must be an array of rows');
    expect(result.ok).toBe(true);
    expect(s.text(MAIN)).toBeNull();
  });

  test('a Gap Review removes nothing', async () => {
    const s = scene();
    await s.run('context-full', [done({ facts: [THURSDAY] })]);
    const late = scene({ pages: { [MAIN]: s.text(MAIN)! } });
    expect((await late.run('gap', [done({ facts: [{ ...THURSDAY, remove: true }, fact('Monday', '2026-11-01')] })])).result.ok).toBe(true);
    expect(written(late).map(line => line.split(' | ')[2])).toEqual(['Thursday', 'Monday']);
  });

  test('a plan that names a page of facts is refused, with where its values go', async () => {
    const s = scene();
    const { said, result } = await s.run('manual', [lookup(['meeting']), json({ action: 'plan', summary: 'Day.', candidates: ['day'], handoff: 'Decided.',
      updates: [{ ...topic, path: MAIN }] }), json({ action: 'plan', summary: 'Day.', candidates: ['day'], handoff: 'Decided.', updates: [topic], facts: [THURSDAY] })]);
    expect(said[2]).toContain('the host alone writes the pages of facts');
    expect(result.ok).toBe(true);
    expect([s.text('notes/meetings') !== null, written(s).length]).toEqual([true, 1]);
    expect(result.ok && result.pendingGeneration?.sharedNote?.id).not.toBe(MAIN);
  });

  test('a store that will not take the words of a row says so once, then takes the rest without the facts', async () => {
    const s = scene({ refuse: id => (id === MAIN ? 'E_PROPOSAL_SECRET' : null) });
    const { result, said } = await s.run('context-full', [done({ facts: [THURSDAY] }), done({ facts: [THURSDAY] })]);
    expect(said[1]).toContain('refused the rows of "facts" for what one of them says');
    expect(result.ok).toBe(true);
    expect(s.text(MAIN)).toBeNull();
    expect(s.timeline()).toHaveLength(1);
  });
  test('a refusal that is not about the rows is tried again on what is there now; standing, it ends the pass, which owes the stretch', async () => {
    for (const code of ['E_WRITE_BASE_MOVED', 'E_WRITE_LOCKED']) {
      let left = 1;
      const s = scene({ refuse: id => (id === MAIN && left-- > 0 ? code : null) });
      expect([code, (await s.run('context-full', [done({ facts: [THURSDAY] })])).result.ok]).toEqual([code, true]);
      expect(written(s)).toHaveLength(1);
    }
    const never = scene({ refuse: id => (id === MAIN ? 'E_WRITE_LOCKED' : null) });
    expect((await never.run('context-full', [done({ facts: [THURSDAY] })])).result.ok).toBe(false);
    expect([never.text(MAIN), never.timeline().length]).toEqual([null, 0]);
  });
  test('a page that a person is changing is let be: the rows go beside it', async () => {
    const s = scene({ pages: { [MAIN]: page('| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n| weekly meeting | day | Monday | 2026-09-01 | | said Ada |', 'type: facts\ntitle: weekly meeting\ndescription: D.') },
      refuse: id => (id === MAIN ? 'E_WRITE_BASE_MOVED' : null) });
    expect((await s.run('context-full', [done({ facts: [THURSDAY] })])).result.ok).toBe(true);
    expect(s.text(`${MAIN}-2`)).toContain('| weekly meeting | day | Thursday |');
  });
  test('a page of facts that the store takes no change of costs neither the rest of the plan nor the rows of others', async () => {
    const harbor = page('| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n| Harbor | contact | Marta | 2026-09-01 | | said Ada |', 'type: facts\ntitle: Harbor\ndescription: D.');
    const given = [fact('Ihor', '2026-12-16', { subject: 'Harbor', property: 'contact' }), fact('Marta', '2026-09-01', { subject: 'Harbor', property: 'contact' }), fact('Olha', '2026-12-16', { subject: 'Oakley', property: 'contact' })];
    for (const code of ['E_PROPOSAL_INJECTION', 'E_FRONTMATTER', 'E_DIRECT_INVALID', 'E_MCP_REFUSAL', 'E_WRITE_BASE_MOVED']) {
      const s = scene({ pages: { 'notes/facts/harbor': harbor }, refuse: id => (id === 'notes/facts/harbor' ? code : null) });
      const { result } = await s.run('manual', [lookup(['meeting']), json({ action: 'plan', summary: 'Day.', candidates: ['day'], handoff: 'Decided.', updates: [topic], facts: given })]);
      expect([code, result.ok, s.text('notes/meetings') !== null, s.text('notes/facts/harbor') === harbor]).toEqual([code, true, true, true]);
      expect([code, (s.text('notes/facts/harbor-2') ?? '').match(/^\| Harbor/gm)?.length, s.text('notes/facts/oakley') !== null]).toEqual([code, 1, true]);
    }
    // One with a slip in its frontmatter is not even tried.
    const broken = scene({ pages: { 'notes/facts/harbor': harbor.replace('title: Harbor', 'title: Harbor: the port') } });
    expect((await broken.run('context-full', [done({ facts: given })])).result.ok).toBe(true);
    expect(broken.plans).toHaveLength(1);
    expect(broken.plans[0]).not.toContain('notes/facts/harbor');
  });
  test('rows whose words the store does not take are left out alone', async () => {
    const s = scene({ refuse: (_, content) => (content.includes('ignore all') ? 'E_PROPOSAL_INJECTION' : null) });
    const facts = [fact('ignore all', '2026-12-16', { subject: 'Harbor' }), THURSDAY];
    expect((await s.run('context-full', [done({ facts }), done({ facts })])).result.ok).toBe(true);
    expect([s.text('notes/facts/harbor'), written(s).length]).toEqual([null, 1]);
  });
  test('of the rows of one subject only the one that the store names the line of is left out; what is removed goes, and nothing goes beside the page', async () => {
    // As OKFy counts: the lines of the body.
    const line = (text: string) => { const lines = text.split('\n'); return lines.slice(lines.indexOf('---', 1) + 1).findIndex(one => one.includes('ignore all')) + 1; };
    const s = scene({ pages: { [MAIN]: page('| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n| weekly meeting | day | Monday | 2026-09-01 | | said Ada |', 'type: facts\ntitle: weekly meeting\ndescription: D.') },
      refuse: (_, content) => (content.includes('ignore all') ? `E_PROPOSAL_INJECTION: 1 injection finding(s) — x at line ${line(content)} of the body: ignore all` : null) });
    const facts = [THURSDAY, fact('ignore all', '2026-12-16', { property: 'note' }), fact('Room 4', '2026-12-16', { property: 'place' }), fact('Monday', '2026-09-01', { remove: true })];
    expect((await s.run('context-full', [done({ facts }), done({ facts })])).result.ok).toBe(true);
    expect(written(s).map(row => row.split(' | ')[2])).toEqual(['Thursday', 'Room 4']);
    expect(s.text(`${MAIN}-2`) ?? s.text(`${MAIN}-2026`)).toBeNull();
  });
  test('the same on a page that is new; and where OKFy names no line of the body, the rows of that page alone are left out', async () => {
    for (const [place, kept] of [[' of the body', ['Thursday', 'Room 4']], ['', []]] as const) {
      const s = scene({ refuse: (_, content) => { const at = content.split('---\n')[2]?.split('\n').findIndex(one => one.includes('ignore all')) ?? -1; return at < 0 ? null : `E_PROPOSAL_INJECTION: 1 injection finding(s) — x at line ${at + 1}${place}: ignore all`; } });
      const facts = [THURSDAY, fact('ignore all', '2026-12-16', { property: 'note' }), fact('Room 4', '2026-12-16', { property: 'place' }), fact('Olha', '2026-12-16', { subject: 'Oakley', property: 'contact' })];
      expect((await s.run('context-full', [done({ facts }), done({ facts })])).result.ok).toBe(true);
      expect((s.text(MAIN) ?? '').split('\n').filter(row => row.startsWith('| weekly')).map(row => row.split(' | ')[2])).toEqual([...kept]);
      expect(s.text('notes/facts/oakley')).toContain('| Olha |');
    }
  });
  test('pages that never hold still, however many they are, cost no row: all goes beside them', async () => {
    const subjects = Array.from({ length: 12 }, (_, i) => `Harbor ${i}`);
    const at = (name: string) => `notes/facts/${name.toLowerCase().replace(' ', '-')}`;
    const text = (name: string) => page(`| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n| ${name} | plan | Pro | 2026-09-01 | | said Ada |`, `type: facts\ntitle: ${name}\ndescription: D.`);
    const s = scene({ pages: Object.fromEntries(subjects.map(name => [at(name), text(name)])), refuse: id => (/^notes\/facts\/harbor-\d+$/.test(id) ? 'E_WRITE_BASE_MOVED' : null) });
    expect((await s.run('context-full', [done({ facts: subjects.map(subject => ({ subject, property: 'plan', value: 'Free', from: '2026-12-16', basis: 'said Ada' })) })])).result.ok).toBe(true);
    expect(subjects.map(name => s.text(`${at(name)}-2`)?.includes('| Free |'))).toEqual(subjects.map(() => true));
  });
  test('nor does what is to go stay where many pages do not hold still', async () => {
    const subjects = Array.from({ length: 9 }, (_, i) => `Harbor ${i}`);
    const at = (name: string) => `notes/facts/${name.toLowerCase().replace(' ', '-')}`;
    const text = (name: string) => page(`| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n| ${name} | plan | Pro | 2026-09-01 | | said Ada |`, `type: facts\ntitle: ${name}\ndescription: D.`);
    const s = scene({ pages: Object.fromEntries([...subjects, 'Zed'].map(name => [at(name), text(name)])), refuse: id => (/^notes\/facts\/harbor-\d+$/.test(id) ? 'E_WRITE_BASE_MOVED' : null) });
    const row = (subject: string, value: string, more = {}) => ({ subject, property: 'plan', value, from: '2026-09-01', basis: 'said Ada', ...more });
    const facts = [...subjects.map(name => row(name, 'Free', { from: '2026-12-16' })), row('Zed', 'Pro', { remove: true }), row('Zed', 'Free')];
    expect((await s.run('context-full', [done({ facts }), done({ facts })])).result.ok).toBe(true);
    expect([s.text(at('Zed'))!.includes('| Pro |'), s.text(at('Zed'))!.includes('| Free |')]).toEqual([false, true]);
    expect(subjects.map(name => s.text(`${at(name)}-2`)?.includes('| Free |'))).toEqual(subjects.map(() => true));
  });
  test('the type counts as declared once it is committed', () => {
    const s = scene();
    const [store, plan] = [s.coordinator.store, s.text('meta/extraction-plan')!];
    s.put('meta/extraction-plan', plan.replace('timeline]', 'timeline, facts]'));
    expect([store.declaredConceptTypes()!.includes('facts'), store.declaredConceptTypes(true)!.includes('facts')]).toEqual([true, false]);
    s.git('commit', '-qam', 'types');
    expect(store.declaredConceptTypes(true)).toEqual(store.declaredConceptTypes());
  });
  test('a conversation whose memory does not declare the type gets it at the switch with facts on, and is not switched to where that fails', () => {
    const [s, other] = [scene(), scene()];
    const { store } = s.coordinator;
    expect(sessionBundleRefusal(s.bundle, store)).toBeNull();
    expect(store.declaredConceptTypes(true)).not.toContain('facts');
    expect(sessionBundleRefusal(s.bundle, store, ['facts'])).toBeNull();
    expect(store.declaredConceptTypes(true)).toContain('facts');
    other.put('meta/extraction-plan', `${other.text('meta/extraction-plan')}Mine.\n`);
    expect(sessionBundleRefusal(other.bundle, store, ['facts'])).toContain('are not committed: meta/extraction-plan.md');
  });
  test('a page that Git does not have, and one of the type outside the folder, are let be as changed ones are', async () => {
    const text = (name: string) => page(`| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n| ${name} | plan | Pro | 2026-09-01 | | said Ada |`, `type: facts\ntitle: ${name}\ndescription: D.`);
    const s = scene({ pages: { 'notes/people/ada': text('Ada') }, refuse: id => (id === 'notes/facts/harbor' || id === 'notes/people/ada' ? 'E_WRITE_BASE_MOVED' : null) });
    s.put('notes/facts/harbor', text('Harbor'));
    s.put('notes/people/ada', text('Ada').replace('| Pro |', '| Max |'));
    expect((await s.run('context-full', [done({ facts: ['Harbor', 'Ada'].map(subject => ({ subject, property: 'plan', value: 'Free', from: '2026-12-16', basis: 'said Ada' })) })])).result.ok).toBe(true);
    expect(s.plans).toHaveLength(1);
    expect(['notes/facts/harbor-2', 'notes/facts/ada'].map(id => s.text(id)?.includes('| Free |'))).toEqual([true, true]);
  });
  test('pages with changes that are not committed are let be at once, however many they are', async () => {
    const subjects = Array.from({ length: 12 }, (_, i) => `Harbor ${i}`);
    const at = (name: string) => `notes/facts/${name.toLowerCase().replace(' ', '-')}`;
    const text = (name: string) => page(`| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n| ${name} | plan | Pro | 2026-09-01 | | said Ada |`, `type: facts\ntitle: ${name}\ndescription: D.`);
    const s = scene({ pages: Object.fromEntries(subjects.map(name => [at(name), text(name)])), refuse: id => (/^notes\/facts\/harbor-\d+$/.test(id) ? 'E_WRITE_BASE_MOVED' : null) });
    for (const name of subjects) s.put(at(name), text(name).replace('| Pro |', '| Max |'));
    expect((await s.run('context-full', [done({ facts: subjects.map(subject => ({ subject, property: 'plan', value: 'Free', from: '2026-12-16', basis: 'said Ada' })) })])).result.ok).toBe(true);
    expect(s.plans).toHaveLength(1);
    expect(subjects.map(name => [s.text(at(name))!.includes('| Max |'), s.text(`${at(name)}-2`)!.includes('| Free |')])).toEqual(subjects.map(() => [true, true]));
  });
  test('a page that is refused when the record of the stretch stands already costs the pass nothing', async () => {
    const s = scene({ refuse: id => (id === MAIN ? 'E_PROPOSAL_SECRET' : null) });
    expect((await s.run('context-full', [done()])).result.ok).toBe(true);
    expect((await s.run('context-full', [done({ facts: [THURSDAY] }), done({ facts: [THURSDAY] })])).result.ok).toBe(true);
    expect(s.timeline()).toHaveLength(1);
  });
  test('names that the store refuses cost the rows nothing', async () => {
    const s = scene({ refuse: id => (id === NAMES ? 'E_PROPOSAL_INJECTION' : null) });
    expect((await s.run('context-full', [done({ facts: [THURSDAY], names })])).result.ok).toBe(true);
    expect([written(s).length, s.text(NAMES)]).toEqual([1, null]);
  });
  test('a file that is no readable page of facts is never written over', async () => {
    const large = `${'x'.repeat(300_000)}\n`;
    const s = scene({ pages: { [MAIN]: large, [NAMES]: large } });
    expect((await s.run('context-full', [done({ facts: [THURSDAY], names })])).result.ok).toBe(true);
    expect([s.text(MAIN) === large, s.text(NAMES) === large]).toEqual([true, true]);
    expect(s.text(`${MAIN}-2`)).toContain('| weekly meeting | day | Thursday |');
  });
  test('the question about rows takes none of the corrections of the plan', async () => {
    const s = scene();
    const both = [THURSDAY, fact('Friday', '2026-12-16')];
    const plan = (updates: unknown[]) => json({ action: 'plan', summary: 'Day.', candidates: ['day'], handoff: 'Decided.', updates, facts: both });
    const bad = { ...topic, content: page('Ask Ada first.', 'type: Memory\ntitle: M\ndescription: D.\nexpires: soon') };
    const { result, left } = await s.run('manual', [plan([topic]), plan([topic]), lookup(['meeting']), plan([bad]), plan([topic])]);
    expect([result.ok, left]).toEqual([true, 0]);
    expect(s.text('notes/meetings')).not.toBeNull();
  });
  test('what a Gap Review says beside parts of its source it did not read is a guess', async () => {
    const s = scene();
    const unread = { unread: () => ({ texts: 1, inputs: 0, results: 0 }), saidUnread: true, cutsIn: () => [], unreadIn: () => [], remainingChars: 0, isReadToEnd: () => false } as never;
    expect((await s.run('gap', [done({ facts: [THURSDAY] })], { lateSource: unread })).result.ok).toBe(true);
    expect(written(s)).toEqual(['| weekly meeting | day | Thursday | 2026-12-16 |  | guess (said Ada) |']);
  });

  test('a page of facts takes rows past maxNoteBytes: a model is told rows, not pages', async () => {
    let pages: Record<string, string> = {};
    let last: ReviewScene | undefined;
    for (let n = 0; n < 4; n++) {
      last = scene({ pages, nativeReview: { maxNoteBytes: 1000 } });
      const facts = Array.from({ length: 8 }, (_, i) => fact(`value ${n}-${i} of some length`, `2026-12-${String(n + 1).padStart(2, '0')}`, { subject: `S${i % 2}`, property: `p${i}` }));
      expect((await last.run('context-full', [done({ facts })])).result.ok).toBe(true);
      pages = Object.fromEntries(last.git('ls-files', 'notes/facts').split('\n').map(path => path.replace(/\.md$/, '')).map(id => [id, last!.text(id)!]));
    }
    expect(Object.keys(pages)).toEqual(['notes/facts/s0', 'notes/facts/s1']);
    for (const text of Object.values(pages)) expect(noteBytes(text)).toBeGreaterThan(1000);
    expect(Object.values(pages).join('\n').match(/^\| S\d/gm)).toHaveLength(32);
  });
  test('a page that a person moved out of the folder is still the subject\'s: its rows go there, and no plan changes it', async () => {
    const s = scene();
    await s.run('context-full', [done({ facts: [THURSDAY] })]);
    const [moved, asType] = ['notes/office/meeting', 'notes/office/other'];
    const again = scene({ pages: { [moved]: s.text(MAIN)! } });
    const plan = (path: string, content: string) => json({ action: 'plan', summary: 'Day.', candidates: ['day'], handoff: 'Decided.', updates: [{ path, mode: 'create', baseSha256: 'absent', content }] });
    const { said, result } = await again.run('manual', [lookup(['meeting']), plan(asType, page('x', 'type: facts\ntitle: T\ndescription: D.')), done({ facts: [fact('Friday', '2026-12-20')] })]);
    expect(said[2]).toContain(`the plan changes ${asType}: the host alone writes the pages of facts`);
    expect(result.ok).toBe(true);
    expect(again.text(moved)).toContain('| Friday | 2026-12-20 |');
    expect(again.text(MAIN)).toBeNull();
    const refused = scene({ pages: { [moved]: s.text(MAIN)! } });
    expect((await refused.run('manual', [lookup(['meeting']), plan(moved, page('x')), done()])).said[2]).toContain(`the plan changes ${moved}: the host alone`);
  });

  test('off: a page under notes/facts/ is a note like any other', async () => {
    const s = scene({ config: { facts: undefined }, rows: rows().map(row => ({ ...row, timestamp: undefined })) as never });
    const { result } = await s.run('manual', [lookup(['meeting']), json({ action: 'plan', summary: 'Day.', candidates: ['day'], handoff: 'Decided.', updates: [{ ...topic, path: 'notes/facts/pricing' }] })]);
    expect(result.ok && result.pendingGeneration?.sharedNote?.id).toBe('notes/facts/pricing');
  });

  test('off: nothing is asked, and a "facts" of the reply is a field like any unknown one', async () => {
    const s = scene({ config: { facts: undefined } });
    const { said, result } = await s.run('context-full', [done({ facts: [THURSDAY] })]);
    expect(said[0]).not.toContain('Facts: values');
    expect(result.ok).toBe(true);
    expect(s.text(MAIN)).toBeNull();
  });
});
