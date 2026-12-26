/**
 * OKFy refuses the words of a pass's timeline record (like a secret, or like an instruction to a model): one correction that
 * names the record and the fault, then a page of the Host's own without those words. The record itself stays owed.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { json, lookup, page, scene as open, type ReviewScene, type Scene } from './fixtures/review-pass.js';
import { timelineRecordAtCredit } from '../extensions/bundle-memory/timeline-context.js';
import { timelineFoldState } from '../extensions/bundle-memory/timeline-file.js';

const scenes: ReviewScene[] = [];
const warn = spyOn(console, 'warn').mockImplementation(() => {});
const scene = (input?: Scene) => { const s = open(input); scenes.push(s); return s; };
afterEach(() => { for (const s of scenes.splice(0)) s.close(); warn.mockClear(); });

const TOKEN = 'token-of-ada-1234';
const refuse = (code: string) => (_id: string, content: string) => (content.includes(TOKEN) ? code : null);
const final = (handoff: string, over: Record<string, unknown> = {}) =>
  json({ action: 'no_change', summary: 'Meeting day.', candidates: [], handoff, ...over });

describe('the store refuses the words of the timeline record', () => {
  for (const [code, fault] of [['E_PROPOSAL_SECRET', 'a value that looks like a secret'], ['E_PROPOSAL_INJECTION', 'read as an instruction to a model']] as const) {
    test(`${code}: the correction names the record and the fault, not a page or a format; a clean record is then written`, async () => {
      const s = scene({ refuse: refuse(code) });
      const { result, said } = await s.run('manual', [final(`Decided: ${TOKEN}.`), final('Decided: Ada gave a token.')]);
      expect(said[1]).toContain('the memory store refused the timeline record, which the host makes of the texts of your final decision');
      expect(said[1]).toContain(fault);
      expect(said[1]).not.toMatch(/notes\/timeline|token-of-ada|frontmatter|\{[a-z]+\}/);
      expect(result).toMatchObject({ ok: true, handoff: 'Decided: Ada gave a token.', nativeCorrection: `write-refused-${code.toLowerCase().replaceAll('_', '-').replace('e-', 'okfy-e-')}` });
      expect(s.text(s.timeline()[0]!)).toContain('Decided: Ada gave a token.');
    });
  }

  test('refused again: the Host writes its own page, open; core is written with it, and the record is owed', async () => {
    const s = scene({ refuse: refuse('E_PROPOSAL_SECRET') });
    const plan = json({ action: 'plan', summary: TOKEN, candidates: [], handoff: `Decided: ${TOKEN}.`, for_notes: 'x', need_wake: true,
      updates: [{ path: 'core/standing', mode: 'update', patch: [{ old: 'team', new: 'crew' }] }] });
    const { result } = await s.run('context-full', [plan, plan]);
    expect(result).toMatchObject({ ok: true, summary: '', confirmedWrites: { coreUpdated: 1, notesCreated: 1 } });
    expect(result).not.toHaveProperty('handoff');
    const text = s.text(s.timeline()[0]!)!;
    expect(text).toContain('The memory store refused the words of this Review\'s record');
    expect(text).toContain('messages 1 to 2.');
    expect(timelineFoldState(text)).toBe('unfolded');
    expect(s.git('log', '-p')).not.toContain(TOKEN);
    expect(s.git('rev-list', '--count', 'main')).toBe('2');
    if (!result.ok) return;
    // What the next window's Review is kept from until the Host has the record of this stretch (record-recovery.ts).
    expect(timelineRecordAtCredit(result, result.timelineEntry)).toEqual({ throughSequence: 2, text: '', summaryOnly: true, page: s.timeline()[0] });
    expect(warn.mock.calls.flat().join('\n')).toContain('refused the words of a timeline record (okfy-e-proposal-secret)');
  });

  test('a Gap Review: the gap is closed on the Host\'s page and its record is owed', async () => {
    const s = scene({ refuse: refuse('E_PROPOSAL_INJECTION') });
    const { result } = await s.run('gap', [final(TOKEN, { idle_work: false }), final(TOKEN, { idle_work: false })]);
    expect(result).toMatchObject({ ok: true, summary: '', lateCorrection: 'write-refused-okfy-e-proposal-injection' });
    expect(result).not.toHaveProperty('handoff');
    expect(timelineFoldState(s.text(s.timeline()[0]!)!)).toBe('unfolded');
  });

  test('a store that refuses the Host\'s page too: the pass fails, nothing is written', async () => {
    const s = scene({ refuse: () => 'E_PROPOSAL_SECRET' });
    const { result } = await s.run('manual', [final('a'), final('b')]);
    expect(result).toMatchObject({ ok: false, nativeFailureCode: 'write-refused', nativeFailureDetail: 'okfy-e-proposal-secret' });
    expect([s.timeline(), s.git('rev-list', '--count', 'main')]).toEqual([[], '1']);
  });

  test('a topic page with such a text gets the same correction, by its name', async () => {
    const s = scene({ refuse: refuse('E_PROPOSAL_SECRET') });
    const plan = (body: string) => json({ action: 'plan', summary: 'Keys.', candidates: ['key'], handoff: 'Decided.', updates: [{ path: 'notes/keys', mode: 'create', content: page(body) }] });
    const { result, said } = await s.run('manual', [lookup(['key']), plan(TOKEN), plan('Ada keeps the token.')]);
    expect(said[2]).toContain('the memory store refused notes/keys: it holds a value that looks like a secret');
    expect(result).toMatchObject({ ok: true, confirmedWrites: { notesCreated: 2 } });
  });
});
