import { test, expect } from 'bun:test';
import { PROVIDER_WAIT_RELEASED_BY } from '../src/provider-wait-ipc.js';
import { fixture, request, releaseOf, OPUS, UNTIL } from './fixtures/provider-wait.js';

const untouched = (f: ReturnType<typeof fixture>, before: unknown) => {
  expect(f.calls).toEqual([]);
  expect(f.listed()).toEqual(before as never);
};

test('list shows every wait as agent, model, deadline and time set, and never the provider\'s words', () => {
  const f = fixture();
  const listed = f.ipc.run(request('list'));
  expect(listed).toEqual({ outcome: 'listed', waits: f.listed() });
  expect(f.listed()).toHaveLength(4);
  expect(Object.keys((listed as { waits: object[] }).waits[0]!).sort()).toEqual(['agent', 'model', 'setAt', 'until']);
  expect(JSON.stringify(listed)).not.toContain('SECRET');
  expect(f.calls).toEqual([]);
});

test('release lifts exactly the named agent and model, and reports what the framework returned', () => {
  const f = fixture();
  const others = f.listed().filter(w => !(w.agent === 'Echo' && w.model === OPUS));
  const result = f.ipc.run(releaseOf('Echo', OPUS));
  expect(result).toEqual({
    outcome: 'released', agent: 'Echo',
    released: [{ model: OPUS, until: UNTIL, release: 'recorded' }],
    waits: others,
  });
  // One call, with the model named: never the framework's "every model" form.
  expect(f.calls).toEqual([['Echo', OPUS, PROVIDER_WAIT_RELEASED_BY]]);
  // The same agent's other model, and the same model's other agents, still wait.
  expect(f.listed()).toEqual(others);
  expect(others).toHaveLength(3);
  expect(JSON.stringify(result)).not.toContain('SECRET');
  // Nothing in the answer speaks of inference or recovery.
  expect(Object.keys(result).sort()).toEqual(['agent', 'outcome', 'released', 'waits']);
});

test('a replayed release finds no wait and changes nothing', () => {
  const f = fixture();
  expect(f.ipc.run(releaseOf('Echo', OPUS)).outcome).toBe('released');
  const after = f.listed();
  expect(f.ipc.run(releaseOf('Echo', OPUS))).toEqual({ outcome: 'absent', reason: 'no-such-wait', waits: after });
  expect(f.calls).toHaveLength(1);
  expect(f.listed()).toEqual(after);
});

test('an indefinite wait is released only by naming until: null', () => {
  const f = fixture();
  expect(f.ipc.run(releaseOf('Lima', OPUS, UNTIL)).outcome).toBe('stale');
  expect(f.calls).toEqual([]);
  const result = f.ipc.run(releaseOf('Lima', OPUS, null));
  expect(result.outcome).toBe('released');
  expect((result as { released: unknown }).released).toEqual([{ model: OPUS, until: null, release: 'recorded' }]);
});

test('unknown agent: says so, and the framework is never called', () => {
  const f = fixture(); const before = f.listed();
  expect(f.ipc.run(releaseOf('Nobody', OPUS))).toEqual({ outcome: 'absent', reason: 'unknown-agent', waits: before });
  // Names are exact: no case folding, no prefix.
  for (const agent of ['echo', 'Ech', 'Echo2']) expect(f.ipc.run(releaseOf(agent, OPUS)).outcome).toBe('absent');
  untouched(f, before);
});

test('unknown model for a known agent: says so, and the framework is never called', () => {
  const f = fixture(); const before = f.listed();
  for (const [agent, model] of [['Echo', 'claude-haiku-5-5'], ['Echo', 'claude-opus-5'], ['Echo', 'Claude-Opus-5-5'], ['Idle', OPUS], ['Foxt', 'claude-sonnet-5-5']]) {
    expect(f.ipc.run(releaseOf(agent!, model!))).toEqual({ outcome: 'absent', reason: 'no-such-wait', waits: before });
  }
  untouched(f, before);
});

test('a wait whose deadline is not the one named is stale, and is shown', () => {
  const f = fixture(); const before = f.listed();
  for (const until of ['2026-11-25T08:00:00.001Z', '2026-11-25T08:00:00Z', 'x']) {
    expect(f.ipc.run(releaseOf('Echo', OPUS, until))).toEqual({
      outcome: 'stale', wait: before.find(w => w.agent === 'Echo' && w.model === OPUS)!, waits: before,
    });
  }
  untouched(f, before);
});

