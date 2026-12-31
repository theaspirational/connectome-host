import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { noticeHomeDirectory } from '../src/modules/notice-home.ts';
import { NOTICE_HOME } from './idle-stop-notice-home.ts';
import { connectWhenAccepting } from './ipc-connect.ts';

const INDEX = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const EXTENSION = fileURLToPath(new URL('./fixtures/reporting-extension.ts', import.meta.url));

function start(
  reports: 'counter' | 'rejects' | 'nothing',
  { modules, registers, fleet, callsRestart, prepare }: { modules?: Record<string, unknown>; callsRestart?: boolean; registers?: 'fleet' | 'late-fleet' | 'notices'; fleet?: object; prepare?: (dir: string) => void } = {},
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'extension-work-')));
  prepare?.(dir);
  const recipe = join(dir, 'recipe.json');
  writeFileSync(recipe, JSON.stringify({
    name: 'Extension work test',
    agent: { name: 'agent', provider: 'mock', systemPrompt: 'This test does not infer.', strategy: { type: 'reporting' } },
    modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false, ...modules },
    extensions: { memory: { kind: 'strategy', path: EXTENSION, config: { dir, reports, registers, fleet, callsRestart } } },
  }));
  const host = Bun.spawn([process.execPath, INDEX, recipe, '--headless'], {
    cwd: dir, env: { ...process.env, DATA_DIR: dir, CONNECTOME_IDLE_STOP: '1' }, stdout: 'ignore', stderr: 'pipe',
  });
  const stderr = host.stderr.text();
  const has = (name: string): boolean => existsSync(join(dir, name));
  const until = async (name: string): Promise<void> => {
    const deadline = performance.now() + 10_000;
    while (!has(name)) {
      if (host.exitCode !== null) throw new Error(`the host ended before ${name}: ${await stderr}`);
      if (performance.now() > deadline) throw new Error(`timed out waiting for ${name}`);
      await Bun.sleep(10);
    }
  };
  const lineFrom = async (socketName: string, message: object, wanted: (line: Record<string, unknown>) => boolean) => {
    const socket = await connectWhenAccepting(join(dir, socketName), { timeoutMs: 10_000 });
    const lines = createInterface({ input: socket });
    const deadline = setTimeout(() => socket.destroy(), 10_000);
    try {
      socket.write(`${JSON.stringify(message)}\n`);
      for await (const line of lines) {
        const heard = JSON.parse(line) as Record<string, unknown>;
        if (wanted(heard)) return heard;
      }
      throw new Error(`${socketName} closed without an answer`);
    } finally {
      clearTimeout(deadline);
      lines.close();
      socket.destroy();
    }
  };
  const ask = async ({ throughBusy = false } = {}) => {
    const deadline = performance.now() + 10_000;
    for (;;) {
      const reply = await lineFrom('idle-stop.sock', { v: 1, id: 'req1', op: 'stop-if-idle' }, () => true);
      if (!(throughBusy ? reply.result === 'busy' : reply.reason === 'not-yet-quiet') || performance.now() > deadline) return reply;
      await Bun.sleep(50);
    }
  };
  return {
    dir, host, has, until, ask,
    write: (name: string) => writeFileSync(join(dir, name), ''),
    remove: (name: string) => rmSync(join(dir, name)),
    read: (name: string) => readFileSync(join(dir, name), 'utf8'),
    command: (command: string) => lineFrom('ipc.sock', { type: 'command', command, corrId: 'c1' }, (line) => line.type === 'command-done'),
    kidRow: async () => String((await lineFrom('ipc.sock', { type: 'command', command: '/fleet list', corrId: 'k1' },
      (line) => line.corrId === 'k1' && (line.type === 'command-done' || String(line.text).includes('kid ')))).text),
    finish: async ({ withChild = false } = {}) => {
      // The host's own stop ends its child however far that got; a SIGKILL of the host would leave it running.
      if (withChild && host.exitCode === null) {
        host.kill('SIGTERM');
        await Promise.race([host.exited, Bun.sleep(18_000)]);
      }
      if (host.exitCode === null) host.kill('SIGKILL');
      await host.exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a recipe\'s extension on the real host: busy for work of any strategy instance, closed after it, and nothing new starts between the claim and the module\'s stop()', async () => {
  const run = start('counter');
  try {
    await run.until('load-1');
    for (const review of ['review-1-1', 'review-1-2']) {
      run.write(`start-${review}`);
      await run.until(`${review}-started`);
      expect(await run.ask()).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'extension' });
      run.write(`release-${review}`);
      await run.until(`${review}-saved`);
    }
    expect(run.has('stop-1')).toBe(false);
    expect(await run.ask()).toMatchObject({ result: 'closed', pid: run.host.pid });
    expect(await run.host.exited).toBe(0);
    expect(run.read('stop-1')).toBe('true');
    expect([run.has('late-1-turned-away'), run.has('late-1-started')]).toEqual([true, false]);
  } finally {
    await run.finish();
  }
}, 40_000);

