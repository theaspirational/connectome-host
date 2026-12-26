/**
 * What the Host fills in a page a plan writes instead of refusing the plan for it: the base from its own read, the
 * page's type and the owner's fields, a verified_at (page-fields.ts).
 */
import { afterEach, expect, test } from 'bun:test';
import { json, lookup, page, scene as open, type ReviewScene, type Scene } from './fixtures/review-pass.js';

const scenes: ReviewScene[] = [];
const scene = (input?: Scene) => { const s = open(input); scenes.push(s); return s; };
afterEach(() => { for (const s of scenes.splice(0)) s.close(); });

const NOTE = 'notes/meetings';
const HEAD = 'type: Memory\ntitle: Meetings\ndescription: When we meet.\nokf_id: ab12\nverified:\n  by: ada';
const plan = (...updates: unknown[]) => json({ action: 'plan', summary: 'Day.', candidates: ['day'], handoff: 'Decided: Thursdays.', updates });
const today = () => new Date().toISOString().slice(0, 10);

test('a wrong base, another type, an owner field, a date in words: written at once, as the page has them', async () => {
  const s = scene({ pages: { [NOTE]: page('Tuesdays.', HEAD) } });
  const day = today();
  const { result, said } = await s.run('manual', [lookup(['day'], [NOTE]), plan(
    { path: NOTE, mode: 'update', baseSha256: '0'.repeat(64), content: '---\ntype: Rule\nverified: no\nverified_at: today\n---\nThursdays.\n' },
    { path: 'notes/keys', mode: 'create', baseSha256: 'f'.repeat(64), content: '---\ntype: Memory\ntitle: Keys\ndescription: Keys.\nverified: true\n---\nBoris has it.\n' },
  )]);
  expect(said).toHaveLength(2);
  expect(result).toMatchObject({ ok: true, confirmedWrites: { notesUpdated: 1 } });
  expect(result).not.toHaveProperty('nativeCorrection');
  expect([day, today()].map((at) => `---\ntype: Memory\ntitle: Meetings\ndescription: When we meet.\nverified:\n  by: ada\nverified_at: ${at}\nokf_id: ab12\n---\nThursdays.\n`))
    .toContain(s.text(NOTE)!);
  expect(s.text('notes/keys')).toBe('---\ntype: Memory\ntitle: Keys\ndescription: Keys.\n---\nBoris has it.\n');
});

test('two versions read: a plan that names the older one is refused, one that names none is written', async () => {
  const s = scene({ pages: { [NOTE]: page('Tuesdays.', HEAD) } });
  const older = s.sha(NOTE);
  const update = (baseSha256?: string) => plan({ path: NOTE, mode: 'update', baseSha256, content: 'Thursdays.\n' });
  const show = s.coordinator.reviewMemory!.show!;
  let reads = 0;
  s.coordinator.reviewMemory!.show = async (id, options) => {
    if (++reads === 2) s.put(NOTE, page('Mondays.', HEAD));
    return show(id, options);
  };
  const { result, said } = await s.run('manual', [lookup(['day'], [NOTE]), lookup(['week day'], [NOTE]), update(older), update()]);
  expect(said[3]).toContain(`the "baseSha256" of ${NOTE} is not that of the version this pass read, which is`);
  expect(result).toMatchObject({ ok: true, nativeCorrection: 'plan-base-mismatch' });
  expect(s.text(NOTE)).toBe(page('Thursdays.', HEAD).replace('---\nThursdays', '---\n\nThursdays'));
});

test('a create of a page that is there, an expires in words and an unknown page are still refused', async () => {
  const s = scene({ pages: { [NOTE]: page('Tuesdays.', HEAD) } });
  const { said } = await s.run('manual', [lookup(['day'], [NOTE]),
    plan({ path: NOTE, mode: 'create', content: page('Thursdays.') }),
    plan({ path: NOTE, mode: 'update', content: '---\nexpires: soon\n---\nThursdays.\n' }),
    plan({ path: 'notes/none', mode: 'update', content: page('x') })]);
  expect(said[2]).toContain(`${NOTE} exists already`);
  expect(said[3]).toContain('"expires" in the frontmatter');
  expect(s.text(NOTE)).toContain('Tuesdays.');
});