for (const [name, q] of [
  ['no agent', { model: OPUS, until: UNTIL }],
  ['no model', { agent: 'Echo', until: UNTIL }],
  ['no deadline', { agent: 'Echo', model: OPUS }],
  ['every-model wildcard', { agent: 'Echo', model: '*', until: UNTIL }],
  ['every-agent wildcard', { agent: '*', model: OPUS, until: UNTIL }],
  ['empty agent', { agent: '', model: OPUS, until: UNTIL }],
  ['empty model', { agent: 'Echo', model: '', until: UNTIL }],
  ['null model', { agent: 'Echo', model: null, until: UNTIL }],
  ['padded agent', { agent: ' Echo', model: OPUS, until: UNTIL }],
  ['padded model', { agent: 'Echo', model: `${OPUS} `, until: UNTIL }],
  ['control character', { agent: 'Echo', model: `${OPUS}\n`, until: UNTIL }],
  ['agent list', { agent: ['Echo', 'Foxt'], model: OPUS, until: UNTIL }],
  ['model list', { agent: 'Echo', model: [OPUS], until: UNTIL }],
  ['numeric deadline', { agent: 'Echo', model: OPUS, until: 1795593600000 }],
  ['empty deadline', { agent: 'Echo', model: OPUS, until: '' }],
  ['oversized model', { agent: 'Echo', model: 'm'.repeat(257), until: UNTIL }],
] as const) {
  test(`malformed release is refused before anything is read or called: ${name}`, () => {
    const f = fixture(); const before = f.listed();
    let listings = 0;
    const snapshot = f.framework.providerWaitSnapshot;
    f.framework.providerWaitSnapshot = (...args: unknown[]) => { listings++; return snapshot(...args); };
    expect(f.ipc.run(request('release', q))).toEqual({ outcome: 'refused', reason: 'invalid-target' });
    expect(listings).toBe(0);
    untouched(f, before);
  });
}

test('a present but invalid corrId is refused before anything is read or released; an omitted one is valid', () => {
  for (const corrId of [123, 0, null, true, 'c'.repeat(257), ['x'], { id: 'x' }] as unknown[]) {
    const f = fixture(); const before = f.listed();
    let listings = 0;
    const snapshot = f.framework.providerWaitSnapshot;
    f.framework.providerWaitSnapshot = (...args: unknown[]) => { listings++; return snapshot(...args); };
    // An exact agent, model and deadline: only the corrId is wrong.
    expect(f.ipc.run({ ...releaseOf('Echo', OPUS), corrId } as never)).toEqual({ outcome: 'refused', reason: 'invalid-corrid' });
    expect(f.ipc.run(request('list', { corrId }))).toEqual({ outcome: 'refused', reason: 'invalid-corrid' });
    expect(listings).toBe(0);
    untouched(f, before);
  }
  const f = fixture();
  expect(f.ipc.run(request('list', { corrId: 'c'.repeat(256) })).outcome).toBe('listed');
  expect(f.ipc.run({ ...releaseOf('Echo', OPUS), corrId: '' } as never).outcome).toBe('released');
  expect(f.ipc.run(releaseOf('Foxt', OPUS)).outcome).toBe('released');
});

test('malformed action, and a list that reads as filtered, are refused', () => {
  const f = fixture(); const before = f.listed();
  for (const action of ['release-all', 'clear', '', undefined, 'LIST', ['release']]) {
    expect(f.ipc.run({ type: 'provider-wait-request', action, agent: 'Echo', model: OPUS, until: UNTIL } as never))
      .toEqual({ outcome: 'refused', reason: 'invalid-action' });
  }
  for (const extra of [{ agent: 'Echo' }, { model: OPUS }, { until: null }]) {
    expect(f.ipc.run(request('list', extra))).toEqual({ outcome: 'refused', reason: 'invalid-target' });
  }
  expect(f.ipc.run(null as never)).toEqual({ outcome: 'refused', reason: 'invalid-action' });
  untouched(f, before);
});