test('an armed restart on the real host waits for a recipe extension\'s work, says so once in headless.log, and nothing new starts once it stops', async () => {
  const run = start('counter');
  try {
    await run.until('load-1');
    run.write('start-review-1-1');
    await run.until('review-1-1-started');
    run.write('arm-restart');
    const waits = 'the armed restart waits for work reported by extension "memory"';
    const deadline = performance.now() + 10_000;
    while (!run.has('headless.log') || !run.read('headless.log').includes(waits)) {
      if (run.host.exitCode !== null || performance.now() > deadline) throw new Error('the restart never said what it waits for');
      await Bun.sleep(10);
    }
    await Bun.sleep(1_000);
    expect(run.host.exitCode).toBeNull();
    expect(run.has('stop-1')).toBe(false);
    expect(run.read('headless.log').split(waits)).toHaveLength(2);
    run.write('ask-held');
    await run.until('held-by');
    const [hold, ...others] = JSON.parse(run.read('held-by')) as Array<{ extension: string; since: string }>;
    expect([hold!.extension, others]).toEqual(['memory', []]);
    expect(run.read('headless.log')).toContain(`${waits} (since ${hold!.since}), with no time limit: lifecycle--restart with cancel: true ` +
      'disarms it; an ordinary stop of the host doesn\'t wait for it, and cuts it off');
    run.write('release-review-1-1');
    expect(await run.host.exited).toBe(75);
    expect(run.has('review-1-1-saved')).toBe(true);
    expect(run.read('stop-1')).toBe('true');
    expect([run.has('late-1-turned-away'), run.has('late-1-started')]).toEqual([true, false]);
  } finally {
    await run.finish();
  }
}, 40_000);

const STOPPING = 'shutdown: self-restart';
const kid = (dir: string): string => join(dir, 'kid');
function startWithChild(registers?: 'fleet' | 'late-fleet', { callsRestart = false } = {}) {
  const child = { name: 'kid', recipe: './kid.json', dataDir: './kid' };
  return start('counter', {
    callsRestart,
    ...(registers ? { registers, fleet: { autoStart: [child] } }
      : { modules: { fleet: { children: [child] }, ...(callsRestart ? { selfRestart: true } : {}) } }),
    prepare: (dir) => {
      mkdirSync(kid(dir));
      writeFileSync(join(dir, 'kid.json'), JSON.stringify({
        name: 'Extension work child',
        agent: { name: 'kid', provider: 'mock', systemPrompt: 'This test does not infer.', strategy: { type: 'reporting' } },
        modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false },
        extensions: { memory: { kind: 'strategy', path: EXTENSION, config: { dir: kid(dir), reports: 'counter' } } },
      }));
    },
  });
}
async function childReady(run: ReturnType<typeof start>): Promise<void> {
  await run.until('kid/load-1');
  const ready = performance.now() + 10_000;
  while (!/kid +ready/.test(await run.kidRow())) {
    if (performance.now() > ready) throw new Error('the child never read ready');
    await Bun.sleep(50);
  }
}

