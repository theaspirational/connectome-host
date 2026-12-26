// A message that waited for a Memory Review when its process ended is asked for again (v1WakeLostTurn), and no other. Fictional data only.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { boot, dispose, later, long, provision, until, passes } from './fixtures/publication-pressure-host.js';
beforeEach(() => provision(true)); afterEach(dispose);
test('a switch to a branch that was left while messages waited for their Review: they were answered, and are not answered again', async () => {
  const h = await boot({ v1TimelineFiles: true, v1Handoff: true });
  await h.say(long('HISTORY'));
  let go!: () => void; const gate = new Promise<void>(r => { go = r; });
  const stream = h.adapter.stream.bind(h.adapter);
  h.adapter.stream = async (request, ...rest) => { if (JSON.stringify(request.messages).includes('[Memory Review: private pass]')) await gate; return stream(request, ...rest); };
  h.push({ type: 'external-message', content: long('WAKE') });
  await until(() => h.strategy.getState().v1Pressure !== undefined && !!h.strategy.getState().v1Pressure, 'episode saved');
  h.push({ type: 'external-message', content: 'SECOND: and another.' });
  await until(() => !!h.row('SECOND'), 'second stored');
  const branch = h.cm.branchAt(h.cm.getAllMessages().at(-1)!.id);
  go();
  await until(() => h.adapter.ordinary.length === 2, 'WAKE answered', () => later(1000));
  await passes();
  const n = h.adapter.ordinary.length;
  await h.cm.switchBranch(branch);
  expect(h.strategy.getState().v1Pressure).toBeTruthy();
  for (let i = 0; i < 3; i++) await passes();
  expect([h.adapter.ordinary.length - n, h.errors]).toEqual([0, []]);
}, 60_000);
