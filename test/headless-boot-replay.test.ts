/**
 * The boot reaches the first client (agent-framework#546, connectome-host#334):
 * framework traces from before any client connected are kept and sent to the
 * first client after its `ready`, each marked `replay: true`, oldest first,
 * then a `replay-truncated` line when the boot outran the hold; the latest
 * reply from before that client comes with them as `inference:speech`, in no
 * trace's place (connectome-host#558), and a fleet parent relays it; live traces
 * after that are unmarked; a later client gets `ready` and no replay (it
 * sends `describe`). The agent tree folds the boot too, so a derived agent
 * the boot announced hangs under its source in the snapshot, as a framework
 * node.
 */
import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { type Socket } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetModule } from '../src/modules/fleet-module.js';
import { connectWhenAccepting } from './ipc-connect.js';

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${label}`);
    await Bun.sleep(10);
  }
}

type Client = { socket: Socket; events: Array<Record<string, unknown>>; send: (command: object) => void };

async function withChild(
  body: (open: () => Promise<Client>, dir: string) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'headless-boot-replay-'));
  const sockets: Socket[] = [];
  const child = spawn(process.execPath, [new URL('./mock-headless-boot-child.ts', import.meta.url).pathname], {
    env: { ...process.env, ...env, DATA_DIR: dir }, stdio: 'ignore',
  });
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const open = async (): Promise<Client> => {
    const socket = await connectWhenAccepting(join(dir, 'ipc.sock'), { allowHalfOpen: false });
    sockets.push(socket);
    const events: Array<Record<string, unknown>> = [];
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) events.push(JSON.parse(line));
      }
    });
    socket.on('error', () => { /* closed by the child when superseded */ });
    await until(() => events.some(event => event.type === 'lifecycle' && event.phase === 'ready'), 'ready');
    return { socket, events, send: (command: object) => { socket.write(JSON.stringify(command) + '\n'); } };
  };
  try {
    await until(() => existsSync(join(dir, 'ipc.sock')), 'socket');
    await body(open, dir);
  } finally {
    for (const socket of sockets) socket.destroy();
    if (!exited()) child.kill('SIGTERM');
    try { await until(exited, 'child shutdown'); }
    catch { child.kill('SIGKILL'); await until(exited, 'child forced shutdown'); }
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the first client hears the boot after ready, marked and in order; the next client does not', async () => {
  await withChild(async (open, dir) => {
    const first = await open();
    await until(() => first.events.filter(event => event.replay === true).length >= 3, 'boot replay');
    await until(() => first.events.some(event => event.type === 'lifecycle' && event.phase === 'replay-truncated'), 'truncation line');
    const types = first.events.map(event => `${event.type}${event.replay === true ? '*' : ''}`);
    expect(types.slice(0, 5)).toEqual(['lifecycle', 'dendrite:agent-created*', 'dendrite:agent-created*', 'dendrite:agent-ended*', 'lifecycle']);
    expect(first.events[4]).toMatchObject({ type: 'lifecycle', phase: 'replay-truncated', dropped: 2, kept: 3 });
    const replayed = first.events.filter(event => event.replay === true);
    // The events' own timestamps travel; `ts` is the send time, as for every event.
    expect(replayed.map(event => event.timestamp)).toEqual([1_700_000_000_001, 1_700_000_000_002, 1_700_000_000_003]);
    expect(replayed.every(event => typeof event.ts === 'number')).toBe(true);
    expect(replayed[1]!.agentName).toBe('fixture.reader-7');

    // The tree folded the boot: the fork the boot announced hangs under its source.
    first.send({ type: 'describe', corrId: 'd1' });
    await until(() => first.events.some(event => event.type === 'snapshot'), 'snapshot');
    const snapshot = first.events.find(event => event.type === 'snapshot') as { tree: { nodes: Array<Record<string, unknown>> } };
    const fork = snapshot.tree.nodes.find(node => node.name === 'fixture.reader-7');
    expect(fork?.parent).toBe('fixture');
    expect(fork?.kind).toBe('framework');
    expect(fork?.subagentType).toBeUndefined();
    expect(fork?.status).toBe('cancelled');

    // A live trace after the handover reaches the client unmarked.
    writeFileSync(join(dir, 'live'), '');
    await until(() => first.events.some(event => event.type === 'inference:started'), 'live trace');
    const liveTrace = first.events.find(event => event.type === 'inference:started')!;
    expect(liveTrace.replay).toBeUndefined();
    expect(liveTrace.timestamp).toBe(1_700_000_000_010);

    const second = await open();
    second.send({ type: 'describe', corrId: 'fence' });
    await until(() => second.events.some(event => event.type === 'snapshot' && event.corrId === 'fence'), 'the second client\'s snapshot');
    expect(second.events.some(event => event.replay === true)).toBe(false);
    expect(second.events[0]).toMatchObject({ type: 'lifecycle', phase: 'ready' });
  });
});

test('after a session switch, what the new framework replays from its create() reaches the connected client unmarked, and the tree folds it', async () => {
  await withChild(async (open, dir) => {
    const client = await open();
    await until(() => client.events.some(event => event.type === 'lifecycle' && event.phase === 'replay-truncated'), 'boot replay');
    writeFileSync(join(dir, 'switch'), '');
    await until(() => client.events.some(event => event.type === 'dendrite:agent-ended' && event.agentName === 'fixture.reader-9'), 'the switched-to session\'s replay');
    const restored = client.events.find(event => event.agentName === 'fixture.reader-9')!;
    expect(restored.replay).toBeUndefined();
    expect(restored.timestamp).toBe(1_700_000_000_020);
    writeFileSync(join(dir, 'live'), '');
    client.send({ type: 'describe', corrId: 'd2' });
    await until(() => client.events.some(event => event.type === 'snapshot'), 'snapshot');
    const snapshot = client.events.find(event => event.type === 'snapshot') as { tree: { nodes: Array<Record<string, unknown>> } };
    expect(snapshot.tree.nodes.find(node => node.name === 'fixture.reader-9')).toMatchObject({ status: 'cancelled' });
    expect(client.events.filter(event => event.agentName === 'fixture.reader-9')).toHaveLength(1);
    await until(() => existsSync(join(dir, 'live-emitted')), 'the replaced framework\'s trace');
    client.send({ type: 'describe', corrId: 'd3' });
    await until(() => client.events.some(event => event.type === 'snapshot' && event.corrId === 'd3'), 'a later snapshot');
    expect(client.events.some(event => event.type === 'inference:started')).toBe(false);
  });
});

test('a session switch before any client connects leaves the first client the new session\'s boot, with its own count of what its replay didn\'t keep, and no reply of the old one', async () => {
  await withChild(async (open, dir) => {
    writeFileSync(join(dir, 'switch'), '');
    await until(() => existsSync(join(dir, 'switched')), 'the switch');
    const client = await open();
    await until(() => client.events.some(event => event.type === 'lifecycle' && event.phase === 'replay-truncated'), 'truncation line');
    expect(client.events.filter(event => event.replay === true).map(event => event.agentName)).toEqual(['fixture.reader-9']);
    expect(client.events.find(event => event.phase === 'replay-truncated')).toMatchObject({ dropped: 250, kept: 1 });
  }, { FIXTURE_BOOT_TURN: 'ending-at-1000' });
});

test('a turn the framework ran and finished at boot, before the socket listened, ends in an idle the first client meets: ready says idle, or lifecycle:idle follows it', async () => {
  await withChild(async (open, dir) => {
    const client = await open();
    const ready = client.events.find(event => event.type === 'lifecycle' && event.phase === 'ready')!;
    expect(ready.turnWork).toBe(false);
    await until(() => ready.idle === true || client.events.some(event => event.type === 'lifecycle' && event.phase === 'idle'), 'an idle after the boot turn');
    const idle = ready.idle === true ? ready : client.events.find(event => event.type === 'lifecycle' && event.phase === 'idle')!;
    expect(Number(idle.ts) - Number(readFileSync(join(dir, 'handed-over'), 'utf8'))).toBeGreaterThanOrEqual(500);
  }, { FIXTURE_BOOT_TURN: 'over' });
});

const lifecycle = (events: Array<Record<string, unknown>>, phase: string): number =>
  events.findIndex(event => event.type === 'lifecycle' && event.phase === phase);

test('a turn the framework ran at boot after the boot hold was full still ends in an idle the first client meets, 500 ms after the handover, with turn-work-done before a live idle', async () => {
  await withChild(async (open, dir) => {
    const client = await open();
    const ready = client.events.find(event => event.type === 'lifecycle' && event.phase === 'ready')!;
    await until(() => ready.idle === true || lifecycle(client.events, 'idle') >= 0, 'an idle after the boot turn');
    const idle = ready.idle === true ? ready : client.events[lifecycle(client.events, 'idle')]!;
    expect(Number(idle.ts) - Number(readFileSync(join(dir, 'handed-over'), 'utf8'))).toBeGreaterThanOrEqual(500);
    if (ready.idle !== true) {
      const done = lifecycle(client.events, 'turn-work-done');
      expect(done).toBeGreaterThanOrEqual(0);
      expect(done).toBeLessThan(lifecycle(client.events, 'idle'));
    }
  }, { FIXTURE_BOOT_TURN: 'overflowed' });
});

test('a primary\'s turn whose start the full boot hold dropped says only its own words: the speech gathered before it doesn\'t carry over', async () => {
  await withChild(async (open, dir) => {
    const client = await open();
    await until(() => client.events.some(event => event.type === 'lifecycle' && event.phase === 'ready'), 'ready');
    writeFileSync(join(dir, 'live'), '');
    await until(() => client.events.some(event => event.type === 'inference:speech'), 'the turn\'s speech');
    expect(client.events.filter(event => event.type === 'inference:speech').map(event => event.content)).toEqual(['NEW']);
  }, { FIXTURE_BOOT_TURN: 'overflowed-speech' });
});

test('a subagent\'s turn the framework ran at boot after the boot hold was full ends in an idle with no turn-work-done before it', async () => {
  await withChild(async (open) => {
    const client = await open();
    const ready = client.events.find(event => event.type === 'lifecycle' && event.phase === 'ready')!;
    await until(() => ready.idle === true || lifecycle(client.events, 'idle') >= 0, 'an idle after the boot turn');
    expect(lifecycle(client.events, 'turn-work-done')).toBe(-1);
  }, { FIXTURE_BOOT_TURN: 'overflowed-subagent' });
});

test('a turn the framework began at boot and still runs when the first client connects: ready says turn work and not idle, and lifecycle:idle comes once the turn has been over for 500 ms', async () => {
  await withChild(async (open, dir) => {
    const client = await open();
    const ready = client.events.find(event => event.type === 'lifecycle' && event.phase === 'ready')!;
    expect({ turnWork: ready.turnWork, idle: ready.idle }).toEqual({ turnWork: true, idle: false });
    writeFileSync(join(dir, 'turn-end'), '');
    await until(() => client.events.some(event => event.type === 'lifecycle' && event.phase === 'idle'), 'an idle after the boot turn');
    const idle = client.events.find(event => event.type === 'lifecycle' && event.phase === 'idle')!;
    expect(Number(idle.ts) - Number(readFileSync(join(dir, 'turn-ended'), 'utf8'))).toBeGreaterThanOrEqual(500);
  }, { FIXTURE_BOOT_TURN: 'running' });
});

const speeches = (events: Array<Record<string, unknown>>) => events.filter(event => event.type === 'inference:speech');

test('the first client gets the latest reply from before it as one replayed inference:speech, right after its inference:completed; the next client does not', async () => {
  await withChild(async (open) => {
    const first = await open();
    first.send({ type: 'describe', corrId: 'fence' });
    await until(() => first.events.some(event => event.type === 'snapshot'), 'the first client\'s snapshot');
    const said = ['inference:started', 'inference:tokens', 'inference:tokens', 'inference:completed'];
    expect(first.events.filter(event => event.replay === true).slice(3).map(event => event.type))
      .toEqual([...said, ...said, 'inference:speech', 'usage:updated']);
    expect(speeches(first.events)).toEqual([
      { type: 'inference:speech', agentName: 'fixture', content: 'Boot reply.', replay: true, ts: expect.any(Number) },
    ]);

    const second = await open();
    second.send({ type: 'describe', corrId: 'fence' });
    await until(() => second.events.some(event => event.type === 'snapshot'), 'the second client\'s snapshot');
    expect(speeches(second.events)).toEqual([]);
  }, { FIXTURE_BOOT_TURN: 'spoke' });
});

test('where the boot hold lost traces, the first client gets no reply from before the loss, since a later one may be among what was lost', async () => {
  await withChild(async (open) => {
    const client = await open();
    client.send({ type: 'describe', corrId: 'fence' });
    await until(() => client.events.some(event => event.type === 'snapshot'), 'the snapshot after the replay');
    expect(client.events.filter(event => event.type === 'inference:completed')).toHaveLength(1);
    expect(speeches(client.events)).toEqual([]);
  }, { FIXTURE_BOOT_TURN: 'spoke-lost' });
});

type Subscribing = { sendToChild(child: { name: string }, command: { type: string }): void };

/** A fleet of real child processes; `texts` is what the child `dst` was sent, up to a text sent after everything before it. */
async function withFleet(
  body: (fleet: FleetModule, launch: (name: string, turn: string, subscription?: string[]) => Promise<void>, texts: () => Promise<string[]>, dir: string) => Promise<void>,
): Promise<void> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'headless-boot-relay-')));
  const fleet = new FleetModule({
    childIndexPath: join(import.meta.dir, 'mock-headless-boot-child.ts'), gracefulShutdownMs: 100, sigtermEscalationMs: 100,
  });
  const launch = async (name: string, FIXTURE_BOOT_TURN: string, subscription = ['*']) => {
    const recipe = join(dir, `${name}.json`);
    writeFileSync(recipe, '{}');
    const launched = await (fleet as unknown as {
      handleLaunch(input: object, opts: { viaAutoStart: boolean }): Promise<{ success: boolean; error?: string }>;
    }).handleLaunch({ name, recipe, dataDir: join(dir, name), env: { FIXTURE_BOOT_TURN }, subscription }, { viaAutoStart: true });
    expect(launched.error).toBeUndefined();
  };
  const texts = async (): Promise<string[]> => {
    const received = () => existsSync(join(dir, 'dst', 'received'))
      ? readFileSync(join(dir, 'dst', 'received'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as string) : [];
    await fleet.handleToolCall({ id: 'send', name: 'send', input: { name: 'dst', content: 'fence' } });
    await until(() => received().includes('fence'), 'the text sent after the relays');
    expect(received().at(-1)).toBe('fence');
    return received().slice(0, -1);
  };
  try {
    await launch('dst', 'none');
    await body(fleet, launch, texts, dir);
  } finally {
    await fleet.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

const relay = (fleet: FleetModule, prefix?: string) =>
  fleet.handleToolCall({ id: 'relay', name: 'relay', input: { from: 'src', to: 'dst', ...(prefix ? { prefix } : {}) } });

// The second of two boot turns ends as the last event kept, as the first one cut, or whole past a first turn that ends as the last one kept.
for (const { endingAt, kept } of [{ endingAt: 1000, kept: 'both' }, { endingAt: 1001, kept: 'first' }, { endingAt: 1004, kept: 'first' }]) {
  for (const alike of [false, true]) {
    test(`of two boot replies${alike ? ' that say the same' : ''}, the latest ending as event ${endingAt}, ${kept === 'both'
      ? 'the latest comes as inference:speech and is relayed' : 'no inference:speech comes and nothing is relayed'}; fleet--peek shows each reply kept once`, async () => {
      await withFleet(async (fleet, launch, texts) => {
        const events: Array<Record<string, unknown>> = [];
        fleet.onChildEvent('src', (_name, event) => { events.push(event as Record<string, unknown>); });
        await launch('src', `ending-at-${endingAt}${alike ? '-alike' : ''}`);
        await until(() => lifecycle(events, 'replay-truncated') >= 0, 'the end of the replay');
        const latest = alike ? 'First reply.' : 'Boot reply.';
        const replayed = events.filter(event => event.replay === true);
        const traces = replayed.filter(event => event.type !== 'inference:speech');
        expect(traces).toHaveLength(1000);
        expect(events[lifecycle(events, 'replay-truncated')]).toMatchObject({ dropped: endingAt - 999, kept: 1000 });
        expect(replayed.slice(1000).map(event => [event.type, event.content])).toEqual(kept === 'both' ? [['inference:speech', latest]] : []);

        const peeked = await fleet.handleToolCall({ id: 'peek', name: 'peek', input: { name: 'src', lines: 500 } });
        const shown = (peeked.data as { events: Array<Record<string, unknown>> }).events;
        expect(shown.filter(event => event.type === 'inference:round_text' || event.type === 'inference:speech').map(event => [event.type, event.content]))
          .toEqual([['inference:round_text', 'First reply.'], ...(kept === 'both' ? [['inference:speech', latest]] : [])]);

        const relayed = await relay(fleet);
        if (kept === 'both') expect(relayed).toMatchObject({ success: true });
        else expect(relayed).toMatchObject({ success: false, error: expect.stringContaining("hasn't finished a reply") });
        expect(await texts()).toEqual(kept === 'both' ? [latest] : []);
      });
    }, 30_000);
  }
}

for (const { what, subscription, received } of [
  { what: 'passes on the reply a child finished before its parent connected, and at no point of the replay an earlier one', subscription: ['*'], received: ['Boot reply.'] },
  { what: 'passes on no boot reply of a child whose subscription leaves inference:speech out, since later ones never come', subscription: ['lifecycle'], received: [] },
]) {
  test(`fleet--relay ${what}`, async () => {
    await withFleet(async (fleet, launch, texts) => {
      const during: Array<ReturnType<typeof relay>> = [];
      let replayOver = false;
      fleet.onChildEvent('src', (_name, event) => {
        if ((event as { replay?: unknown }).replay === true) during.push(relay(fleet, 'During:'));
        if (event.type === 'usage:updated') replayOver = true;
      });
      await launch('src', 'spoke', subscription);
      await until(() => replayOver, 'src\'s replay');
      const passedOn = (await Promise.all(during)).filter(result => result.success).length;
      const after = await relay(fleet);
      expect(during).toHaveLength(13);
      if (received.length > 0) expect(after).toMatchObject({ success: true });
      else expect(after).toMatchObject({ success: false, error: expect.stringContaining('leaves out inference:speech') });
      expect(passedOn).toBe(received.length > 0 ? 2 : 0);
      expect(await texts()).toEqual([...Array.from({ length: passedOn }, () => 'During:\n\nBoot reply.'), ...received]);
    });
  }, 30_000);
}

test('fleet--relay passes on no live reply that a child sent before it read a subscription that leaves inference:speech out', async () => {
  await withFleet(async (fleet, launch, texts, dir) => {
    const live: Array<Record<string, unknown>> = [];
    fleet.onChildEvent('src', (_name, event) => { if ((event as { replay?: unknown }).replay !== true) live.push(event as Record<string, unknown>); });
    const inner = fleet as unknown as Subscribing;
    const sendToChild = inner.sendToChild.bind(fleet);
    let subscribe: (() => void) | undefined;
    inner.sendToChild = (child, command) => {
      if (child.name === 'src' && command.type === 'subscribe') subscribe = () => sendToChild(child, command);
      else sendToChild(child, command);
    };
    await launch('src', 'spoke-lost', ['lifecycle']);
    await until(() => subscribe !== undefined, 'the held subscribe');
    writeFileSync(join(dir, 'src', 'speak'), '');
    await until(() => speeches(live).length > 0, 'the reply sent before the subscribe');
    expect(await relay(fleet)).toMatchObject({ success: false, error: expect.stringContaining('leaves out inference:speech') });

    subscribe!();
    fleet.requestDescribe('src', 'subscribed');
    await until(() => live.some(event => event.corrId === 'subscribed'), 'the snapshot after the subscribe');
    writeFileSync(join(dir, 'src', 'speak'), '');
    await until(() => live.filter(event => event.type === 'inference:completed').length === 2, 'a later turn');
    fleet.requestDescribe('src', 'fence');
    await until(() => live.some(event => event.corrId === 'fence'), 'the snapshot after the later turn');
    expect(speeches(live)).toHaveLength(1);
    expect(await relay(fleet)).toMatchObject({ success: false });
    expect(await texts()).toEqual([]);
  });
}, 30_000);

const BOOT_TURN_EXTENSION = `
export function register(api) {
  api.registerModule(() => ({
    name: 'boot-turn',
    getTools() { return []; },
    setFramework(framework) {
      framework.pushEvent({ type: 'external-message', source: 'cli', content: 'boot', metadata: {}, triggerInference: true });
    },
    async start() {},
    async stop() {},
    async handleToolCall() { return { success: false, error: 'no tools' }; },
    async onProcess() { return {}; },
  }));
}
`;

test('on the real host, a turn the framework runs as it starts ends in an idle the first client meets', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'headless-boot-turn-')));
  writeFileSync(join(dir, 'boot-turn.ts'), BOOT_TURN_EXTENSION);
  writeFileSync(join(dir, 'recipe.json'), JSON.stringify({
    name: 'Boot turn',
    agent: { name: 'agent', provider: 'mock', systemPrompt: 'boot turn test', mock: { echoMode: true } },
    modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
    extensions: { bootTurn: { kind: 'module', path: join(dir, 'boot-turn.ts') } },
  }));
  const host = spawn(process.execPath, [join(import.meta.dir, '..', 'src', 'index.ts'), join(dir, 'recipe.json'), '--headless'], {
    cwd: dir, env: { ...process.env, DATA_DIR: dir }, stdio: 'ignore',
  });
  const closed = new Promise((resolve) => host.once('close', resolve));
  const waitUntil = async (check: () => boolean, label: string): Promise<void> => {
    const deadline = Date.now() + 30_000;
    while (!check()) {
      if (Date.now() >= deadline) throw new Error(`Timed out: ${label}`);
      await Bun.sleep(25);
    }
  };
  try {
    await waitUntil(() => existsSync(join(dir, 'ipc.sock')), 'the socket');
    const socket = await connectWhenAccepting(join(dir, 'ipc.sock'), { allowHalfOpen: false });
    const events: Array<Record<string, unknown>> = [];
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        events.push(JSON.parse(buffer.slice(0, at)));
        buffer = buffer.slice(at + 1);
      }
    });
    socket.on('error', () => {});
    await waitUntil(() => events.some(event => event.type === 'lifecycle' && event.phase === 'ready'), 'ready');
    const ready = events.find(event => event.type === 'lifecycle' && event.phase === 'ready')!;
    await waitUntil(() => ready.idle === true || events.some(event => event.type === 'lifecycle' && event.phase === 'idle'), 'an idle after the boot turn');
    await waitUntil(() => events.some(event => event.type === 'inference:started' && event.replay === true), 'the boot turn\'s start, replayed');
    socket.destroy();
  } finally {
    host.kill('SIGTERM');
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