for (const { whose, registers } of [
  { whose: 'its recipe\'s fleet' },
  { whose: 'a fleet that its extension added from another copy of the module', registers: 'late-fleet' as const },
]) {
  test(`an armed restart waits for the work of a real child of ${whose}, and names the child in the log and in its status`, async () => {
    const run = startWithChild(registers);
    try {
      await childReady(run);
      run.write('kid/start-review-1-1');
      await run.until('kid/review-1-1-started');
      run.write('arm-restart');
      const waits = 'the armed restart waits for fleet child "kid" (work reported by extension "memory" (since ';
      const deadline = performance.now() + 10_000;
      while (!run.read('headless.log').includes(waits)) {
        if (run.host.exitCode !== null || performance.now() > deadline) throw new Error('the restart never said which child it waits for');
        await Bun.sleep(10);
      }
      run.write('ask-held');
      await run.until('held-by-children');
      expect(JSON.parse(run.read('held-by-children'))).toMatchObject({ children: [{ host: 'kid', inFlight: [expect.stringContaining('extension "memory"')] }] });
      await Bun.sleep(1_500);
      expect(run.host.exitCode).toBeNull();
      expect([run.has('stop-1'), run.has('kid/stop-1'), run.read('headless.log').includes(STOPPING)]).toEqual([false, false, false]);
      run.write('kid/release-review-1-1');
      expect(await run.host.exited).toBe(75);
      expect(run.has('kid/review-1-1-saved')).toBe(true);
      expect(run.read('kid/stop-1')).toBe('true');
      expect(run.read('headless.log').split(waits)).toHaveLength(2);
    } finally {
      await run.finish({ withChild: true });
    }
  }, 40_000);
}

test('through the agent\'s own tool: a restart armed, held by a real child, cancelled and armed again waits anew, and goes once the child is done', async () => {
  const run = startWithChild(undefined, { callsRestart: true });
  let calls = 0;
  const restart = async (input: object): Promise<string> => {
    const n = ++calls;
    writeFileSync(join(run.dir, 'call.tmp'), JSON.stringify(input));
    renameSync(join(run.dir, 'call.tmp'), join(run.dir, `call-${n}`));
    await run.until(`called-${n}`);
    const { success, data } = JSON.parse(run.read(`called-${n}`)) as { success: boolean; data?: unknown };
    expect(success).toBe(true);
    return String(data);
  };
  const waitLogged = async (times: number): Promise<void> => {
    const deadline = performance.now() + 10_000;
    while (run.read('headless.log').split('the armed restart waits for fleet child "kid"').length <= times) {
      if (performance.now() > deadline) throw new Error('the log never named the child');
      await Bun.sleep(20);
    }
  };
  const heldByKid = async (): Promise<string> => {
    const deadline = performance.now() + 10_000;
    for (;;) {
      const pending = await restart({ reason: 'asked again' });
      if (pending.includes('These fleet children last reported work: fleet child "kid" (work reported by extension "memory"')) return pending;
      if (performance.now() > deadline) throw new Error(`the tool never named the child: ${pending}`);
      await Bun.sleep(100);
    }
  };
  try {
    await childReady(run);
    run.write('kid/start-review-1-1');
    await run.until('kid/review-1-1-started');
    expect(await restart({ reason: 'first' })).toContain('while a fleet child reports work');
    expect(await heldByKid()).toContain('(reason: first)');
    await waitLogged(1);
    // The child is asked while the parent has work of its own too.
    run.write('start-review-1-1');
    await run.until('review-1-1-started');
    expect(await restart({ cancel: true })).toContain('Cancelled the restart');
    expect(await restart({ reason: 'second' })).toContain('Restart armed at');
    expect(await heldByKid()).toContain('(reason: second)');
    run.write('release-review-1-1');
    await run.until('review-1-1-saved');
    await waitLogged(2);
    await Bun.sleep(1_500);
    expect(run.host.exitCode).toBeNull();
    expect([run.has('stop-1'), run.has('kid/stop-1'), run.read('headless.log').includes(STOPPING)]).toEqual([false, false, false]);
    run.write('kid/release-review-1-1');
    expect(await run.host.exited).toBe(75);
    expect(run.has('kid/review-1-1-saved')).toBe(true);
    expect(run.read('headless.log')).toContain(STOPPING);
    expect(run.read('headless.log').split('the armed restart waits for fleet child "kid"')).toHaveLength(3);
  } finally {
    await run.finish({ withChild: true });
  }
}, 60_000);

