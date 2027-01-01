import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { startObservedHost, type Connection, type ObservedHost } from './web-ui-observed-host.js';

/** Long enough for the module's check, once a second, to have run. */
const A_CHECK_MS = 1_300;

describe('a quiesce whose turns outlast its wait', () => {
  let host: ObservedHost;
  let status: Record<string, unknown>;
  let reads: number;
  const open: Connection[] = [];
  const keep = (c: Connection): Connection => { open.push(c); return c; };
  const modes = (c: Connection) => c.framesOf('host-mode').map((f) => (f.hostMode as { mode: string }).mode);
  const welcomeMode = (c: Connection) => (c.framesOf('welcome').at(-1)!.hostMode as { mode: string } | undefined)?.mode;
  const send = (c: Connection, type: string) => c.ws.send(JSON.stringify({ type, corrId: type }));
  const mode = (c: Connection, name: string) => c.until('host-mode', (f) => (f.hostMode as { mode: string }).mode === name);
  const undrained = () => { status = { quiesced: true, drained: false, activeTurns: 1 }; };
  const drained = () => { status = { quiesced: true, drained: true, activeTurns: 0 }; };

  beforeEach(async () => {
    status = { quiesced: false, drained: true };
    reads = 0;
    host = await startObservedHost({
      grants: { dashboard: ['health'], reader: ['messages'] },
      framework: {
        getHostModeStatus: () => { reads += 1; return status; },
        quiesce: async () => { undrained(); return status; },
        resume: async () => { status = { quiesced: false, drained: true }; return status; },
      },
    });
  });

  afterEach(async () => {
    for (const c of open.splice(0)) c.ws.close();
    await host.stop();
  });

  test('a page with health alone is told once, when the last turn ends, and nothing is checked after', async () => {
    const operator = keep(await host.operator());
    const dashboard = keep(await host.observer('dashboard'));
    const reader = keep(await host.observer('reader'));
    send(operator, 'host-quiesce');
    await mode(dashboard, 'quiescing');
    await Bun.sleep(A_CHECK_MS);
    expect(modes(dashboard)).toEqual(['quiescing']);
    drained();
    await mode(dashboard, 'quiesced');
    const after = reads;
    await Bun.sleep(A_CHECK_MS);
    expect(reads).toBe(after);
    expect(modes(dashboard)).toEqual(['quiescing', 'quiesced']);
    expect(modes(reader)).toEqual([]);
  });

  test('a page whose welcome says quiescing is told too', async () => {
    undrained();
    const dashboard = keep(await host.observer('dashboard'));
    expect(welcomeMode(dashboard)).toBe('quiescing');
    drained();
    await mode(dashboard, 'quiesced');
  });

  test('a page whose own request is answered quiescing is told too', async () => {
    const dashboard = keep(await host.observer('dashboard'));
    undrained();
    send(dashboard, 'request-host-mode');
    await mode(dashboard, 'quiescing');
    drained();
    await mode(dashboard, 'quiesced');
  });

  test('a page whose welcome leaves the mode out starts no checks', async () => {
    undrained();
    const reader = keep(await host.observer('reader'));
    expect(welcomeMode(reader)).toBeUndefined();
    const after = reads;
    await Bun.sleep(A_CHECK_MS);
    expect(reads).toBe(after);
  });

  test('a resume ends the checks', async () => {
    const operator = keep(await host.operator());
    const dashboard = keep(await host.observer('dashboard'));
    send(operator, 'host-quiesce');
    await mode(dashboard, 'quiescing');
    send(operator, 'host-resume');
    await mode(dashboard, 'serving');
    const after = reads;
    await Bun.sleep(A_CHECK_MS);
    expect(reads).toBe(after);
    expect(modes(dashboard)).toEqual(['quiescing', 'serving']);
  });

  test('a detach for a session switch ends the checks, and the next welcome that says quiescing starts them again', async () => {
    undrained();
    const dashboard = keep(await host.observer('dashboard'));
    host.module.announceDetached();
    const after = reads;
    await Bun.sleep(A_CHECK_MS);
    expect(reads).toBe(after);
    host.rebind();
    await dashboard.until('welcome', () => dashboard.framesOf('welcome').length === 2);
    expect(welcomeMode(dashboard)).toBe('quiescing');
    drained();
    await mode(dashboard, 'quiesced');
  });
});