test('a switching or stopping host, and a pending native L1 waiver, refuse', () => {
  for (const [change, reason, list] of [
    [(f: ReturnType<typeof fixture>) => { f.app.switching = true; }, 'runtime-unavailable', 'refused'],
    [(f: ReturnType<typeof fixture>) => { f.app.stopping = true; }, 'runtime-unavailable', 'refused'],
    [(f: ReturnType<typeof fixture>) => f.block(), 'native-l1-pending', 'listed'],
  ] as const) {
    const f = fixture(); const before = f.listed(); change(f);
    expect(f.ipc.run(releaseOf('Echo', OPUS))).toEqual({ outcome: 'refused', reason });
    expect(f.ipc.run(request('list')).outcome).toBe(list);
    untouched(f, before);
  }
});

test('the hold for unreadable records is listed as the framework lists it, and refuses any release', () => {
  const f = fixture();
  f.set([{ agent: '*', model: '*', until: null, reason: 'recorded provider waits could not be read (SECRET)', setAt: '2026-11-21T08:00:00.000Z' }]);
  const before = f.listed();
  expect(f.ipc.run(request('list'))).toEqual({ outcome: 'listed', waits: before });
  expect(f.ipc.run(releaseOf('Echo', OPUS, null))).toEqual({ outcome: 'refused', reason: 'unreadable-records' });
  expect(f.ipc.run(releaseOf('*', '*', null))).toEqual({ outcome: 'refused', reason: 'invalid-target' });
  untouched(f, before);
});

test('mixed unreadable-records sentinel and explicit matching wait refuses release without calling the framework', () => {
  const f = fixture();
  f.set([
    { agent: '*', model: '*', until: null, reason: 'recorded provider waits could not be read (SECRET)', setAt: '2026-11-21T08:00:00.000Z' },
    { agent: 'Echo', model: OPUS, until: UNTIL, reason: 'SECRET-PROVIDER-WORDS 429', setAt: '2026-11-21T08:00:00.000Z' },
    { agent: 'Lima', model: OPUS, until: null, reason: 'SECRET-PROVIDER-WORDS 429', setAt: '2026-11-21T08:00:00.000Z' },
  ]);
  const before = f.listed();
  expect(f.ipc.run(request('list'))).toEqual({ outcome: 'listed', waits: before });
  expect(f.ipc.run(releaseOf('Echo', OPUS, UNTIL))).toEqual({ outcome: 'refused', reason: 'unreadable-records' });
  expect(f.ipc.run(releaseOf('Lima', OPUS, null))).toEqual({ outcome: 'refused', reason: 'unreadable-records' });
  untouched(f, before);
});

test('a wait recorded for an agent the framework no longer has can be released as listed', () => {
  const f = fixture(); f.add('Echo-fork-1', OPUS);
  expect(f.ipc.run(releaseOf('Echo-fork-1', 'other-model'))).toMatchObject({ outcome: 'absent', reason: 'no-such-wait' });
  expect(f.ipc.run(releaseOf('Echo-fork-1', OPUS)).outcome).toBe('released');
  expect(f.calls).toEqual([['Echo-fork-1', OPUS, PROVIDER_WAIT_RELEASED_BY]]);
});