for (const { how, claimed, code, stop, registers } of [
  { how: 'its parent\'s armed restart', claimed: true, code: 75, stop: (run: ReturnType<typeof start>) => run.write('arm-restart') },
  { how: 'the armed restart of a parent whose extension registered the fleet', claimed: true, code: 75, registers: 'fleet' as const,
    stop: (run: ReturnType<typeof start>) => run.write('arm-restart') },
  { how: 'the armed restart of a parent whose extension added the fleet after startup', claimed: true, code: 75, registers: 'late-fleet' as const,
    stop: (run: ReturnType<typeof start>) => run.write('arm-restart') },
  { how: 'its parent\'s ordinary stop', claimed: false, code: 0, stop: (run: ReturnType<typeof start>) => run.host.kill('SIGTERM') },
  { how: 'a kill of it alone', claimed: false, code: null, stop: (run: ReturnType<typeof start>) => run.command('/fleet kill kid') },
]) {
  test(`a real fleet child stopped by ${how}: its extensions see stopClaimed ${claimed}${claimed ? ' and start nothing new' : ''}`, async () => {
    const run = startWithChild(registers);
    try {
      await childReady(run);
      if (!claimed) run.write('kid/release-late-1');
      await stop(run);
      await run.until('kid/stop-1');
      if (code !== null) expect(await run.host.exited).toBe(code);
      else expect(run.host.exitCode).toBeNull();
      expect(run.read('kid/stop-1')).toBe(String(claimed));
      expect([run.has('kid/late-1-turned-away'), run.has('kid/late-1-started')]).toEqual([claimed, !claimed]);
    } finally {
      await run.finish({ withChild: true });
    }
  }, 40_000);
}

test('work a session switch left running keeps the host busy, though the new load of its extension reports none', async () => {
  const run = start('counter');
  try {
    await run.until('load-1');
    run.write('start-review-1-1');
    await run.until('review-1-1-started');
    expect((await run.command('/session new second')).error).toBeUndefined();
    await run.until('load-2');
    expect(run.read('stop-1')).toBe('false');
    run.write('release-late-1');
    await run.until('late-1-saved');
    expect(await run.ask()).toEqual({ v: 1, id: 'req1', result: 'busy', reason: 'extension' });
    run.write('release-review-1-1');
    await run.until('review-1-1-saved');
    expect(await run.ask()).toMatchObject({ result: 'closed', pid: run.host.pid });
    expect(await run.host.exited).toBe(0);
    expect(run.read('stop-2')).toBe('true');
  } finally {
    await run.finish();
  }
}, 40_000);

const homeOf = (dir: string): string => noticeHomeDirectory(dir, NOTICE_HOME.logicalAgent);
const homeWorks = async (dir: string): Promise<boolean> => {
  const journal = join(homeOf(dir), 'journal.json');
  for (let waits = 0; waits < 500 && !existsSync(journal); waits++) await Bun.sleep(10);
  return existsSync(journal);
};
const HOME_FAILED = { v: 1, id: 'req1', result: 'refused', reason: 'notices-home-failed' };

