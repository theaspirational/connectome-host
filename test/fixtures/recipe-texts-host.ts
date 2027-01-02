// What a whole Host sends, over one course of things that takes an agent through its windows and every kind of its Reviews, for
// test/bundle-memory-recipe-texts.test.ts: each request's system text and messages, without what is another one in every run.
import { isBundleMemoryExtensionEntry } from '../../extensions/bundle-memory/recipe-checks.js';
import { boot, later, long, page, passes, provision, reviews, root, until, type Host } from './publication-pressure-host.js';

/** The settings of the template's recipe, with no text in it. */
export function recipeFor(summaries: boolean) {
  const timeline = { v1Handoff: true, v1HandoffWake: 'hint', v1TimelineTool: true, v1TimelineFiles: true, v1LatestTimelineEntry: true };
  const recipe = {
    agent: { name: 'Synthetic', strategy: { type: summaries ? 'bundle-memory-autobiographical' : 'bundle-memory' } },
    extensions: { 'bundle-memory': { kind: 'strategy', path: 'index.ts', config: {
      gitPublication: true, readBeforeWrite: { enabled: true },
      nativeReview: { enabled: true, idleDelayMs: 0, v1Window: true, v1AutoStart: true, v1Timeline: true, lookupReserveTokens: 0, reviewCeilingTokens: 100_000,
        cacheTtlMs: 3_600_000, cacheTtlMarginMs: 900_000, v1CarryTurnsPercent: 10, v1GapReview: true, maxNoteBytes: 8192, ...(summaries ? {} : timeline),
        v1IdleReview: { maxPlanUpdates: 8, quietAfterMs: 7_200_000 } } } } },
    subconscious: { reader: 'forks', model: 'm' }, modules: { instructions: { path: 'files/AGENTS.md', position: 'afterUser' } },
  };
  if (!isBundleMemoryExtensionEntry('bundle-memory', recipe.extensions['bundle-memory'])) throw new Error('the fixture is no Bundle Memory');
  return recipe;
}

const same = (text: string) => text.replaceAll(root, '<root>').replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}\b/g, '<uuid>').replace(/\b[0-9a-f]{12,64}\b/g, '<hash>')
  .replace(/20\d\d-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z| ?UTC|[+-]\d\d:\d\d)?)?/g, '<time>').replace(/\b\d\d:\d\d(?::\d\d)?\b/g, '<clock>')
  .replace(/notes\/timeline\/[\w/-]+/g, 'notes/timeline/<page>')
  .replace(/\b(messages|sequences?|waited) \d+(?: to \d+)?/g, '$1 <n>').replace(/\\"sequence\\":\d+/g, '<row>'); // numbers and waits that hang on the clock

const quiet = async (h: Host) => { await passes(); await until(() => h.fw.getHostModeStatus().activeTurns === 0, 'nothing runs'); };
const plan = (record: string, more: object = {}, updates: object[] = []) => JSON.stringify({ action: 'plan', summary: 'new notes', candidates: ['a fact'], handoff: record, ...more, updates });

export async function requestsOf(config: Record<string, unknown>, summaries: boolean): Promise<string[]> {
  provision(true);
  const { nativeReview, ...rest } = config;
  const h = await boot(nativeReview as Record<string, unknown>, { summaries, config: rest });
  const record = summaries ? {} : { handoff: 'Decided: Ada asks me to move the meeting.\nOpen: the invitation.\nLast: I said yes.' };
  await h.say('ONE: a question.');
  // A reply that can't be used, a read, then a plan; the record leaves a step that the agent is woken for.
  h.adapter.plans.push('This is no decision.', JSON.stringify({ action: 'lookup', queries: [{ text: 'meetings' }], shows: ['notes/a'] }),
    JSON.stringify({ action: 'plan', summary: 'new notes', candidates: ['a fact'], ...record, ...(summaries ? {} : { need_wake: true, idle_work: true }),
      updates: [{ path: 'notes/a', mode: 'create', baseSha256: 'absent', content: page('The meeting moved.') }] }));
  await reviews(h);
  await quiet(h);
  await h.say('TWO: a question.');
  // Idle: the record of the stretch, and the tidying.
  if (!summaries) h.adapter.plans.push(plan('Decided: nothing.\nOpen: nothing.\nLast: a question.'));
  const before = h.adapter.reviews;
  await until(() => h.adapter.reviews > before, 'an Idle Review ran', () => later(30_000));
  await quiet(h);
  // Too long for one window: a Review that fails leaves a gap, and the late Review takes that up.
  await h.say(long('HISTORY'));
  h.adapter.plans.push(...Array.from({ length: 12 }, () => 'No.'));
  h.push({ type: 'external-message', content: long('WAKE') });
  await until(() => JSON.stringify(h.adapter.ordinary.at(-1)!.messages).includes('WAKE: '), 'the window moved past a failed Review', () => later(5_000));
  h.adapter.plans.length = 0;
  await until(() => h.adapter.late > 1, 'the gap was looked at', () => later(3_600_000));
  await quiet(h);
  await h.stop();
  // Each once: how often a Review is tried again hangs on the clock too.
  const all = [h.adapter.ordinary, h.adapter.reviewed, h.adapter.lateRequests].flatMap((requests, i) =>
    requests.map(({ system, messages }) => same(`${['turn', 'review', 'late'][i]} ${JSON.stringify(system)} ${JSON.stringify(messages)}`)));
  return [...new Set(all)];
}