test('only a single recorded or pending release for the exact model and deadline succeeds; overrides and anomalies are uncertain', () => {
  const pending = fixture(); pending.kind('pending');
  expect(pending.ipc.run(releaseOf('Echo', OPUS))).toMatchObject({
    outcome: 'released', released: [{ model: OPUS, until: UNTIL, release: 'pending' }],
  });

  // An in-process override is never counted as released, even alone with a matching deadline (or null).
  for (const [agent, until] of [['Echo', UNTIL], ['Lima', null]] as const) {
    const ov = fixture(); ov.kind('in-process override');
    const result = ov.ipc.run(releaseOf(agent, OPUS, until));
    expect(result).toMatchObject({
      outcome: 'uncertain',
      released: [{ model: OPUS, until, release: 'in-process override' }],
      waits: ov.listed(),
    });
    expect(ov.calls).toHaveLength(1);
  }

  // Reconciling an unreadable journal inside release() can return an override alongside the named wait.
  const mixed = fixture();
  mixed.releasing((agent, model) => {
    const rest = mixed.listed().filter(w => !(w.agent === agent && w.model === model));
    mixed.set([{ agent: '*', model: '*', until: null, reason: 'SECRET', setAt: '2026-11-21T08:00:00.000Z' }, ...rest]);
    return [
      { model: OPUS, until: null, release: 'in-process override' },
      { model: OPUS, until: UNTIL, release: 'pending' },
    ];
  });
  expect(mixed.ipc.run(releaseOf('Echo', OPUS))).toMatchObject({
    outcome: 'uncertain',
    released: [
      { model: OPUS, until: null, release: 'in-process override' },
      { model: OPUS, until: UNTIL, release: 'pending' },
    ],
    waits: mixed.listed(),
  });

  // Wrong deadline, duplicate entry, or unreadable sentinel appearing in post-read: all uncertain.
  for (const bad of [
    [{ model: OPUS, until: '2026-11-26T00:00:00.000Z', release: 'recorded' }],
    [{ model: OPUS, until: null, release: 'recorded' }],
    [{ model: OPUS, until: UNTIL, release: 'recorded' }, { model: OPUS, until: UNTIL, release: 'recorded' }],
  ]) {
    const g = fixture();
    g.releasing((agent, model) => {
      g.set(g.listed().filter(w => !(w.agent === agent && w.model === model)));
      return bad;
    });
    expect(g.ipc.run(releaseOf('Echo', OPUS))).toMatchObject({ outcome: 'uncertain', released: bad, waits: g.listed() });
  }

  const sentinelAfter = fixture();
  sentinelAfter.releasing((agent, model) => {
    const rest = sentinelAfter.listed().filter(w => !(w.agent === agent && w.model === model));
    sentinelAfter.set([{ agent: '*', model: '*', until: null, reason: 'SECRET', setAt: '2026-11-21T08:00:00.000Z' }, ...rest]);
    return [{ model: OPUS, until: UNTIL, release: 'pending' }];
  });
  expect(sentinelAfter.ipc.run(releaseOf('Echo', OPUS))).toMatchObject({
    outcome: 'uncertain',
    released: [{ model: OPUS, until: UNTIL, release: 'pending' }],
    waits: sentinelAfter.listed(),
  });

  for (const returned of [[], 'released', null, [{ model: OPUS, until: UNTIL, release: 'recovered' }], [{ model: OPUS, until: UNTIL, release: 'recorded', reason: 'SECRET' }, 7]]) {
    const f = fixture(); f.releasing(() => returned);
    const result = f.ipc.run(releaseOf('Echo', OPUS));
    expect(result.outcome).toBe('uncertain');
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(f.calls).toHaveLength(1);
  }
  // It answered for another model, or the wait is still listed: reported as returned, and not as released.
  const wide = fixture(); wide.releasing(() => [{ model: OPUS, until: UNTIL, release: 'recorded' }, { model: 'claude-sonnet-5-5', until: UNTIL, release: 'recorded' }]);
  expect(wide.ipc.run(releaseOf('Echo', OPUS))).toMatchObject({ outcome: 'uncertain', released: [{ model: OPUS }, { model: 'claude-sonnet-5-5' }] });
  const kept = fixture(); kept.releasing(() => [{ model: OPUS, until: UNTIL, release: 'recorded' }]);
  expect(kept.ipc.run(releaseOf('Echo', OPUS))).toMatchObject({ outcome: 'uncertain', waits: kept.listed() });
});

test('a release that throws is uncertain, and an unreadable listing refuses, without the exception\'s words', () => {
  const f = fixture(); f.releasing(() => { throw new Error('SECRET-EXCEPTION'); });
  expect(f.ipc.run(releaseOf('Echo', OPUS))).toEqual({ outcome: 'uncertain' });
  expect(f.calls).toHaveLength(1);

  for (const listing of [() => { throw new Error('SECRET-EXCEPTION'); }, () => 'SECRET', () => [{ agent: 'Echo', model: OPUS }],
    () => [{ agent: 'Echo', model: OPUS, until: UNTIL, setAt: 's' }, { agent: 'Echo', model: OPUS, until: null, setAt: 's' }]]) {
    const g = fixture(); g.framework.providerWaitSnapshot = listing;
    expect(g.ipc.run(request('list'))).toEqual({ outcome: 'refused', reason: listing.toString().includes('throw') ? 'unavailable' : 'unsupported' });
    expect(g.ipc.run(releaseOf('Echo', OPUS)).outcome).toBe('refused');
    expect(g.calls).toEqual([]);
  }
  const old = fixture(); delete old.framework.releaseProviderWait;
  expect(old.ipc.run(request('list'))).toEqual({ outcome: 'refused', reason: 'unsupported' });
});