test('a notices home that failed once is refused on the real host during a session switch and after it, though the switch starts a home that works', async () => {
  const run = start('counter', {
    modules: { notices: { home: NOTICE_HOME } },
    prepare: (dir) => { mkdirSync(homeOf(dir), { recursive: true }); chmodSync(homeOf(dir), 0o755); },
  });
  try {
    await run.until('load-1');
    expect(await run.ask({ throughBusy: true })).toEqual(HOME_FAILED);
    chmodSync(homeOf(run.dir), 0o700);
    run.write('hold-reload');
    const switched = run.command('/session new second');
    await run.until('reloading');
    expect(await run.ask()).toEqual(HOME_FAILED);
    run.remove('hold-reload');
    expect((await switched).error).toBeUndefined();
    expect(await homeWorks(run.dir)).toBe(true);
    expect(await run.ask({ throughBusy: true })).toEqual(HOME_FAILED);
    expect(run.host.exitCode).toBeNull();
  } finally {
    await run.finish();
  }
}, 40_000);

test('a notices home that failed in a session switch that failed too is refused on the real host, though the host never ran its framework and the next switch succeeds', async () => {
  const run = start('counter', {
    registers: 'notices',
    prepare: (dir) => mkdirSync(homeOf(dir), { recursive: true, mode: 0o700 }),
  });
  try {
    await run.until('load-1');
    expect(await homeWorks(run.dir)).toBe(true);
    for (const load of [1, 2]) run.write(`release-late-${load}`);
    chmodSync(homeOf(run.dir), 0o755);
    run.write('fail-setup');
    expect((await run.command('/session new second')).error).toContain('the fixture fails this setup');
    await run.until('stop-2');
    chmodSync(homeOf(run.dir), 0o700);
    rmSync(join(homeOf(run.dir), 'journal.json'));
    run.remove('fail-setup');
    expect((await run.command('/session new third')).error).toBeUndefined();
    await run.until('load-3');
    expect(await homeWorks(run.dir)).toBe(true);
    expect(await run.ask({ throughBusy: true })).toEqual(HOME_FAILED);
    expect(run.host.exitCode).toBeNull();
  } finally {
    await run.finish();
  }
}, 40_000);

for (const [whose, setup] of [
  ['a recipe\'s fleet', { modules: { fleet: true } }],
  ['a fleet that an extension registers', { registers: 'fleet' }],
] as const) test(`${whose} is refused on the real host before a session switch, after it, and while it has stopped the old fleet module and made no new one`, async () => {
  const run = start('counter', setup);
  const refused = { v: 1, id: 'req1', result: 'refused', reason: 'fleet' };
  try {
    await run.until('load-1');
    expect(await run.ask()).toEqual(refused);
    run.write('hold-reload');
    const switched = run.command('/session new second');
    await run.until('reloading');
    expect(await run.ask()).toEqual(refused);
    run.remove('hold-reload');
    expect((await switched).error).toBeUndefined();
    expect(await run.ask()).toEqual(refused);
  } finally {
    await run.finish();
  }
}, 40_000);

test('a recipe\'s extension that registers no report is refused on the real host, and headless.log names it', async () => {
  const run = start('nothing');
  try {
    await run.until('load-1');
    expect(await run.ask()).toEqual({ v: 1, id: 'req1', result: 'refused', reason: 'extensions' });
    const named = 'stop-if-idle: the host can\'t tell whether extension "memory" is busy: no api.reportWork';
    for (let waits = 0; waits < 200 && !run.read('headless.log').includes(named); waits++) await Bun.sleep(10);
    expect(run.read('headless.log')).toContain(named);
    expect(run.has('stop-1')).toBe(false);
    expect(run.host.exitCode).toBeNull();
  } finally {
    await run.finish();
  }
}, 40_000);

test('an async report that rejects is refused, unreadable, and doesn\'t end the real host', async () => {
  const run = start('rejects');
  try {
    await run.until('load-1');
    for (let asked = 0; asked < 2; asked++) {
      expect(await run.ask()).toEqual({ v: 1, id: 'req1', result: 'refused', reason: 'unreadable' });
      await Bun.sleep(500);
      expect(run.host.exitCode).toBeNull();
    }
    expect(run.has('stop-1')).toBe(false);
  } finally {
    await run.finish();
  }
}, 40_000);
