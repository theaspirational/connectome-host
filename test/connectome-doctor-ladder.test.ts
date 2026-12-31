import { describe, test, expect, afterAll, afterEach } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';

const LADDER = resolve(import.meta.dir, '..', 'scripts', 'connectome-doctor');
// The ladder reads /proc and runs under python3 with GNU tools, so it's checked on Linux, where CI runs the suite.
const ladderUnrunnable = process.platform !== 'linux' || (!Bun.which('python3') && !process.env.CI);
if (ladderUnrunnable) console.warn('connectome-doctor-ladder: these tests need Linux and python3, so they are skipped');
const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  await Promise.all(children.splice(0).map((c) => c.exitCode !== null || c.signalCode !== null ? null
    : new Promise((done) => { c.once('exit', done); c.kill('SIGKILL'); })));
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function bin(dir: string, name: string, script: string): void {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

const lines = (path: string): number => existsSync(path) ? readFileSync(path, 'utf-8').split('\n').filter(Boolean).length : 0;

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface Host {
  process: ChildProcess;
  signals: string;
  ticks: string;
}

async function standInHost(dir: string, listens: boolean, dumpsTo?: string, dumpAfterRead?: boolean): Promise<Host> {
  const signals = join(dir, 'signals');
  const ticks = join(dir, 'ticks');
  const dump = join(dir, 'dump-line');
  writeFileSync(dump, '[diagnostics] {"activeStreams":[],"gate":{"inferring":false}}\n');
  const writesDump = dumpsTo ? `cat ${dump} >> ${dumpsTo}; `
    : `printf "%s.000000 host bun[1]: %s\\n" "$(date +%s)" "$(cat ${dump})" >> ${join(dir, 'journal.txt')}; `;
  const waits = dumpAfterRead
    ? `while [ ! -s ${join(dir, 'dump-reads')} ]; do sleep 0.05; done; ` : '';
  const trap = listens ? `trap '${waits}${writesDump}echo usr2 >> ${signals}' USR2; ` : '';
  const process = spawn('sh', ['-c', `${trap}while :; do echo t >> ${ticks}; sleep 0.05; done`], { stdio: 'ignore' });
  children.push(process);
  await waitFor(() => lines(ticks) > 0, 'the stand-in host to start');
  return { process, signals, ticks };
}

interface Install {
  work: string;
  unit: string;
  bins: string;
  host: Host;
  started: number;
  now: number;
  mainPidNow?: string;
}

interface Unit {
  loadState?: string;
  restarts?: string;
  neverStarted?: boolean;
  active?: string;
  text?: string;
  mainPid?: string | null;
  showFails?: boolean;
  mainPidNow?: string;
  runsIn?: string;
  user?: string;
  noState?: boolean;
  sub?: string;
  result?: string;
  /** ExecMainCode and ExecMainStatus, as systemd gives them. */
  ended?: [string, string];
  /** InvocationID, '' as an older systemd or a unit that never ran has it. */
  runId?: string;
}

const RUN_ID = '0123456789abcdef0123456789abcdef';
const NO_UNIT: Unit = { loadState: 'not-found', active: 'inactive', mainPid: '0', mainPidNow: '0', neverStarted: true, runsIn: '' };

/** Has the user manager answer with unit, and the system manager with system: each only the properties asked for, and only
 *  for the install's unit. Neither has a unit of another name. */
function systemctl(at: Install, unit: Unit = {}, system: Unit = NO_UNIT): void {
  const answers = (of: Unit, manager: string): string => {
    const startStamp = of.neverStarted ? '' : new Date(at.started * 1000).toUTCString().replace('GMT', 'UTC');
    const file = join(at.work, manager === 'user' ? 'unit.txt' : 'system-unit.txt');
    writeFileSync(file, of.text ?? '');
    const shown = { LoadState: of.loadState ?? 'loaded', ActiveState: of.active ?? 'active', SubState: of.sub ?? 'running',
      Result: of.result ?? 'success', ExecMainCode: of.ended?.[0] ?? '0', ExecMainStatus: of.ended?.[1] ?? '0',
      InvocationID: of.runId ?? RUN_ID,
      NRestarts: of.restarts ?? '0', ExecMainStartTimestamp: startStamp, WorkingDirectory: of.runsIn ?? at.work, User: of.user ?? '',
      ...(of.mainPid === null ? {} : { MainPID: of.mainPid ?? at.host.process.pid }) };
    return [
      'case "$*" in',
      `  *"-p FragmentPath --value"*) echo ${file} ;;`,
      `  *"-p MainPID --value"*) echo ${of.mainPidNow ?? at.mainPidNow ?? at.host.process.pid} ;;`,
      ...(of.showFails ? ['  *) echo "Failed to connect to bus" >&2; exit 1 ;;'] : []),
      ...(of.noState ? ['  *) ;;'] : []),
      '  *)',
      ...Object.entries(shown).map(([name, value]) => `    case " $* " in *" -p ${name} "*) echo '${name}=${value}' ;; esac`),
      'esac',
    ].join('\n');
  };
  bin(at.bins, 'systemctl', [
    'manager=system',
    'if [ "$1" = --user ]; then manager=user; shift; fi',
    `if [ "$1 $2" != 'show ${at.unit}' ]; then`,
    '  case "$*" in *"-p MainPID --value"*) echo 0 ;; *--value*) ;; *) printf "LoadState=not-found\\nActiveState=inactive\\n" ;; esac',
    `elif [ $manager = user ]; then\n${answers(unit, 'user')}\nelse\n${answers(system, 'system')}\nfi`,
  ].join('\n'));
}

/** Has the ladder's os.fstatvfs give each directory here its usage in tenths of a percent, or fail; others are 10% used. */
function usage(at: Install, paths: Record<string, number | 'EIO' | 'none'>): void {
  writeFileSync(join(at.bins, 'usage.json'), JSON.stringify(paths));
  // Python imports sitecustomize at its start, from PYTHONPATH. 5% of the blocks are root's, so f_bfree
  // isn't f_bavail, and f_bsize isn't the blocks' size, f_frsize.
  writeFileSync(join(at.bins, 'sitecustomize.py'), [
    'import errno, json, os',
    `USAGE = json.load(open(${JSON.stringify(join(at.bins, 'usage.json'))}))`,
    'def fstatvfs(fd):',
    '    used = USAGE.get(os.readlink(f"/proc/self/fd/{fd}"), 100)',
    '    if used == "EIO":',
    '        raise OSError(errno.EIO, os.strerror(errno.EIO))',
    '    if used == "none":',
    '        return os.statvfs_result((4096, 4096, 0, 0, 0, 0, 0, 0, 0, 255))',
    '    blocks = 2 ** 18',
    '    free = int((1000 - used) * blocks)',
    '    return os.statvfs_result((65536, 4096, 1050 * blocks, free + 50 * blocks, free, 0, 0, 0, 0, 255))',
    'os.fstatvfs = fstatvfs',
    '',
  ].join('\n'));
}

async function install(opts: {
  listens: boolean; journalFails?: string; dumpReadFails?: boolean; dumpReadHangs?: boolean; dumpsTo?: string;
  journalOf?: 'user' | 'system'; grepRefused?: string; dumpAfterRead?: boolean; mainPidNow?: string; unit?: string;
}): Promise<Install> {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'chost-ladder-')));
  dirs.push(work);
  mkdirSync(join(work, 'data'));
  mkdirSync(join(work, 'logs'));
  const bins = join(work, 'bin');
  mkdirSync(bins);
  const host = await standInHost(work, opts.listens, opts.dumpsTo && join(work, opts.dumpsTo), opts.dumpAfterRead);
  const now = Math.floor(Date.now() / 1000);
  const at = { work, unit: opts.unit ?? 'connectome-test.service', bins, host, started: now - 60, now, mainPidNow: opts.mainPidNow };
  systemctl(at);
  const journal = join(work, 'journal.txt');
  usage(at, {});
  bin(bins, 'journalctl', opts.journalFails !== undefined
    ? `echo "${opts.journalFails}" >&2; exit 1`
    : [
      // The system journal is read with no option for it. One is put first here, so the arguments keep their places.
      ...(opts.journalOf === 'system' ? ['set -- system "$@"'] : []),
      `unit='${opts.journalOf ?? '--user'} -u ${at.unit}'`,
      'case "$*" in',
      `  "$unit -q --no-pager -n 1 -o short-unix") tail -n 1 ${journal} ;;`,
      // The lines of the run that ended, in a file of their own: those of other runs are in journal.txt.
      `  "${opts.journalOf ?? '--user'} -q --no-pager -n 40 -o short-unix _SYSTEMD_INVOCATION_ID=${RUN_ID} + ` +
        `${opts.journalOf === 'system' ? '' : 'USER_'}INVOCATION_ID=${RUN_ID}") tail -n 40 ${join(work, 'ended.txt')} ;;`,
      opts.grepRefused !== undefined
        ? `  "$unit -q --no-pager --since @"*" -g "*" -o short-unix") echo "${opts.grepRefused}" >&2; exit 1 ;;`
        : `  "$unit -q --no-pager --since @"*" -g "*" -o short-unix") awk -v since="\${7#@}" '$1 + 0 >= since' ${journal} | grep -P -- "$9" ;;`,
      opts.dumpReadFails
        ? '  "$unit -o cat --no-pager --since @"*) echo "Failed to open the journal: Permission denied" >&2; exit 1 ;;'
        : opts.dumpReadHangs ? `  "$unit -o cat --no-pager --since @"*) echo start >> ${join(work, 'dump-starts')}; exec sleep 10 ;;`
        : `  "$unit -o cat --no-pager --since @"*) echo start >> ${join(work, 'dump-starts')}; awk -v since="\${8#@}" '$1 + 0 >= since { sub(/^[^ ]+ [^ ]+ [^ ]+ /, ""); print }' ${journal}; echo read >> ${join(work, 'dump-reads')} ;;`,
      '  *) echo "journalctl stand-in: arguments it doesn\'t answer: $*" >&2; exit 2 ;;',
      'esac',
    ].join('\n'));
  writeFileSync(join(work, 'journal.txt'), [
    `${now - 30}.000000 host bun[1]: started`,
    `${now - 20}.000000 host bun[1]: [inference-failed] the model call failed: 400 prompt is too long`,
    `${now - 10}.000000 host bun[1]: [routeSpeech] discord:1/2: routed 12 chars -> discord:1/2 (server=discord, delivered=true)`,
    `${now - 5}.000000 host bun[1]: an ordinary line`,
    '',
  ].join('\n'));
  writeFileSync(join(work, 'ended.txt'), [
    `${now - 90}.000000 host bun[1]: the port is taken`,
    `${now - 89}.000000 host systemd[9]: ${at.unit}: Main process exited, code=exited, status=7/NOTRUNNING`,
    '',
  ].join('\n'));
  return at;
}

function foundIn(out: string): string[] {
  const at = out.indexOf('=== findings ===\n');
  if (at < 0) return [];
  return out.slice(at).split('\n').slice(1).filter((line) => line.startsWith('  * ')).map((line) => line.slice(4));
}

function ladder(at: Install, extra: string[] = [], env: Record<string, string> = {}, unit = at.unit,
  run: { args?: string[]; cwd?: string } = {}): { out: string; status: number | null } {
  const ran = spawnSync('python3', [LADDER, ...extra, ...(run.args ?? [at.work, unit])], {
    cwd: run.cwd,
    encoding: 'utf-8',
    env: { ...process.env, ...env, PATH: `${at.bins}:${process.env.PATH}`, PYTHONPATH: at.bins },
    timeout: 30_000,
  });
  return { out: `${ran.stdout}${ran.stderr}`, status: ran.status };
}

const signalled = (host: Host): boolean => lines(host.signals) > 0;
const alive = (host: Host): boolean => host.process.exitCode === null && host.process.signalCode === null;
const stamp = (ts: number): string => new Date(ts * 1000).toISOString().slice(5, 19).replace('T', ' ');

async function settled(host: Host): Promise<void> {
  const from = lines(host.ticks);
  await waitFor(() => !alive(host) || lines(host.ticks) >= from + 2, 'two more turns of the stand-in host');
}

describe.skipIf(ladderUnrunnable)('the ladder, for a unit that logs to the journal', () => {
  test('its failures, its delivery and its gate dump come from the journal, and logs/failures.log is read too', async () => {
    const at = await install({ listens: true });
    writeFileSync(join(at.work, 'logs', 'failures.log'),
      `${JSON.stringify({ at: new Date().toISOString(), agent: 'resident', consecutive: 1, reason: 'Error: 529 overloaded' })}\n`);
    const { out } = ladder(at);
    await settled(at.host);
    expect(out).toContain('[inference-failed] the model call failed: 400 prompt is too long');
    expect(out).toContain('Error: 529 overloaded');
    expect(out).toMatch(/routeSpeech delivery .*routed 12ch -> discord:1\/2/);
    expect(out).toContain('live gate dump (SIGUSR2): {"activeStreams":[]');
    expect(signalled(at.host)).toBe(true);
    expect(alive(at.host)).toBe(true);
  });

  test('the delivery stage is the time of the journal\'s last delivery, not of its last entry', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const { out } = ladder(at);
    expect(out).toMatch(new RegExp(`o routeSpeech delivery +${stamp(at.now - 10)}`));
  });

  test('a reply that wasn\'t delivered after the last one that was is shown as not delivered, and is a finding with the whole line', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), [
      `${at.now - 10}.000000 host bun[1]: [routeSpeech] discord:1/2: routed 12 chars -> discord:1/2 (server=discord, delivered=true)`,
      `${at.now - 3}.000000 host bun[1]: [routeSpeech] discord:1/2: the channel refused it: ${'r'.repeat(160)} — speech NOT routed (12 chars stay in chronicle)`,
      '',
    ].join('\n'));
    const { out, status } = ladder(at);
    expect(out).toMatch(new RegExp(`x routeSpeech delivery +${stamp(at.now - 10)}.*NOT delivered`));
    expect(out).toMatch(/=== findings ===[\s\S]*the last reply wasn't delivered: discord:1\/2: the channel refused it: r+ — speech NOT routed \(12 chars stay in chronicle\)/);
    expect(status).toBe(1);
  });

  test('a reply whose delivery wasn\'t confirmed is shown as that, beside the last delivery\'s time, and is a finding that it may have reached its channel', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), [
      `${at.now - 10}.000000 host bun[1]: [routeSpeech] discord:1/2: routed 12 chars -> discord:1/2 (server=discord, delivered=true)`,
      `${at.now - 3}.000000 host bun[1]: [routeSpeech] discord:1/2: the connector timed out — speech delivery NOT confirmed (12 chars stay in chronicle)`,
      '',
    ].join('\n'));
    const { out, status } = ladder(at);
    expect(out).toMatch(new RegExp(`\\? routeSpeech delivery +${stamp(at.now - 10)} +\\( *\\d+s ago\\) +delivery NOT confirmed`));
    expect(out).not.toContain('NOT delivered');
    expect(out).toMatch(/=== findings ===[\s\S]*the last reply's delivery wasn't confirmed, so it may or may not be in its channel: discord:1\/2: the connector timed out/);
    expect(status).toBe(1);
  });

  test('a reply that had no locus is shown as that', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), [
      `${at.now - 10}.000000 host bun[1]: [routeSpeech] discord:1/2: routed 12 chars -> discord:1/2 (server=discord, delivered=true)`,
      `${at.now - 3}.000000 host bun[1]: [routeSpeech] discord:1/2: turn has no locus (no home/trigger channel; nothing to deliver into) — speech NOT routed (12 chars stay in chronicle)`,
      '',
    ].join('\n'));
    const { out } = ladder(at);
    expect(out).toMatch(/x routeSpeech delivery .*NO LOCUS/);
    expect(out).toMatch(/=== findings ===[\s\S]*the last reply had no locus, so it wasn't delivered and stays in the chronicle: discord:1\/2: turn has no locus \(no home\/trigger channel; nothing to deliver into\) — speech NOT routed/);
  });

  test('a line about a locus that was closed, after a delivery, leaves the delivery stage at that delivery', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), [
      `${at.now - 10}.000000 host bun[1]: [routeSpeech] discord:1/2: routed 12 chars -> discord:1/2 (server=discord, delivered=true)`,
      `${at.now - 3}.000000 host bun[1]: [routeSpeech] discord:1/2: locus discord:1/2 was closed — opened by delivery (speech implies engagement)`,
      '',
    ].join('\n'));
    const { out } = ladder(at);
    expect(out).toMatch(new RegExp(`o routeSpeech delivery +${stamp(at.now - 10)} .*routed 12ch -> discord:1/2`));
  });

  test('a reply line cut short after its arrow isn\'t taken for a delivery, and doesn\'t stop the ladder', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), [
      `${at.now - 10}.000000 host bun[1]: [routeSpeech] discord:1/2: routed 12 chars -> discord:1/2 (server=discord, delivered=true)`,
      `${at.now - 3}.000000 host bun[1]: [routeSpeech] discord:1/2: routed 12 chars -> `,
      '',
    ].join('\n'));
    const { out } = ladder(at);
    expect(out).not.toContain('Traceback');
    expect(out).toMatch(new RegExp(`o routeSpeech delivery +${stamp(at.now - 10)} .*routed 12ch -> discord:1/2`));
  });

  test('a window with no reply line in it leaves the last delivery\'s time not known, naming the window', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), `${at.now - 3}.000000 host bun[1]: an ordinary line\n`);
    expect(ladder(at).out).toMatch(/· routeSpeech delivery +can't be seen here: none in the journal since the unit's latest start$/m);
    writeFileSync(join(at.work, 'logs', 'agent.log'), 'an ordinary line\n');
    expect(ladder(at).out).toMatch(/· routeSpeech delivery +can't be seen here: none in its last 2 MB$/m);
  });

  test('replies with no delivery among them leave the last delivery\'s time not known, not never', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'),
      `${at.now - 3}.000000 host bun[1]: [routeSpeech] discord:1/2: the channel refused it — speech NOT routed (12 chars stay in chronicle)\n`);
    const { out } = ladder(at);
    expect(out).toMatch(/x routeSpeech delivery +--:--:-- +\(not known\) +NOT delivered/);
    expect(out).not.toMatch(/routeSpeech delivery .*never/);
  });

  test('a logs/agent.log left from before the unit started doesn\'t take the journal\'s place', async () => {
    const at = await install({ listens: true });
    const log = join(at.work, 'logs', 'agent.log');
    writeFileSync(log, '[inference-failed] an old failure from the file\n');
    utimesSync(log, at.started - 3600, at.started - 3600);
    const { out } = ladder(at);
    expect(out).toContain('[inference-failed] the model call failed: 400 prompt is too long');
    expect(out).not.toContain('an old failure from the file');
  });

  test('a journal that can\'t be read is named as that, not as a journal with no failures or a unit that logs to a file, and its delivery isn\'t known', async () => {
    const at = await install({ listens: true, journalFails: 'Failed to open the journal: Permission denied' });
    const { out } = ladder(at);
    expect(out).toContain('Permission denied');
    expect(out).not.toContain('none found');
    expect(out).not.toContain('to a file');
    expect(out).toMatch(/· routeSpeech delivery +can't be seen here: the journal can't be read$/m);
    expect(out).not.toMatch(/routeSpeech delivery .*never/);
  });

  test('the journal is read from the unit\'s latest start on, so an earlier run\'s failure isn\'t shown', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), [
      `${at.started - 10}.000000 host bun[1]: [inference-failed] a failure of the run before`,
      `${at.now - 20}.000000 host bun[1]: [inference-failed] a failure of this run`,
      '',
    ].join('\n'));
    const { out } = ladder(at);
    expect(out).toContain('a failure of this run');
    expect(out).not.toContain('a failure of the run before');
  });

  test('a journalctl that refuses its pattern leaves the run\'s failures and deliveries not known, in its own words, and still asks for the gate dump', async () => {
    const at = await install({ listens: true, grepRefused: 'Compiled without pattern matching support' });
    const { out } = ladder(at);
    await settled(at.host);
    expect(out).toMatch(/^journal    : last entry \S+ ago  its search by pattern failed: Compiled without pattern matching support$/m);
    expect(out).not.toContain('can\'t be read');
    expect(out).toMatch(/· routeSpeech delivery +can't be seen here: the journal couldn't be searched by pattern$/m);
    expect(out).toContain('connectome-test.service\'s journal couldn\'t be searched by pattern (Compiled without pattern matching ' +
      'support), so its failures and deliveries aren\'t shown');
    expect(out).toContain('recent failures in connectome-test.service\'s journal: not known: it couldn\'t be searched by pattern ' +
      '(Compiled without pattern matching support)');
    expect(out).not.toContain('none found');
    expect(out).toContain('live gate dump (SIGUSR2): {"activeStreams":[]');
  });

  test('a journal time keeps its fraction of a second, so a call earlier in a failure\'s second isn\'t taken as after it', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'),
      `${at.now - 20}.900000 host bun[1]: [inference-failed] the model call failed: 529 overloaded\n`);
    writeFileSync(join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl'), `${JSON.stringify({
      timestamp: new Date((at.now - 20) * 1000 + 100).toISOString(), kind: 'stream', rawResponse: { stop_reason: 'end_turn' } })}\n`);
    const { out } = ladder(at);
    expect(out).toMatch(/\* inference failures, the last \S+ ago, with no successful turn found since/);
    expect(out).not.toContain('a later call');
  });
});

describe.skipIf(ladderUnrunnable)('where the ladder reads a unit\'s output', () => {
  const failing = (what: string): string => `[inference-failed] ${what}\n`;

  test('a unit whose unit file sends its output to a file is read from that file', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const file = join(at.work, 'host.err');
    writeFileSync(file, failing('from the stderr file'));
    systemctl(at, { text: `[Service]\nStandardError=append:${file}\n` });
    const { out } = ladder(at);
    expect(out).toContain('from the stderr file');
    expect(out).not.toContain('400 prompt is too long');
    expect(out).toContain(`(stdout/err -> ${file})`);
  });

  test('a journalctl that refuses its pattern says nothing of it for a unit whose output goes to a file', async () => {
    const at = await install({ listens: true, grepRefused: 'Compiled without pattern matching support', mainPidNow: '0' });
    const file = join(at.work, 'host.err');
    writeFileSync(file, failing('from the stderr file'));
    systemctl(at, { text: `[Service]\nStandardError=append:${file}\n` });
    const { out } = ladder(at);
    expect(out).toContain(`(stdout/err -> ${file})`);
    expect(out).toContain('from the stderr file');
    expect(out).not.toContain('Compiled without pattern matching support');
    expect(out).not.toContain('searched by pattern');
  });

  test('the gate dump of a unit whose stderr goes to a file comes from that file', async () => {
    const at = await install({ listens: true, dumpsTo: 'host.err' });
    const file = join(at.work, 'host.err');
    writeFileSync(file, failing('from the stderr file'));
    systemctl(at, { text: `[Service]\nStandardError=append:${file}\n` });
    const { out } = ladder(at);
    await settled(at.host);
    expect(signalled(at.host)).toBe(true);
    expect(out).toContain('live gate dump (SIGUSR2): {"activeStreams":[]');
  });

  test('a reply line in logs/agent.log is read whole, even where it holds a Unicode line separator', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'logs', 'agent.log'), [
      '[routeSpeech] discord:1/2: routed 12 chars -> discord:1/2 (server=discord, delivered=true)',
      '[routeSpeech] discord:1/2: the channel refused it\u2028twice — speech NOT routed (12 chars stay in chronicle)',
      '',
    ].join('\n'));
    const { out } = ladder(at);
    expect(out).toMatch(/x routeSpeech delivery .*NOT delivered/);
  });

  test('the last delivery in logs/agent.log is at the time its line opens with, and at the file\'s time for a line from before lines had one (#836)', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const log = join(at.work, 'logs', 'agent.log');
    const iso = (ts: number) => new Date(ts * 1000).toISOString();
    writeFileSync(log, [
      `[${iso(at.now - 40)}] [routeSpeech] discord:1/2: routed 12 chars -> discord:1/2 (server=discord, delivered=true)`,
      `[${iso(at.now - 2)}] an ordinary line`,
      '',
    ].join('\n'));
    utimesSync(log, at.now - 2, at.now - 2);
    expect(ladder(at).out).toMatch(new RegExp(`o routeSpeech delivery +${stamp(at.now - 40)} .*routed 12ch -> discord:1/2`));
    writeFileSync(log, '[routeSpeech] discord:1/2: routed 12 chars -> discord:1/2 (server=discord, delivered=true)\n');
    utimesSync(log, at.now - 15, at.now - 15);
    expect(ladder(at).out).toMatch(new RegExp(`o routeSpeech delivery +${stamp(at.now - 15)} .*routed 12ch -> discord:1/2`));
  });

  test('a logs/agent.log written since the unit started is read', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'logs', 'agent.log'), failing('from agent.log'));
    const { out } = ladder(at);
    expect(out).toContain('from agent.log');
    expect(out).not.toContain('400 prompt is too long');
  });

  test('a file the unit sends its output to that can\'t be read is said, for its failures and for the gate dump', async () => {
    const at = await install({ listens: true });
    const file = join(at.work, 'gone.err');
    systemctl(at, { text: `[Service]\nStandardError=append:${file}\n` });
    const { out } = ladder(at);
    await settled(at.host);
    expect(out).toMatch(new RegExp(`recent failures in ${file}: not known: it can't be read`));
    expect(out).toMatch(new RegExp(`live gate dump: SIGUSR2 sent, but ${file} can't be read`));
    expect(out).not.toContain('no [diagnostics] line was seen');
  });

  test('a unit file that can\'t be read is said, as a finding, and the rest of the ladder still runs', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const unitFile = join(at.work, 'unit.txt');
    rmSync(unitFile);
    mkdirSync(unitFile);
    const { out } = ladder(at);
    expect(foundIn(out)).toContainEqual(`connectome-test.service's unit file, ${unitFile}, can't be read (Is a directory), so whether it sends the host's ` +
        'output to a file isn\'t known');
    expect(out).toContain('400 prompt is too long');
    const missing = `connectome-test.service's unit file, ${unitFile}, can't be read (No such file or directory), so whether it sends ` +
      'the host\'s output to a file isn\'t known';
    rmSync(unitFile, { recursive: true });
    expect(foundIn(ladder(at).out)).toContainEqual(missing);
    symlinkSync(join(at.work, 'nowhere'), unitFile);
    expect(foundIn(ladder(at).out)).toContainEqual(missing);
  });
});

describe.skipIf(ladderUnrunnable)('the ladder\'s recent failures', () => {
  test('an inference failure a later successful call followed is said with when it was, and that whose call isn\'t known, as a finding', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const call = (s: number, error?: string, kind = 'stream') => JSON.stringify({ timestamp: new Date(s * 1000).toISOString(),
      kind, rawResponse: { stop_reason: error ? null : 'end_turn', ...(error ? { error } : {}) } });
    const calls = join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl');
    writeFileSync(calls, `${call(at.now - 5)}\n`);
    const fixed = ladder(at).out;
    expect(fixed).toMatch(new RegExp(`last inference failure \\S+ ago: a later call, at ${stamp(at.now - 5)}, succeeded; the call ` +
      'log doesn\'t say whose, so whether the agent that failed has recovered isn\'t known'));
    expect(foundIn(ladder(at).out)).toContainEqual(expect.stringMatching(/^last inference failure \S+ ago: a later call/));
    expect(fixed).not.toContain('hard-down');
    const spanning = JSON.stringify({ timestamp: new Date((at.now - 25) * 1000).toISOString(), durationMs: 22_000,
      kind: 'stream', rawResponse: { stop_reason: 'end_turn' } });
    writeFileSync(calls, `${spanning}\n`);
    const ended = ladder(at).out;
    expect(ended).toMatch(new RegExp(`a later call, at ${stamp(at.now - 3)}, succeeded`));
    expect(ended).not.toContain('hard-down');
    const finding = /\* inference failures, the last \S+ ago, with no successful turn found since — if the reason repeats/;
    writeFileSync(calls, `${call(at.now - 25)}\n`);
    expect(ladder(at).out).toMatch(finding);
    const failedToo = new RegExp(`\\* inference failures, the last \\S+ ago, and the newest turn's model call, at ${stamp(at.now - 5)}, ` +
      'failed too — if the reason repeats');
    writeFileSync(calls, `${call(at.now - 25)}\n${call(at.now - 15)}\n${call(at.now - 5, '400 prompt is too long')}\n`);
    const newestFailed = ladder(at).out;
    expect(newestFailed).toMatch(failedToo);
    expect(newestFailed).not.toContain('no successful turn found since');
    writeFileSync(calls, `${call(at.now - 25)}\n${call(at.now - 5, undefined, 'complete')}\n`);
    const compressed = ladder(at).out;
    expect(compressed).toMatch(finding);
    expect(compressed).not.toContain('a later call');
    const later = (fields: Record<string, unknown>) => JSON.stringify({ timestamp: new Date((at.now - 5) * 1000).toISOString(),
      kind: 'stream', rawResponse: { stop_reason: 'end_turn' }, ...fields });
    for (const failed of [later({ type: 'error' }), later({ error: 'overloaded' })]) {
      writeFileSync(calls, `${failed}\n`);
      expect(ladder(at).out).toMatch(failedToo);
    }
  });

  test('a later successful call with newer rows of the call log that can\'t be read says that whether a call after it failed isn\'t known, whenever those rows were written', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const call = (s: number) => JSON.stringify({ timestamp: new Date(s * 1000).toISOString(), kind: 'stream',
      rawResponse: { stop_reason: 'end_turn' } });
    const calls = join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl');
    const unsure = /a later call, at \S+ \S+, succeeded; the call log doesn't say whose, so whether the agent that failed has recovered isn't known; newer rows of the call log can't be read, so whether a call after it failed isn't known/;
    writeFileSync(calls, `${call(at.now - 5)}\n{"timestamp":"${new Date((at.now - 4) * 1000).toISOString()}","kind":"str`);
    expect(ladder(at).out).toMatch(unsure);
    writeFileSync(calls, `${call(at.now - 5)}\n{ not a row }\n`);
    expect(ladder(at).out).toMatch(unsure);
    writeFileSync(calls, `${call(at.now - 5)}\n`);
    const whole = ladder(at).out;
    expect(whole).toMatch(/a later call, at \S+ \S+, succeeded; the call log doesn't say whose/);
    expect(whole).not.toContain('newer rows of the call log');
    writeFileSync(join(at.work, 'journal.txt'), '');
    writeFileSync(join(at.work, 'logs', 'failures.log'), `${JSON.stringify({ at: new Date((at.now - 1000) * 1000).toISOString(),
      agent: 'resident', consecutive: 3, reason: '529 overloaded', kind: 'inference-exhausted' })}\n`);
    writeFileSync(calls, `${call(at.now - 900)}\n{"timestamp":"${new Date((at.now - 890) * 1000).toISOString()}","kind":"str`);
    utimesSync(calls, at.now - 890, at.now - 890);
    mkdirSync(join(at.work, 'data', 'sessions', 's-1'), { recursive: true });
    writeFileSync(join(at.work, 'data', 'sessions.json'), JSON.stringify({ activeSessionId: 's-1', sessions: {} }));
    const payload = [...Buffer.from(JSON.stringify({ triggered: false }))].join(',');
    writeFileSync(join(at.work, 'data', 'sessions', 's-1', 'records.log'),
      `{"record_id":1,"global_sequence":1,"state_id":"messages","data":[${payload}],"timestamp":${(at.now - 100) * 1_000_000}}\n`);
    expect(ladder(at).out).toMatch(unsure);
  });

  test('a later failed call with newer rows of the call log that can\'t be read says whether a turn has succeeded since isn\'t known, not that none has', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const calls = join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl');
    const failed = JSON.stringify({ timestamp: new Date((at.now - 5) * 1000).toISOString(), kind: 'stream', error: '529 overloaded' });
    writeFileSync(calls, `${failed}\n{"timestamp":"${new Date((at.now - 4) * 1000).toISOString()}","kind":"str`);
    const { out } = ladder(at);
    expect(out).toMatch(/inference failures, the last \S+ ago; whether a turn has succeeded since isn't known, since newer rows of the call log can't be read/);
    expect(out).not.toContain('with no successful turn found since');
    writeFileSync(calls, `${failed}\n`);
    expect(ladder(at).out).toMatch(new RegExp(`\\* inference failures, the last \\S+ ago, and the newest turn's model call, ` +
      `at ${stamp(at.now - 5)}, failed too`));
  });

  test('an exhausted inference that only failures.log still holds is a finding, with its time from the record', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), '');
    writeFileSync(join(at.work, 'logs', 'failures.log'), `${JSON.stringify({ at: new Date((at.now - 300) * 1000).toISOString(),
      agent: 'resident', consecutive: 3, reason: '529 overloaded', kind: 'inference-exhausted' })}\n`);
    writeFileSync(join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl'), `${JSON.stringify({
      timestamp: new Date((at.now - 400) * 1000).toISOString(), kind: 'stream', rawResponse: { stop_reason: 'end_turn' } })}\n`);
    expect(ladder(at).out).toMatch(
      /\* inference failures, the last \d+m ago, with no successful turn found since — if the reason repeats/);
    expect(foundIn(ladder(at).out)).toContainEqual(expect.stringMatching(/^inference failures, the last \d+m ago, with no successful turn found since/));
  });

  test('a failures.log record of another kind makes no inference summary', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), '');
    writeFileSync(join(at.work, 'logs', 'failures.log'), `${JSON.stringify({ at: new Date((at.now - 300) * 1000).toISOString(),
      agent: 'resident', kind: 'refusal', category: 'policy', streak: 1 })}\n`);
    const { out } = ladder(at);
    expect(out).toContain('"kind":"refusal"');
    expect(out).not.toMatch(/inference failure/);
  });

  test('a failure whose time can\'t be read, beside one whose time can, leaves the finding to the newest failure whose time is known, and says so', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const file = join(at.work, 'host.err');
    writeFileSync(file, '[inference-failed] agent=resident consecutive=1: 529 overloaded\n');
    systemctl(at, { text: `[Service]\nStandardError=append:${file}\n` });
    writeFileSync(join(at.work, 'logs', 'failures.log'), `${JSON.stringify({ at: new Date((at.now - 300) * 1000).toISOString(),
      agent: 'resident', consecutive: 1, reason: '529 overloaded', kind: 'inference-exhausted' })}\n`);
    const calls = join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl');
    const success = (s: number) => `${JSON.stringify({
      timestamp: new Date(s * 1000).toISOString(), kind: 'stream', rawResponse: { stop_reason: 'end_turn' } })}\n`;
    const findings = () => foundIn(ladder(at).out);
    writeFileSync(calls, success(at.now - 400));
    expect(findings()).toContainEqual(expect.stringMatching(
      /^inference failures, the last whose time is known \d+m ago, with no successful turn found since/));
    writeFileSync(calls, success(at.now - 5));
    expect(findings()).toContainEqual(expect.stringMatching(
      new RegExp(`^last inference failure whose time is known \\d+m ago: a later call, at ${stamp(at.now - 5)}, succeeded`)));
    writeFileSync(file, '');
    writeFileSync(join(at.work, 'logs', 'failures.log'), `${JSON.stringify({ at: new Date((at.now - 300) * 1000).toISOString(),
      agent: 'resident', consecutive: 1, reason: '529 overloaded', kind: 'inference-exhausted' })}\n${JSON.stringify({
      agent: 'resident', consecutive: 2, reason: '529 overloaded', kind: 'inference-exhausted' })}\n`);
    writeFileSync(calls, success(at.now - 400));
    expect(findings()).toContainEqual(expect.stringMatching(
      /^inference failures, the last whose time is known \d+m ago, with no successful turn found since/));
  });

  test('failures whose time the journal can\'t give are said, with that time not known, as a finding', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const file = join(at.work, 'host.err');
    writeFileSync(file, '[inference-failed] the model call failed: 400 prompt is too long\n');
    systemctl(at, { text: `[Service]\nStandardError=append:${file}\n` });
    const { out } = ladder(at);
    expect(foundIn(out)).toContainEqual(expect.stringMatching(/^inference failures present, and when the last was isn't known here/));
  });


  test('every logs/failures.log record but a channel\'s auto-close is a failure, whatever its reason says', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'logs', 'failures.log'), `${JSON.stringify({ reason: '529 overloaded' })}\n${JSON.stringify({
      kind: 'subscription-gc-close', channelId: '101', at: new Date().toISOString(), limitChars: 4000, restore: 'channel_open' })}\n`);
    const { out } = ladder(at);
    expect(out).toMatch(/recent failures in .*failures\.log:\n.*529 overloaded/);
    expect(out).not.toContain('subscription-gc-close');
  });

  test('a newest call log that can\'t be read leaves the inference stage not known, saying so, not never', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    mkdirSync(join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl'));
    const { out } = ladder(at);
    expect(out).toMatch(/· inference \(llm call\) +can't be seen here: the newest call log, llm-calls\.2026-10-30T00-00-00\.jsonl, can't be read \(Is a directory\)/);
    expect(out).not.toContain('no readable model call');
  });

  test('with a failure on record and a newest call log that can\'t be read, whether a turn has succeeded since is not known', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    mkdirSync(join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl'));
    const found = foundIn(ladder(at).out);
    expect(found).toContainEqual(expect.stringMatching(/^inference failures, the last \S+ ago; whether a turn has succeeded since isn't known, since the call log can't be read here$/));
    expect(found.some((f) => f.includes('no successful turn found since'))).toBe(false);
  });

  test('with no call log, the inference stage says so, and with failures on record, whether a turn has succeeded since is not known', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const data = join(at.work, 'data');
    const found = (): string[] => foundIn(ladder(at).out);
    expect(ladder(at).out).toContain(`· inference (llm call)       can't be seen here: no call log in ${data}\n`);
    expect(found()).toContainEqual(expect.stringMatching(new RegExp('^inference failures, the last \\S+ ago; whether a turn ' +
      `has succeeded since isn't known, since there's no call log in ${data}$`)));
    expect(found().some((f) => f.includes('no successful turn found since'))).toBe(false);
    writeFileSync(join(at.work, 'journal.txt'), '');
    expect(ladder(at).out).toMatch(new RegExp(`x inference \\(llm call\\) +--:--:-- +\\( +never\\) +no call log in ${data}$`, 'm'));
  });

  test('a call log that can\'t be looked at leaves the inference stage not known, naming it, and the stages after it still print', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const calls = join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl');
    symlinkSync(calls, calls);
    const { out } = ladder(at);
    expect(out).toMatch(/· inference \(llm call\) +can't be seen here: \S+\/llm-calls\.2026-10-30T00-00-00\.jsonl can't be read \(Too many levels of symbolic links\)$/m);
    expect(out).toMatch(/routeSpeech delivery .*routed 12ch -> discord:1\/2/);
    expect(out).toContain('recent failures in connectome-test.service\'s journal:');
  });

  test.skipIf(process.getuid?.() === 0)('a data directory that can\'t be listed leaves the inference stage not known, naming it, and the stages after it still print', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const data = join(at.work, 'data');
    chmodSync(data, 0o000);
    try {
      const { out } = ladder(at);
      expect(out).toMatch(/· inference \(llm call\) +can't be seen here: \S+\/data can't be read \(Permission denied\)$/m);
      expect(out).toMatch(/routeSpeech delivery .*routed 12ch -> discord:1\/2/);
      expect(out).toContain('recent failures in connectome-test.service\'s journal:');
    } finally {
      chmodSync(data, 0o755);
    }
  });

  test('the journal\'s failures and failures.log\'s are each shown, under where they came from', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const records = Array.from({ length: 6 }, (_, i) => JSON.stringify({ reason: `record ${i}` }));
    writeFileSync(join(at.work, 'logs', 'failures.log'), `${records.join('\n')}\n`);
    const { out } = ladder(at);
    expect(out).toMatch(/recent failures in connectome-test\.service's journal:\n.*400 prompt is too long/);
    expect(out).toMatch(/recent failures in .*failures\.log:\n(.*record [1-5].*\n){5} {2}and 1 more, older\n/);
    expect(out).not.toContain('record 0');
  });

  test('a failures.log that can\'t be read, or a link to nothing, is said, not taken as one with no failures or as none there', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    mkdirSync(join(at.work, 'logs', 'failures.log'));
    const { out } = ladder(at);
    expect(out).toMatch(/failures\.log: not known: it can't be read/);
    expect(out).not.toMatch(/failures\.log: none found/);
    rmSync(join(at.work, 'logs', 'failures.log'), { recursive: true });
    symlinkSync('moved-away.log', join(at.work, 'logs', 'failures.log'));
    const dangling = ladder(at).out;
    expect(dangling).toMatch(/failures\.log: not known: it can't be read \(No such file or directory\)/);
    expect(dangling).not.toMatch(/failures\.log: none found/);
  });
});

describe.skipIf(ladderUnrunnable)('the ladder\'s gate dump', () => {
  test('a host that hasn\'t installed its SIGUSR2 listener yet isn\'t signalled, and says why and what to do, with a finding', async () => {
    const at = await install({ listens: false });
    const { out } = ladder(at);
    await settled(at.host);
    expect(alive(at.host)).toBe(true);
    expect(out).not.toContain('live gate dump (SIGUSR2): {');
    expect(out).toMatch(/gate dump: not asked: .*has no SIGUSR2 listener.*run this check again in a minute; one whose agent-framework predates the dump never does/);
    expect(out).toMatch(new RegExp(`=== findings ===[\\s\\S]*the gate dump wasn't asked for, since the host \\(pid ${at.host.process.pid}\\) has no SIGUSR2 listener, so the gate dump isn't known`));
    expect(foundIn(ladder(at).out)).toContainEqual(expect.stringMatching(/^the gate dump wasn't asked for, since the host \(pid \d+\) has no SIGUSR2 listener/));
  });

  test('a host that listens, in a unit that isn\'t active, isn\'t signalled', async () => {
    const at = await install({ listens: true });
    systemctl(at, { active: 'deactivating' });
    const { out } = ladder(at);
    await settled(at.host);
    expect(signalled(at.host)).toBe(false);
    expect(out).not.toContain('live gate dump (SIGUSR2)');
    expect(out).toMatch(/=== findings ===[\s\S]*service is deactivating/);
  });

  test('the main process is read again before the signal, and a new one without a listener isn\'t signalled, and is a finding', async () => {
    const at = await install({ listens: true });
    const laterDir = mkdtempSync(join(tmpdir(), 'chost-ladder-later-'));
    dirs.push(laterDir);
    const later = await standInHost(laterDir, false);
    systemctl(at, { mainPidNow: String(later.process.pid) });
    const { out } = ladder(at);
    await settled(later);
    await settled(at.host);
    expect(alive(later)).toBe(true);
    expect(signalled(at.host)).toBe(false);
    expect(out).toContain(`the host (pid ${later.process.pid}) has no SIGUSR2 listener`);
    expect(out).toMatch(new RegExp(`=== findings ===[\\s\\S]*the gate dump wasn't asked for, since the host \\(pid ${later.process.pid}\\) has no SIGUSR2 listener`));
  });

  test('a main process whose status can\'t be read, or no main process, isn\'t signalled, and says why; only the first is a finding', async () => {
    const at = await install({ listens: true });
    systemctl(at, { mainPidNow: '999999999' });
    const unread = ladder(at).out;
    expect(unread).toMatch(/gate dump: not asked: \/proc\/999999999\/status can't be read/);
    expect(unread).toMatch(/=== findings ===[\s\S]*the gate dump wasn't asked for, since \/proc\/999999999\/status can't be read, so the gate dump isn't known/);
    systemctl(at, { mainPidNow: '0' });
    const none = ladder(at).out;
    expect(none).toMatch(/gate dump: not asked: the unit has no main process now/);
    expect(none).not.toContain('the gate dump wasn\'t asked for');
    await settled(at.host);
    expect(signalled(at.host)).toBe(false);
  });

  test('an active unit with no main process at its first read says the dump wasn\'t asked, with no finding; a main process id that can\'t be read, at either read, is also a finding', async () => {
    const at = await install({ listens: true });
    const NONE = 'the unit has no main process now';
    const UNREAD = 'the unit\'s main process id can\'t be read';
    for (const [unit, why, finding] of [[{ mainPid: '0' }, NONE, false], [{ mainPid: null }, UNREAD, true],
      [{ mainPidNow: '' }, UNREAD, true]] as const) {
      const label = JSON.stringify(unit);
      systemctl(at, unit);
      const { out } = ladder(at);
      expect(out, label).toContain(`live gate dump: not asked: ${why}`);
      const findings = foundIn(ladder(at).out);
      expect(findings.filter((f) => f.startsWith('the gate dump wasn\'t asked for')), label).toEqual(finding
        ? [`the gate dump wasn't asked for, since ${why}, so the gate dump isn't known`] : []);
    }
    await settled(at.host);
    expect(signalled(at.host)).toBe(false);
  });

  test('a unit whose state can\'t be read isn\'t signalled, and the dump not asked is said, with a finding', async () => {
    const at = await install({ listens: true });
    systemctl(at, { showFails: true }, { showFails: true });
    const WHY = 'the unit\'s state can\'t be read';
    const { out } = ladder(at);
    expect(out).toContain(`live gate dump: not asked: ${WHY}`);
    expect(foundIn(ladder(at).out)).toContainEqual(`the gate dump wasn't asked for, since ${WHY}, so the gate dump isn't known`);
    await settled(at.host);
    expect(signalled(at.host)).toBe(false);
  });

  test('a SIGUSR2 that can\'t be sent is said, with why, and is a finding, and nothing waits for a dump', async () => {
    const at = await install({ listens: true });
    const pid = at.host.process.pid;
    systemctl(at, { mainPidNow: `${pid}/task/${pid}` });
    const { out } = ladder(at);
    await settled(at.host);
    expect(out).toMatch(/^live gate dump: SIGUSR2 couldn't be sent \(.+\)$/m);
    expect(out).toMatch(/=== findings ===[\s\S]*SIGUSR2 couldn't be sent \(.+\), so the gate dump isn't known/);
    expect(out).not.toContain('[diagnostics] line');
    expect(lines(join(at.work, 'dump-starts'))).toBe(0);
    expect(signalled(at.host)).toBe(false);
    expect(alive(at.host)).toBe(true);
  });

  test('the unit reaches journalctl and the read of its main process as its name, a systemd escape included', async () => {
    const unit = 'connectome\\x2dtest.service';
    const at = await install({ listens: true, unit });
    const asked = join(at.work, 'asked');
    bin(at.bins, 'journalctl', `printf 'journalctl %s\\n' "$*" >> ${asked}\ncase "$*" in *"-o cat"*) echo '[diagnostics] {}' ;; esac`);
    const answers = readFileSync(join(at.bins, 'systemctl'), 'utf-8').replace('#!/bin/sh\n', '');
    bin(at.bins, 'systemctl', `printf 'systemctl %s\\n' "$*" >> ${asked}\n${answers}`);
    const { out } = ladder(at);
    await settled(at.host);
    expect(out).toContain('live gate dump (SIGUSR2): {}');
    const ours = readFileSync(asked, 'utf-8').split('\n').filter((l) => l.startsWith('journalctl') || l.includes('MainPID --value'));
    expect(ours.map((l) => l.split(' ')[0])).toEqual(['journalctl', 'journalctl', 'systemctl', 'journalctl']);
    for (const l of ours) expect(l).toContain(` ${unit} `);
  });

  test('a gate dump whose journal read fails says so, not that the host didn\'t answer, and is a finding', async () => {
    const at = await install({ listens: true, dumpReadFails: true });
    const { out, status } = ladder(at);
    await settled(at.host);
    expect(out).toMatch(/live gate dump: SIGUSR2 sent, but connectome-test\.service's journal can't be read \(Failed to open the journal: Permission denied\)/);
    expect(out).not.toContain('no [diagnostics] line was seen');
    expect(out).toMatch(/=== findings ===[\s\S]*the gate dump isn't known/);
    expect(status).toBe(1);
  });

  test('a gate dump whose journal reads don\'t finish within the wait says so, not that the host didn\'t answer', async () => {
    const at = await install({ listens: true, dumpReadHangs: true });
    const { out } = ladder(at);
    await settled(at.host);
    expect(out).toMatch(/live gate dump: SIGUSR2 sent, but no read of connectome-test\.service's journal finished within 5 s, so whether a \[diagnostics\] line came isn't known/);
    expect(out).not.toContain('no [diagnostics] line was seen');
    expect(out).toMatch(/=== findings ===[\s\S]*no read of connectome-test\.service's journal finished within 5 s, so the gate dump isn't known/);
    expect(lines(join(at.work, 'dump-starts'))).toBeGreaterThan(0);
  }, 20_000);

  test('a host that answers its SIGUSR2 only after the ladder\'s first read of its journal still has its dump read', async () => {
    const at = await install({ listens: true, dumpAfterRead: true });
    const { out } = ladder(at);
    await settled(at.host);
    expect(out).toContain('live gate dump (SIGUSR2): {"activeStreams":[]');
    expect(lines(join(at.work, 'dump-reads'))).toBeGreaterThan(1);
  }, 20_000);
});

describe.skipIf(ladderUnrunnable)('the start command', () => {
  test('a service that isn\'t active is told to start it with systemctl', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    systemctl(at, { active: 'inactive' });
    expect(ladder(at).out).toContain('* service is inactive — start it: systemctl --user start connectome-test.service');
  });
});

describe.skipIf(ladderUnrunnable)('a unit that restarts on its own, or failed (#707)', () => {
  const EXIT_7: Unit = { result: 'exit-code', ended: ['1', '7'], mainPid: '0' };
  const LOOP: Unit = { ...EXIT_7, active: 'activating', sub: 'auto-restart', restarts: '12' };
  const FAILED: Unit = { ...EXIT_7, active: 'failed', sub: 'failed' };
  const EARLIER = 'For earlier exits this boot, inspect journalctl --user -b -u connectome-test.service. Put right any failure there';
  const READ_WHY = `Check the journal entries of its last run, above. ${EARLIER}`;
  const START = 'systemctl --user reset-failed connectome-test.service && systemctl --user start connectome-test.service';
  const CHANGING = 'systemd is changing its state, so run this check again in a minute, and if it stays so, see systemctl --user ' +
    'status connectome-test.service';
  const counted = (n: number): string => `Its automatic restart requests so far: ${n}. If that number keeps rising, its runs ` +
    'keep ending: read why with journalctl --user -b -u connectome-test.service';

  test('between two runs, it gives how the last one ended, the restarts and that run\'s log lines, and no advice to start or wait', async () => {
    const at = { ...await install({ listens: true }) };
    at.started = at.now - 2;
    for (const [unit, ended] of [
      [LOOP, 'result exit-code, exit status 7, automatic restart requests so far: 12'],
      [{ ...LOOP, sub: 'auto-restart-queued', restarts: '1' }, 'result exit-code, exit status 7, automatic restart requests so far: 1'],
      [{ ...LOOP, restarts: '0', result: 'signal', ended: ['3', '11'] }, 'result signal, ended by SIGSEGV, automatic restart requests so far: 0'],
      // Restart=always starts a host that exits with 0 again too.
      [{ ...LOOP, result: 'success', ended: ['1', '0'] }, 'exit status 0, automatic restart requests so far: 12'],
    ] as Array<[Unit, string]>) {
      systemctl(at, unit);
      const { out } = ladder(at);
      expect(foundIn(out)).toContain(`service is activating (${ended}): systemd has scheduled an automatic restart. ${READ_WHY}. If the unit reaches its start limit, run this check again`);
      expect(out).toContain(`log lines of the run that ended:\n  ${stamp(at.now - 90)}  the port is taken\n  ${stamp(at.now - 89)}  connectome-test.service: Main process exited`);
      // Lines that the next run has written since aren't among them.
      expect(out).not.toContain('an ordinary line');
      expect(out).not.toMatch(/systemctl (--user )?start|run this check again in a minute|recent restart/);
    }
  }, 20_000);

  test('it prints at most 40 of the lines, each cut at 150 characters', async () => {
    const at = await install({ listens: true });
    writeFileSync(join(at.work, 'ended.txt'), Array.from({ length: 50 }, (_, i) => `${at.now}.000000 host bun[1]: line ${i} ${'x'.repeat(200)}\n`).join(''));
    systemctl(at, LOOP);
    const shown = ladder(at).out.split('\n').filter((line) => /  line \d+ x/.test(line));
    expect(shown.map((line) => /line (\d+)/.exec(line)![1])).toEqual(Array.from({ length: 40 }, (_, i) => String(i + 10)));
    expect(new Set(shown.map((line) => line.length))).toEqual(new Set([`  ${stamp(at.now)}  `.length + 150]));
  });

  test('a start, a stop and a restart that the host asked for keep their advice, a start with the count of restarts', async () => {
    const at = await install({ listens: true });
    // As systemd 255 shows them: a start no longer has how the last run ended, and a stop by hand keeps the count of restarts.
    for (const [unit, said] of [
      [{ active: 'activating', sub: 'start-pre' }, `service is activating: ${CHANGING}`],
      [{ active: 'activating', sub: 'start-pre', restarts: '1' }, `service is activating: ${CHANGING}. ${counted(1)}`],
      [{ ...LOOP, ended: ['1', '75'], restarts: '2' }, `service is activating: ${CHANGING}. ${counted(2)}`],
      [{ ...EXIT_7, active: 'deactivating', sub: 'stop-post', restarts: '1' }, `service is deactivating: ${CHANGING}`],
    ] as Array<[Unit, string]>) {
      systemctl(at, unit);
      const { out } = ladder(at);
      expect(foundIn(out)).toContain(said);
      expect(out).not.toMatch(/log lines of the run|scheduled an automatic restart/);
    }
  }, 20_000);

  test('a host that is up gets the count of restarts while its start is recent', async () => {
    const at = { ...await install({ listens: true, mainPidNow: '0' }) };
    at.started = at.now - 20;
    systemctl(at, { restarts: '3' });
    expect(foundIn(ladder(at).out)).toContainEqual(expect.stringMatching(/^service started only 2\ds ago — recent restart\/crash\? Its automatic restart requests so far: 3\. /));
    systemctl(at);
    expect(foundIn(ladder(at).out)).toContainEqual(expect.stringMatching(/^service started only 2\ds ago — recent restart\/crash\?$/));
    systemctl({ ...at, started: at.now - 4000 }, { restarts: '3' });
    expect(ladder(at).out).not.toContain('Its automatic restart');
  });

  test('a failed unit gives its reason and that run\'s log lines, and clears the limit on starts before the start', async () => {
    const at = { ...await install({ listens: true }) };
    at.started = at.now - 2;
    // As systemd 255 shows a loop that its limit ended: the last run's result, not start-limit-hit.
    for (const [unit, ended] of [
      [{ ...FAILED, restarts: '5' }, 'result exit-code, exit status 7, automatic restart requests so far: 5'],
      [{ ...FAILED, result: 'start-limit-hit', ended: ['1', '0'] }, 'result start-limit-hit, exit status 0, automatic restart requests so far: 0'],
      [{ ...FAILED, result: 'timeout', ended: ['2', '9'] }, 'result timeout, ended by SIGKILL, automatic restart requests so far: 0'],
    ] as Array<[Unit, string]>) {
      systemctl(at, unit);
      const { out } = ladder(at);
      expect(foundIn(out)).toContain(`service is failed (${ended}). ${READ_WHY}. Then clear systemd's limit on starts, and start it: ${START}`);
      expect(out).toContain('  the port is taken\n');
      expect(out).not.toContain('recent restart');
    }
    systemctl(at, FAILED, { active: 'inactive' });
    expect(foundIn(ladder(at).out)).toContain(`service is failed (result exit-code, exit status 7, automatic restart requests so far: 0). ${READ_WHY}. Also, the system ` +
      `manager has one that is inactive, with the working directory ${at.work}: make sure that no host runs or starts on this ` +
      `install's data directory. Then clear systemd's limit on starts, and start it: ${START}`);
  }, 20_000);

  test('a run that failed before its main process started gives its lines apart from the searches that had no start time', async () => {
    const at = await install({ listens: true });
    systemctl(at, { ...FAILED, ended: ['0', '0'], neverStarted: true });
    const { out } = ladder(at);
    expect(foundIn(out)).toContain("connectome-test.service's journal wasn't searched (the unit's start time isn't known), so the " +
      "searches for recent failures and deliveries couldn't run. The log lines of the run that ended are separate");
    expect(out).toContain('  the port is taken\n');
    expect(out).not.toMatch(/no run's journal|failures and deliveries aren't shown/);
  });

  test('a line whose identifier holds a colon is kept', async () => {
    const at = await install({ listens: true });
    writeFileSync(join(at.work, 'ended.txt'), `${at.now}.000000 host connectome:test[1]: the actual cause: [2]: a port\n`);
    systemctl(at, FAILED);
    expect(ladder(at).out).toContain(`  ${stamp(at.now)}  the actual cause: [2]: a port\n`);
  });

  test('a system unit\'s lines are asked of the system journal', async () => {
    const at = await install({ listens: true, journalOf: 'system' });
    systemctl(at, NO_UNIT, FAILED);
    expect(ladder(at).out).toContain('  the port is taken\n');
  });

  test('where that run\'s lines can\'t be had, it says so and points to systemctl status, not to the lines', async () => {
    const at = await install({ listens: true });
    const elsewhere = `The journal entries of its last run weren't found, so check systemctl --user status connectome-test.service. ${EARLIER}`;
    systemctl(at, { ...LOOP, runId: '' });
    const without = ladder(at).out;
    expect(without).toContain('log lines of the run that ended: not known: systemd gives no id for it\n');
    expect(foundIn(without)).toContainEqual(expect.stringContaining(elsewhere));
    writeFileSync(join(at.work, 'ended.txt'), '');
    systemctl(at, FAILED);
    const empty = ladder(at).out;
    expect(empty).toContain('log lines of the run that ended: none found in the journal\n');
    expect(foundIn(empty)).toContainEqual(expect.stringContaining(elsewhere));
    // As journalctl answers a user without rights to the system journal: no lines and exit 0, or with --system, exit 1.
    const hidden = await install({ listens: true });
    bin(hidden.bins, 'journalctl', 'case "$*" in *--system*) echo "insufficient permissions" >&2; exit 1 ;; esac');
    systemctl(hidden, NO_UNIT, FAILED);
    expect(ladder(hidden).out).toContain('log lines of the run that ended: not known: insufficient permissions\n');
    const unread = await install({ listens: true, journalFails: 'No journal files were found.' });
    systemctl(unread, LOOP);
    const { out } = ladder(unread);
    expect(out).toContain('log lines of the run that ended: not known: No journal files were found.\n');
    expect(foundIn(out)).toContainEqual(expect.stringContaining(elsewhere));
  }, 20_000);

  test('where the unit logs to a file, the file is named after systemd\'s own lines', async () => {
    const at = await install({ listens: true });
    const file = join(at.work, 'host.log');
    writeFileSync(file, 'the config is broken\n');
    systemctl(at, { ...LOOP, text: `[Service]\nStandardOutput=append:${file}\n` });
    expect(ladder(at).out).toContain(`Main process exited, code=exited, status=7/NOTRUNNING\n  the host's own output may be in ${file}\n`);
  });
});

describe.skipIf(ladderUnrunnable)('the ladder\'s systemd manager (#704)', () => {
  const service = (out: string): string => out.split('\n').find((line) => line.startsWith('service '))!;
  /** Another install's host, with the directory it runs in. */
  const another = async (inside?: string) => {
    const dir = realpathSync(mkdtempSync(join(inside ?? tmpdir(), 'chost-ladder-other-')));
    dirs.push(dir);
    return { dir, host: await standInHost(dir, true) };
  };
  const asks = (at: Install): (() => string[]) => {
    const asked = join(at.work, 'asked');
    for (const name of ['systemctl', 'journalctl']) {
      const answers = readFileSync(join(at.bins, name), 'utf-8').replace('#!/bin/sh\n', '');
      bin(at.bins, name, `printf '${name} %s\\n' "$*" >> ${asked}\n${answers}`);
    }
    return () => readFileSync(asked, 'utf-8').split('\n').filter(Boolean);
  };

  test('a host run as a system unit is found there, and its state, journal and gate dump are read from there', async () => {
    const at = await install({ listens: true, journalOf: 'system', unit: 'connectome.service' });
    systemctl(at, NO_UNIT, {});
    const asked = asks(at);
    const { out } = ladder(at);
    await settled(at.host);
    expect(service(out)).toMatch(new RegExp(`active/running  system unit  pid=${at.host.process.pid} `));
    expect(out).toContain('[inference-failed] the model call failed: 400 prompt is too long');
    expect(out).toMatch(/routeSpeech delivery .*routed 12ch -> discord:1\/2/);
    expect(out).toContain('live gate dump (SIGUSR2): {"activeStreams":[]');
    expect(asked().filter((line) => line.includes('--user'))).toEqual([expect.stringMatching(/^systemctl --user show connectome\.service -p LoadState /)]);
    expect(asked()).toContainEqual(expect.stringMatching(/^systemctl show connectome\.service -p LoadState /));
    expect(asked()).toContain('systemctl show connectome.service -p MainPID --value');
  });

  test('a system unit\'s own unit file says where its output goes', async () => {
    const at = await install({ listens: true, journalOf: 'system', mainPidNow: '0' });
    const file = join(at.work, 'host.err');
    writeFileSync(file, '[inference-failed] a failure in the system unit\'s file\n');
    systemctl(at, NO_UNIT, { text: `[Service]\nStandardError=append:${file}\n` });
    expect(ladder(at).out).toContain('a failure in the system unit\'s file');
  });

  test('a stopped system unit gets no start command, but what to check first', async () => {
    const at = await install({ listens: true });
    for (const [active, user, owner] of [['inactive', 'connectome', 'connectome'], ['failed', '', 'root']] as const) {
      for (const own of [NO_UNIT, { showFails: true }]) {
        systemctl(at, own, { active, user });
        const { out } = ladder(at);
        const failed = active === 'failed';
        expect(foundIn(out)).toContainEqual(`service is ${active}${failed ? ' (automatic restart requests so far: 0)' : ''}. ${failed
          ? 'The journal entries of its last run weren\'t found, so check systemctl status connectome-test.service. For earlier exits this ' +
            'boot, inspect journalctl -b -u connectome-test.service. Put right any failure there. ' : ''}Before you start this system unit, make sure that no other ` +
          `host runs or starts on this install's data directory: ${owner}, the user it runs as, may have a unit of their own, ` +
          `under any name${failed ? '. Before the start, also clear systemd\'s limit on starts, with systemctl reset-failed connectome-test.service' : ''}`);
        expect(out).not.toContain('systemctl start');
      }
    }
  });

  test('while the data directory that setup recorded is missing, that is said instead of any start advice', async () => {
    const at = await install({ listens: true });
    mkdirSync(join(at.work, 'connectome-host'));
    const gone = join(at.work, 'gone');
    const record = (dataDir: string) => writeFileSync(join(at.work, 'connectome-host', 'install.json'), JSON.stringify({ v: 1, dataDir }));
    for (const [user, system] of [[{ active: 'inactive' }, NO_UNIT], [NO_UNIT, { active: 'inactive' }],
      [{ active: 'inactive' }, { active: 'inactive' }]] as Array<[Unit, Unit]>) {
      systemctl(at, user, system);
      record(gone);
      const { out } = ladder(at, ['--data-dir', join(at.work, 'data')]);
      expect(foundIn(out)).toContainEqual(expect.stringMatching(
        new RegExp(`^service is inactive, and ${gone}, the data directory that setup recorded, is missing\\. Put it back, or`)));
      expect(out).not.toMatch(/systemctl (--user )?start|efore you start/);
      record(join(at.work, 'data'));
      expect(ladder(at).out).not.toContain('is missing');
    }
  });

  test('a user unit that is there is read as before, unless the system\'s serves in this install and the user\'s doesn\'t', async () => {
    const elsewhere = (await another()).dir;
    for (const [user, system, read] of [
      [{}, {}, 'user'],
      [{ runsIn: elsewhere }, NO_UNIT, 'user'],
      [{ active: 'inactive' }, { active: 'failed' }, 'user'],
      [{ active: 'inactive' }, { runsIn: elsewhere }, 'user'],
      [{ loadState: 'masked', active: 'inactive' }, { active: 'failed' }, 'user'],
      [{ runsIn: elsewhere }, { active: 'inactive' }, 'user'],
      [{ active: 'activating' }, { active: 'activating' }, 'user'],
      [{ active: 'inactive' }, {}, 'system'],
      [{ active: 'activating' }, {}, 'system'],
      [{ active: 'inactive', runsIn: elsewhere }, { active: 'inactive' }, 'user'],
      [{ runsIn: elsewhere }, {}, 'system'],
      [{ mainPid: '0' }, {}, 'system'],
      [{ mainPid: '0' }, { mainPid: '0' }, 'user'],
      [{ active: 'inactive' }, { mainPid: '0' }, 'user'],
    ] as Array<[Unit, Unit, 'user' | 'system']>) {
      const at = await install({ listens: true, journalOf: read === 'system' ? read : undefined, mainPidNow: '0' });
      systemctl(at, user, system);
      const { out } = ladder(at);
      expect(service(out)).toContain(`  ${read} unit  `);
      expect(out).toContain('400 prompt is too long');
    }
  });

  test('a system unit of the same name that runs elsewhere, or below this install, is named, but neither read nor signalled', async () => {
    const said = (dir: string) => `the system manager has one that is active, with the working directory ${dir}`;
    for (const below of [false, true]) {
      const at = await install({ listens: true });
      const other = await another(below ? at.work : undefined);
      const pid = String(other.host.process.pid);
      const theirs = { runsIn: other.dir, mainPid: pid, mainPidNow: pid };
      systemctl(at, { active: 'inactive' }, theirs);
      expect(foundIn(ladder(at).out)).toContainEqual(`service is inactive, but ${said(other.dir)}: make sure that no host runs ` +
        'or starts on this install\'s data directory before you start this one with systemctl --user start connectome-test.service');
      for (const [shown, user, where] of [[other.dir, '', other.dir], [`!${other.dir}`, '', other.dir], ['', '', '/'],
        ['~', '', '/root'], ['~', '0', '/root']] as const) {
        systemctl(at, NO_UNIT, { ...theirs, runsIn: shown, user });
        const asked = asks(at);
        const { out } = ladder(at);
        expect(foundIn(out)).toContainEqual('no connectome-test.service was found for this install: the user manager has none; ' +
          `${said(where)} — to check a host in another directory, give that directory as INSTALL_DIR and ` +
          'connectome-test.service as UNIT');
        expect(out).toContain('live gate dump: not asked: no connectome-test.service was found for this install');
        expect(out).not.toMatch(/systemctl (--user )?start|efore you start/);
        expect(asked().filter((line) => line.startsWith('journalctl'))).toEqual([]);
      }
      await settled(other.host);
      expect(signalled(other.host)).toBe(false);
    }
  }, 20_000);

  test('a system unit is only named where its working directory or INSTALL_DIR can\'t be resolved', async () => {
    const at = await install({ listens: true });
    const ember = join(at.work, 'ember');
    mkdirSync(join(ember, 'other', 'target'), { recursive: true });
    mkdirSync(join(ember, 'other', 'ember'));
    // Through the link, the path is the install inside ember. Once the link is broken, it only reads as ember.
    const link = join(at.work, 'missing');
    symlinkSync(join(ember, 'other', 'target'), link);
    const deployment = join(at.work, 'deployment');
    symlinkSync('missing/../ember', deployment);
    const checked = (installDir: string, runsIn: string) => {
      systemctl(at, NO_UNIT, { runsIn });
      const asked = asks(at);
      const { out } = ladder(at, [], {}, at.unit, { args: [installDir, at.unit] });
      expect(asked().filter((line) => line.startsWith('journalctl') || line.includes('--value'))).toEqual([]);
      expect(out).not.toMatch(/systemctl (--user )?start|efore you start/);
      rmSync(join(at.work, 'asked'));
      return foundIn(out);
    };
    const NAMED = 'no connectome-test.service was found for this install: the user manager has none; the system manager has one ' +
      'that is active, with the working directory ';
    const CHECK = ' — its logs and gate dump weren\'t asked for: check that INSTALL_DIR and the unit\'s working directory are ' +
      'there, and that this user may look at them';
    expect(checked(deployment, ember)).toContainEqual(expect.stringContaining(`${NAMED}${ember} — to check a host in another directory`));
    rmSync(link);
    for (const broken of [deployment, `${at.work}/missing/../ember`]) {
      expect(checked(broken, ember)).toContain(`${NAMED}${ember}, while INSTALL_DIR can't be resolved${CHECK}`);
      expect(checked(ember, broken)).toContain(`${NAMED}${broken}, which can't be resolved${CHECK}`);
    }
    // systemd starts a unit whose directory may be missing in / when it is.
    const gone = join(at.work, 'gone');
    expect(checked(gone, `!${gone}`)).toContain(`${NAMED}${gone}, which can't be resolved${CHECK}`);
    for (const user of ['no-such-user', '4242424242', '0_0']) { // systemd takes 0_0 for a name, and int() for root's id
      systemctl(at, NO_UNIT, { runsIn: '~', user });
      expect(foundIn(ladder(at).out)).toContain(`${NAMED}~${user}, which can't be resolved${CHECK}`);
    }
    await settled(at.host);
    expect(signalled(at.host)).toBe(false);
  }, 20_000);

  test('a system unit\'s working directory is read whole, with a line separator or a carriage return in its name', async () => {
    const at = await install({ listens: true });
    for (const [separator, shown] of [['\u2028', '\u2028'], ['\r', '\\r']]) {
      const sibling = `${at.work}${separator}copy`;
      mkdirSync(sibling);
      dirs.push(sibling);
      systemctl(at, NO_UNIT, { runsIn: sibling });
      const { out } = ladder(at);
      expect(foundIn(out)).toContainEqual(expect.stringContaining(`with the working directory ${at.work}${shown}copy — to check a host in another`));
    }
    await settled(at.host);
    expect(signalled(at.host)).toBe(false);
  });

  test('a path the output\'s encoding can\'t hold is escaped in the lines on the unit, the recorded data and the install', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const cp1252 = { PYTHONIOENCODING: 'cp1252' };
    const other = join(at.work, 'ж');
    mkdirSync(join(other, 'connectome-host'), { recursive: true });
    const record = (dir: string, dataDir: string) => writeFileSync(join(dir, 'connectome-host', 'install.json'), JSON.stringify({ v: 1, dataDir }));
    systemctl(at, NO_UNIT, { runsIn: other });
    const named = ladder(at, [], cp1252).out;
    expect(service(named)).toMatch(/with the working directory .*\/\\u0436$/);
    expect(foundIn(named)).toContainEqual(expect.stringMatching(/with the working directory .*\/\\u0436 . to check/));
    mkdirSync(join(at.work, 'connectome-host'));
    record(at.work, join(other, 'gone'));
    systemctl(at, { active: 'inactive' }, { runsIn: other });
    const missing = ladder(at, [], cp1252).out;
    expect(missing).toMatch(/\n +the system manager has one that is active, with the working directory .*\/\\u0436\n/);
    expect(foundIn(missing)).toContainEqual(expect.stringMatching(/^service is inactive, and .*\/\\u0436\/gone, the data directory that setup recorded, is missing/));
  });

  test('nor does the name of the current directory end the report, in its unit, its data or its log', async () => {
    const at = await install({ listens: true, unit: 'ж-agent.service' });
    const here = join(at.work, 'ж');
    // A log that is there and can't be read is named in the most lines.
    mkdirSync(join(here, 'logs', 'agent.log'), { recursive: true });
    mkdirSync(join(here, 'connectome-host'));
    writeFileSync(join(here, 'connectome-host', 'install.json'), JSON.stringify({ v: 1, dataDir: join(here, 'data') }));
    const bare = () => ladder(at, [], { PYTHONIOENCODING: 'cp1252', HOME: join(at.work, 'home') }, '', { args: [], cwd: here }).out;
    systemctl(at, { runsIn: here });
    const read = bare();
    await settled(at.host);
    expect(read).toMatch(/^connectome-doctor . .*\/\\u0436  \(\\u0436-agent\.service\)\n/);
    expect(read).toMatch(/\(stdout\/err -> .*\/\\u0436\/logs\/agent\.log\)/);
    expect(read).toMatch(/recent failures in .*\/\\u0436\/logs\/agent\.log: not known/);
    expect(read).toMatch(/SIGUSR2 sent, but .*\/\\u0436\/logs\/agent\.log can't be read/);
    expect(foundIn(read)).not.toEqual([]);
    rmSync(join(here, 'logs'), { recursive: true });
    systemctl(at, NO_UNIT, NO_UNIT);
    const missing = bare();
    expect(missing).toMatch(/\njournal {4}: wasn't read: no \\u0436-agent\.service was found for this install\n/);
    expect(missing).toMatch(/recent failures in \\u0436-agent\.service's journal: not known: it wasn't read \(no \\u0436-agent/);
    expect(missing).toContain('live gate dump: not asked: no \\u0436-agent.service was found');
    expect(foundIn(missing)).not.toEqual([]);
  }, 20_000);

  test('a system unit whose working directory is a link to the install\'s is the install\'s', async () => {
    const at = await install({ listens: true, journalOf: 'system', mainPidNow: '0' });
    symlinkSync(at.work, join(at.bins, 'link'));
    for (const runsIn of [join(at.bins, 'link'), `!${at.work}`]) {
      systemctl(at, NO_UNIT, { runsIn });
      expect(service(ladder(at).out)).toContain('active/running  system unit');
    }
  });

  test('a masked system unit is said to be masked, with no directory made up for it', async () => {
    const at = await install({ listens: true });
    systemctl(at, NO_UNIT, { loadState: 'masked', active: 'inactive', runsIn: '' });
    const { out } = ladder(at);
    expect(service(out)).toBe('service    : no connectome-test.service was found for this install: the user manager has none; the ' +
      'system manager has one that is inactive and masked, so where it runs isn\'t known');
    expect(out).not.toContain('to check a host in another directory');
  });

  test('a unit in neither is said to be in neither, with no state and no advice to start it', async () => {
    const at = await install({ listens: true });
    systemctl(at, NO_UNIT, NO_UNIT);
    const { out, status } = ladder(at);
    await settled(at.host);
    expect(service(out)).toBe('service    : no connectome-test.service was found for this install: the user manager has none; the system manager has none');
    expect(foundIn(out)).toContainEqual(expect.stringMatching(/^no connectome-test\.service was found for this install: .* — give the host's unit as UNIT, after INSTALL_DIR/));
    expect(out).not.toContain('start it');
    expect(out).not.toContain('inactive');
    expect(signalled(at.host)).toBe(false);
    expect(status).toBe(1);
  });

  test('a user unit whose file is gone is still read, running or failed, but not advised to be started', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    systemctl(at, { loadState: 'not-found' });
    expect(service(ladder(at).out)).toContain('active/running  user unit');
    systemctl(at, { loadState: 'not-found', active: 'failed' });
    const { out } = ladder(at);
    expect(out).toContain('400 prompt is too long');
    expect(foundIn(out)).toContainEqual('service is failed (automatic restart requests so far: 0), and its unit is not-found, so it can\'t be started as it is: ' +
      'see systemctl --user status connectome-test.service');
  });

  test('a masked unit, and one that is changing state, get no advice to start them', async () => {
    const at = await install({ listens: true });
    systemctl(at, { loadState: 'masked', active: 'inactive' });
    const masked = ladder(at).out;
    expect(masked).toContain('service is inactive, and its unit is masked, so it can\'t be started as it is');
    expect(masked).not.toContain('start it');
    for (const active of ['activating', 'deactivating']) {
      systemctl(at, NO_UNIT, { active });
      const { out } = ladder(at);
      expect(foundIn(out)).toContainEqual(expect.stringContaining(`service is ${active}: systemd is changing its state, so run this check again`));
      expect(out).not.toContain('start it');
    }
  });

  test('while another host can\'t be ruled out, a stopped user unit is advised to be started only once that is checked', async () => {
    const at = await install({ listens: true });
    const cant = 'can\'t be asked (Failed to connect to bus)';
    for (const [system, why] of [
      [{ showFails: true }, cant],
      [{ active: 'failed' }, `has one that is failed, with the working directory ${at.work}`],
    ] as Array<[Unit, string]>) {
      systemctl(at, { active: 'inactive' }, system);
      const { out } = ladder(at);
      expect(foundIn(out)).toContainEqual(`service is inactive, but the system manager ${why}: make sure that no ` +
        'host runs or starts on this install\'s data directory before you start this one with systemctl --user start connectome-test.service');
      expect(out).not.toContain('start it');
    }
  });

  test('a manager that can\'t be asked is said, whether or not the other has the unit', async () => {
    const at = await install({ listens: true, journalOf: 'system', mainPidNow: '0' });
    systemctl(at, { showFails: true }, {});
    const found = ladder(at).out;
    expect(service(found)).toContain('active/running  system unit');
    expect(found).toContain('the user manager can\'t be asked (Failed to connect to bus)');
    for (const [user, why] of [[{ showFails: true }, 'Failed to connect to bus'], [{ noState: true }, 'it gave no state']] as const) {
      systemctl(at, user);
      const { out } = ladder(at);
      expect(foundIn(out)).toContainEqual(expect.stringContaining('connectome-test.service\'s state isn\'t known: the user manager ' +
        `can't be asked (${why}); the system manager has none — run this script where each manager answers`));
      expect(out).not.toContain('was found for this install');
      expect(out).not.toContain('start it');
    }
  });

  test('a system journal this user may not read is said, not taken as one with no entries', async () => {
    const at = await install({ listens: true });
    systemctl(at, NO_UNIT, {});
    // As journalctl answers a user outside the systemd-journal group: no lines and exit 0, or with --system, exit 1.
    const why = 'No journal files were opened due to insufficient permissions.';
    bin(at.bins, 'journalctl', `case "$*" in *--system*) echo "${why}" >&2; exit 1 ;; esac`);
    const { out } = ladder(at);
    await settled(at.host);
    expect(out).toContain(`\njournal    : can't be read: ${why}\n`);
    expect(foundIn(out)).toContainEqual(expect.stringContaining(`journal can't be read (${why})`));
    expect(out).toContain(`SIGUSR2 sent, but connectome-test.service's journal can't be read (${why})`);
    expect(out).not.toContain('last entry never');
    expect(out).not.toContain('none found');
    expect(out).not.toContain('no [diagnostics] line was seen');
    // Nor one whose last entry that this user may read is from before the unit's start.
    bin(at.bins, 'journalctl', `case "$*" in *--system*) echo "${why}" >&2; exit 1 ;; *short-unix) echo "${at.started - 60}.000000 host bun[1]: old" ;; esac`);
    systemctl(at, NO_UNIT, { mainPidNow: '0' });
    expect(ladder(at).out).toContain(`\njournal    : can't be read: ${why}\n`);
  }, 20_000);

  test('a gate dump that the user can read is shown, though not the rest of the system journal', async () => {
    const at = await install({ listens: true });
    systemctl(at, NO_UNIT, {});
    // The user's own service: its entries are in the user's journal, here none since its start, and --system fails.
    const polled = join(at.work, 'polled');
    bin(at.bins, 'journalctl', `case "$*" in *--system*) echo 'insufficient permissions' >&2; exit 1 ;; ` +
      `*"-o cat"*) if [ -e ${polled} ]; then echo '[diagnostics] {"later":1}'; fi; : > ${polled} ;; esac`);
    const { out } = ladder(at);
    await settled(at.host);
    expect(out).toContain('live gate dump (SIGUSR2): {"later":1}');
    expect(foundIn(out)).toContainEqual(expect.stringMatching(/journal can't be read \(insufficient permissions\), so its failures and deliveries aren't shown$/));
  });

  test('a system journal that is only empty isn\'t called unreadable', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    systemctl(at, NO_UNIT, {});
    bin(at.bins, 'journalctl', 'case "$*" in *" -g "*) exit 1 ;; esac');
    const asked = asks(at);
    expect(ladder(at).out).toMatch(/^journal    : last entry never$/m);
    expect(asked().filter((line) => line.startsWith('journalctl')).slice(0, 2)).toEqual([
      'journalctl -u connectome-test.service -q --no-pager -n 1 -o short-unix',
      'journalctl --system -u connectome-test.service -q --no-pager -n 1',
    ]);
  });
});

describe.skipIf(ladderUnrunnable)('the ladder with no INSTALL_DIR (#704)', () => {
  const bare = (at: Install, cwd: string, extra: string[] = []) =>
    ladder(at, extra, { HOME: join(at.work, 'home') }, '', { args: [], cwd });
  const USAGE = /^connectome-doctor: name the install to check: .*\nusage: connectome-doctor \[--data-dir DIR\] \[INSTALL_DIR\] \[UNIT\]\n$/;
  const setUp = (at: Install, name: string, record: unknown): string => {
    const dir = join(at.work, name);
    mkdirSync(join(dir, 'connectome-host'), { recursive: true });
    writeFileSync(join(dir, 'connectome-host', 'install.json'), JSON.stringify(record));
    return dir;
  };

  test('reads ~/mythos-cm where that is there, wherever it runs from', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    mkdirSync(join(at.work, 'home', 'mythos-cm'), { recursive: true });
    writeFileSync(join(at.work, 'package.json'), '{"name":"@animalabs/connectome-host"}');
    expect(bare(at, at.work).out).toContain(`connectome-doctor — ${join(at.work, 'home', 'mythos-cm')}  (mythos-agent.service)`);
  });

  test('without it, reads a checkout in the current directory, and otherwise stops with the usage, --data-dir or not', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const none = (cwd: string, extra?: string[]) => {
      const { out, status } = bare(at, cwd, extra);
      expect(out).toMatch(USAGE);
      expect(status).toBe(2);
    };
    none(at.work);
    none(at.work, ['--data-dir', join(at.work, 'data')]);
    for (const other of ['{"name":"another"}', '{}', '[]', '{', '['.repeat(200_000)]) {
      writeFileSync(join(at.work, 'package.json'), other);
      none(at.work);
    }
    for (const record of [{}, { dataDir: 'data' }, { dataDir: '/a\0b' }, { dataDir: '/\ud800' }, []]) none(setUp(at, 'unread', record));
    writeFileSync(join(at.work, 'package.json'), '{"name":"@animalabs/connectome-host"}');
    expect(bare(at, at.work).out).toContain(`connectome-doctor — ${at.work}  (`);
  });

  test('without it, reads an install in the current directory: its unit, and the data directory that setup recorded', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const moved = join(at.work, 'moved');
    mkdirSync(moved);
    const dir = setUp(at, 'Installed_2', { v: 1, dataDir: moved, extraState: [] });
    const { out } = bare(at, dir);
    expect(out).toContain(`connectome-doctor — ${dir}  (connectome-installed-2.service)`);
    expect(out).toContain(`the data directory, ${moved}`);
    expect(bare(at, dir, ['--data-dir', join(at.work, 'data')]).out).toContain(`the data directory, ${join(at.work, 'data')}`);
    expect(bare(at, setUp(at, '···', { v: 1, dataDir: moved, extraState: [] })).out).not.toContain('connectome-.service');
  });

  test('without it, finds the system unit of the install in the current directory by its name, and reads and signals that one', async () => {
    const at = await install({ listens: true, journalOf: 'system', unit: 'connectome-ember.service' });
    const dir = setUp(at, 'ember', { v: 1, dataDir: join(at.work, 'data'), extraState: [] });
    systemctl(at, NO_UNIT, { runsIn: dir });
    const { out } = bare(at, dir);
    await settled(at.host);
    expect(out).toContain(`active/running  system unit  pid=${at.host.process.pid} `);
    expect(out).toContain('400 prompt is too long');
    expect(out).toContain('live gate dump (SIGUSR2): {"activeStreams":[]');
    expect(bare(at, setUp(at, 'other', { v: 1, dataDir: join(at.work, 'data'), extraState: [] })).out)
      .toContain('no connectome-other.service was found for this install');
  });

  test('stops with the usage in a directory whose name isn\'t UTF-8', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'package.json'), '{"name":"@animalabs/connectome-host"}');
    const ran = spawnSync('sh', ['-c', `d="$(printf 'b\\377d')"; mkdir "$d" && cp package.json "$d" && cd "$d" && exec python3 ${LADDER}`], {
      cwd: at.work, encoding: 'utf-8',
      env: { ...process.env, HOME: join(at.work, 'home'), PATH: `${at.bins}:${process.env.PATH}` },
    });
    expect(ran.stderr).toMatch(USAGE);
    expect(ran.status).toBe(2);
  });

  test('a user unit of the name worked out there, but of another install, is neither read nor signalled', async () => {
    const at = await install({ listens: true, unit: 'connectome-ember.service' });
    const dir = setUp(at, 'ember', { v: 1, dataDir: join(at.work, 'data'), extraState: [] });
    mkdirSync(join(at.work, 'other', 'ember'), { recursive: true });
    systemctl(at, { runsIn: join(at.work, 'other', 'ember') });
    const { out } = bare(at, dir);
    expect(out).toContain(`the user manager has one that is active, with the working directory ${join(at.work, 'other', 'ember')}; the system manager has none`);
    systemctl(at, { loadState: 'masked', active: 'inactive', runsIn: '' });
    expect(bare(at, dir).out).toContain('the user manager has one that is inactive and masked, so where it runs isn\'t known; the system manager has none — give');
    await settled(at.host);
    expect(signalled(at.host)).toBe(false);
  });
});

describe.skipIf(ladderUnrunnable)('the ladder\'s recent start', () => {
  const recent = /service started only .* recent restart\/crash\?/;

  test('a start in the last five minutes is called recent, and an older one isn\'t', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    expect(ladder(at).out).toMatch(recent);
    at.started = at.now - 600;
    systemctl(at);
    expect(ladder(at).out).not.toMatch(recent);
  });

  test('a unit with no start time still gets the whole ladder', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    systemctl(at, { neverStarted: true });
    const { out } = ladder(at);
    expect(out).not.toMatch(recent);
    expect(out).toMatch(/^=== (findings|no obvious problems)/m);
    expect(out).toMatch(/· routeSpeech delivery +can't be seen here: no main start time, so the delivery history wasn't searched$/m);
  });

  test('a unit with no start time leaves its journal\'s failures not known, since no search ran, not none found', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    systemctl(at, { neverStarted: true });
    const { out } = ladder(at);
    expect(out).toContain('recent failures in connectome-test.service\'s journal: not known: it wasn\'t searched (the unit\'s ' +
      'start time isn\'t known)');
    expect(out).toContain('connectome-test.service\'s journal wasn\'t searched (the unit\'s start time isn\'t known), so its ' +
      'failures and deliveries aren\'t shown');
    expect(out).not.toContain('none found');
    expect(out).not.toContain('its search by pattern failed');
  });
});

describe.skipIf(ladderUnrunnable)('the ladder\'s inference stage', () => {
  const row = (s: number, kind: string, stop = 'end_turn') =>
    JSON.stringify({ timestamp: new Date(s * 1000).toISOString(), kind, rawResponse: { stop_reason: stop } });
  const STARTED = 'llm-calls.2026-11-12T11-02-38-066Z.jsonl';

  test('with only calls that aren\'t a turn\'s since the host last started, it says so, counting them', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'data', STARTED),
      [row(at.now - 9, 'complete'), row(at.now - 8, 'complete', 'max_tokens'), row(at.now - 7, 'keepalive')].join('\n') + '\n');
    const { out } = ladder(at);
    expect(out).toMatch(/x inference \(llm call\) +--:--:-- +\( *never\) +no turn's model call since the host last started at 11-12 11:02:38: 2 other model call\(s\), 1 keepalive poke\(s\)$/m);
    expect(out).not.toContain('stop=');
  });

  test('a call logged with only its response\'s summary, as the Bedrock logger writes it, gives that stop reason', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'data', STARTED), `${JSON.stringify({
      timestamp: new Date((at.now - 5) * 1000).toISOString(), kind: 'stream', response: { stopReason: 'refusal' } })}\n`);
    const { out } = ladder(at);
    expect(out).toMatch(/inference \(llm call\) .* stop=refusal$/m);
    expect(out).toContain('last model response was a REFUSAL');
  });

  test('a streamed call is the stage, though calls that aren\'t streamed came after it', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'data', STARTED),
      [row(at.now - 30, 'stream'), row(at.now - 5, 'complete', 'max_tokens')].join('\n') + '\n');
    const { out } = ladder(at);
    expect(out).toMatch(new RegExp(`o inference \\(llm call\\) +${stamp(at.now - 30)} .* stop=end_turn$`, 'm'));
    expect(out).not.toContain('stop=max_tokens');
  });

  test('with a call log over 30 MB whose last 30 MB hold no turn\'s call, it says so of the last 30 MB, not of the start', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'data', STARTED), `${row(at.now - 60, 'stream')}\n${'x'.repeat(30_000_100)}\n${row(at.now - 5, 'complete')}\n`);
    const { out } = ladder(at);
    expect(out).toContain("no turn's model call in the last 30 MB of the call log since the host last started at 11-12 11:02:38: " +
      '1 other model call(s)');
  });

  test('with a row that can\'t be read and no turn\'s call, it says no readable turn\'s call, not that there was none', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'data', STARTED), `${row(at.now - 9, 'complete')}\n{"timestamp": not json\n${row(at.now - 5, 'complete')}\n`);
    const { out } = ladder(at);
    expect(out).toContain("no readable turn's model call since the host last started at 11-12 11:02:38: 2 other model call(s)");
    expect(out).not.toContain("no turn's model call");
  });

  test('with an incomplete last row and no turn\'s call, it says no readable turn\'s call, since that row may be a turn\'s', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'data', STARTED), `${row(at.now - 9, 'complete')}\n{"timestamp":"${new Date((at.now - 4) * 1000).toISOString()}","kind":"str`);
    const { out } = ladder(at);
    expect(out).toContain("no readable turn's model call since the host last started at 11-12 11:02:38: 1 other model call(s)");
    expect(out).not.toContain("no turn's model call");
  });
});

describe.skipIf(ladderUnrunnable)('the ladder\'s data directory', () => {
  test('--data-dir reads the data directory it names, not INSTALL_DIR/data', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const data = mkdtempSync(join(tmpdir(), 'chost-ladder-data-'));
    dirs.push(data);
    rmSync(join(at.work, 'data'), { recursive: true });
    const row = { timestamp: new Date().toISOString(), kind: 'stream', rawResponse: { stop_reason: 'end_turn' } };
    writeFileSync(join(data, 'llm-calls.2026-10-27T00-00-00.jsonl'), `${JSON.stringify(row)}\n`);
    const { out } = ladder(at, ['--data-dir', data]);
    expect(out).toContain('stop=end_turn');
  });

  test('--data-dir with no directory after it stops with a usage line, rather than reading INSTALL_DIR/data', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    for (const args of [[at.work, 'connectome-test.service', '--data-dir'], ['--data-dir', '', at.work, 'connectome-test.service']]) {
      const ran = spawnSync('python3', [LADDER, ...args], {
        encoding: 'utf-8', env: { ...process.env, PATH: `${at.bins}:${process.env.PATH}` }, timeout: 30_000,
      });
      expect(ran.stderr).toContain('connectome-doctor: --data-dir needs a directory after it');
      expect(ran.stdout).not.toContain('pipeline ladder');
      expect(ran.status).toBe(2);
    }
  });

  test('a model call that answered with no stop reason in its record says it answered, not stop=None, and one that failed says only its error', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const answered = { timestamp: new Date().toISOString(), kind: 'stream', rawResponse: { status: 'completed' } };
    writeFileSync(join(at.work, 'data', 'llm-calls.2026-10-27T00-00-00.jsonl'), `${JSON.stringify(answered)}\n`);
    const ok = ladder(at).out;
    expect(ok).toMatch(/o inference \(llm call\) .* answered$/m);
    expect(ok).not.toContain('stop=None');
    const failed = { timestamp: new Date().toISOString(), kind: 'stream', type: 'error', error: 'overloaded' };
    writeFileSync(join(at.work, 'data', 'llm-calls.2026-10-27T00-00-00.jsonl'), `${JSON.stringify(failed)}\n`);
    const bad = ladder(at).out;
    expect(bad).toMatch(/inference \(llm call\) .* err=overloaded/);
    expect(bad).not.toContain('stop=None');
  });

  test('with no data directory, the ingest and inference stages can\'t be seen, naming it', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    rmSync(join(at.work, 'data'), { recursive: true });
    const { out } = ladder(at);
    const data = join(at.work, 'data');
    expect(out).toContain(`· chronicle ingest (+gate)   can't be seen here: there's no data directory at ${data}`);
    expect(out).toContain(`· inference (llm call)       can't be seen here: there's no data directory at ${data}`);
    expect(out).not.toMatch(/(chronicle ingest|inference \(llm call\)) .*never/);
    expect(out).toContain('run this script with --data-dir DIR');
  });

  test('a data directory that isn\'t there is a finding, not a crash', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    rmSync(join(at.work, 'data'), { recursive: true });
    const { out, status } = ladder(at);
    expect(out).not.toContain('Traceback');
    expect(out).toMatch(/=== findings ===[\s\S]*there's no data directory at .*--data-dir/);
    expect(status).toBe(1);
  });

  test.skipIf(process.getuid?.() === 0)('a data directory that can\'t be looked at is said to be so, not to be missing', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const locked = join(at.work, 'locked');
    const data = join(locked, 'data');
    mkdirSync(data, { recursive: true });
    chmodSync(locked, 0o000);
    try {
      const { out } = ladder(at, ['--data-dir', data]);
      expect(out).toContain(`· inference (llm call)       can't be seen here: the data directory at ${data} can't be looked at (Permission denied)`);
      expect(out).toContain(`· discord event seen         can't be seen here: the data directory at ${data} can't be looked at (Permission denied)`);
      expect(out).not.toContain('debug log isn\'t at');
      expect(out).toContain(`the data directory at ${data} can't be looked at (Permission denied), so the discord, mcpl, chronicle and inference stages read nothing`);
      expect(out).not.toContain('there\'s no data directory');
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test('a data directory that\'s a file is said to be so, not to be missing', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const file = join(at.work, 'data-file');
    writeFileSync(file, '');
    const { out } = ladder(at, ['--data-dir', file]);
    expect(out).toContain(`· chronicle ingest (+gate)   can't be seen here: ${file}, the data directory, isn't a directory`);
    expect(out).not.toContain('there\'s no data directory');
  });

  test('the ingest stage reads the active session\'s records, as sessions.json names it, not another session\'s', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const record = (room: string, at_s: number) => {
      const payload = [...Buffer.from(JSON.stringify({ triggered: true, channelName: room, participant: 'ann' }))].join(',');
      return `{"record_id":1,"global_sequence":1,"state_id":"messages","data":[${payload}],"timestamp":${at_s * 1_000_000}}\n`;
    };
    const sessions = join(at.work, 'data', 'sessions');
    for (const id of ['s-a', 's-b', 's-c', 's-d', 's-e', 's-f', 's-g', 's-h', 's-active']) {
      mkdirSync(join(sessions, id), { recursive: true });
      const file = join(sessions, id, 'records.log');
      writeFileSync(file, record(id === 's-active' ? 'active-room' : 'other-room', at.now - 40));
      const when = id === 's-active' ? at.now - 3_600 : at.now - 30;
      utimesSync(file, when, when);
    }
    writeFileSync(join(at.work, 'data', 'sessions.json'), JSON.stringify({ activeSessionId: 's-active', sessions: {} }));
    const { out } = ladder(at);
    expect(out).toMatch(/chronicle ingest \(\+gate\) .*#active-room/);
    expect(out).not.toContain('#other-room');
  });

  test('an index naming no session leaves the active one not known, a session with no store is never, and one whose store has no records.log, or session data that can\'t be read, is not known; none takes another session\'s records', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const payload = [...Buffer.from(JSON.stringify({ triggered: true, channelName: 'other-room', participant: 'ann' }))].join(',');
    mkdirSync(join(at.work, 'data', 'sessions', 's-other'), { recursive: true });
    writeFileSync(join(at.work, 'data', 'sessions', 's-other', 'records.log'),
      `{"record_id":1,"global_sequence":1,"state_id":"messages","data":[${payload}],"timestamp":${(at.now - 40) * 1_000_000}}\n`);
    const index = join(at.work, 'data', 'sessions.json');
    writeFileSync(index, JSON.stringify({ activeSessionId: 's-gone', sessions: {} }));
    const named = ladder(at).out;
    expect(named).toMatch(/chronicle ingest \(\+gate\) .*\(\s*never\).*the active session, s-gone, has no records\.log/);
    expect(named).not.toContain('#other-room');
    for (const activeSessionId of [null, '', 42]) {
      writeFileSync(index, JSON.stringify({ activeSessionId, sessions: {} }));
      const none = ladder(at).out;
      expect(none).toMatch(/· chronicle ingest \(\+gate\) +can't be seen here: .*sessions\.json names no active session, which no start of the host leaves, so which session is active isn't known/);
      expect(none).not.toContain('#other-room');
    }
    mkdirSync(join(at.work, 'data', 'sessions', 's-bare'));
    writeFileSync(index, JSON.stringify({ activeSessionId: 's-bare', sessions: {} }));
    const bare = ladder(at).out;
    expect(bare).toMatch(/· chronicle ingest \(\+gate\) +can't be seen here: .*the active session's store, \S*sessions\/s-bare, is there without a records\.log, so what was ingested isn't known/);
    expect(bare).not.toContain('#other-room');
    writeFileSync(index, '{ not json');
    const unread = ladder(at).out;
    expect(unread).toMatch(/· chronicle ingest \(\+gate\) +can't be seen here: .*sessions\.json can't be read as the host's session index \(Expecting property name/);
    expect(unread).not.toContain('#other-room');
    writeFileSync(index, '[]');
    const listed = ladder(at).out;
    expect(listed).toMatch(/· chronicle ingest \(\+gate\) +can't be seen here: .*sessions\.json can't be read as the host's session index \(it isn't a JSON object\)/);
    expect(listed).not.toContain('#other-room');
    mkdirSync(join(at.work, 'data', 'sessions', 's-dir', 'records.log'), { recursive: true });
    writeFileSync(index, JSON.stringify({ activeSessionId: 's-dir', sessions: {} }));
    const records = ladder(at).out;
    expect(records).toMatch(/· chronicle ingest \(\+gate\) +can't be seen here: .*s-dir\/records\.log can't be read \(Is a directory\)/);
    expect(records).not.toContain('#other-room');
    mkdirSync(join(at.work, 'data', 'sessions', 's-loop'));
    symlinkSync('records.log', join(at.work, 'data', 'sessions', 's-loop', 'records.log'));
    writeFileSync(index, JSON.stringify({ activeSessionId: 's-loop', sessions: {} }));
    const loop = ladder(at).out;
    expect(loop).toMatch(/· chronicle ingest \(\+gate\) +can't be seen here: .*s-loop\/records\.log can't be read \(Too many levels of symbolic links\)/);
    expect(loop).not.toContain('#other-room');
  });

  test('with no index, a sessions directory that can\'t be listed is said, not taken as one with no records', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const fresh = ladder(at).out;
    expect(fresh).toMatch(/chronicle ingest \(\+gate\) .*\(\s*never\)/);
    expect(fresh).not.toMatch(/chronicle ingest \(\+gate\) +can't be seen here/);
    mkdirSync(join(at.work, 'data', 'sessions'));
    const empty = ladder(at).out;
    expect(empty).toMatch(/chronicle ingest \(\+gate\) .*\(\s*never\)/);
    expect(empty).not.toMatch(/chronicle ingest \(\+gate\) +can't be seen here/);
    rmSync(join(at.work, 'data', 'sessions'), { recursive: true });
    writeFileSync(join(at.work, 'data', 'sessions'), 'not a directory');
    const { out } = ladder(at);
    expect(out).toMatch(/· chronicle ingest \(\+gate\) +can't be seen here: .*sessions can't be listed \(Not a directory\)/);
  });

  test('a records.log with content and no message record the ladder reads leaves the ingest stage not known, naming what it read; only an empty one is never', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const session = join(at.work, 'data', 'sessions', 's-active');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(at.work, 'data', 'sessions.json'), JSON.stringify({ activeSessionId: 's-active', sessions: {} }));
    const log = join(session, 'records.log');
    const unknown = /· chronicle ingest \(\+gate\) +can't be seen here: the last 8 MB of \S+records\.log hold no message record in the JSON-lines form this ladder reads$/m;
    const record = (n: number, state: string, s = at.now - 900) => JSON.stringify({ record_id: n, global_sequence: n,
      state_id: state, data: [], timestamp: s * 1_000_000 });
    const filler = Array.from({ length: 90_000 }, (_, n) => record(n + 2, 'other-state')).join('\n');
    for (const content of [
      Buffer.concat([Buffer.from('REC\0\x01\0\x02'), Buffer.from([0xa8]), Buffer.from('state_id'), Buffer.from([0xa8]),
        Buffer.from('messages'), Buffer.from('{"participant":"user"}')]),
      Buffer.concat([Buffer.from('REC\0'), Buffer.from('{"record_id":1}'), Buffer.from([0xa8, 0x01])]),
      Buffer.alloc(8_100_000, 0xa8),
      Buffer.concat([Buffer.from([0xa8, 0x01, 0x0a]), Buffer.from('{"record_id":1,'), Buffer.from([0xa8, 0x0a])]),
      `${record(1, 'messages')}\n${filler}\n`,
      `${record(1, 'other')}\n`,
    ]) {
      writeFileSync(log, content);
      const { out } = ladder(at);
      expect(out).toMatch(unknown);
      expect(out).not.toMatch(/chronicle ingest \(\+gate\) .*never/);
    }
    writeFileSync(log, `${filler}\n${record(1, 'messages', at.now - 60)}\n`);
    expect(ladder(at).out).toMatch(/o chronicle ingest \(\+gate\) .*\( *\d+s ago\)/);
    writeFileSync(log, '');
    expect(ladder(at).out).toMatch(/x chronicle ingest \(\+gate\) .*never/);
  });

  test('with no session index, sessions on disk leave the active one not known, and no session\'s records are read', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const payload = [...Buffer.from(JSON.stringify({ triggered: true, channelName: 'some-room', participant: 'ann' }))].join(',');
    mkdirSync(join(at.work, 'data', 'sessions', 's-a'), { recursive: true });
    writeFileSync(join(at.work, 'data', 'sessions', 's-a', 'records.log'),
      `{"record_id":1,"global_sequence":1,"state_id":"messages","data":[${payload}],"timestamp":${(at.now - 40) * 1_000_000}}\n`);
    const { out } = ladder(at);
    expect(out).toMatch(/· chronicle ingest \(\+gate\) +can't be seen here: .*no sessions\.json names the active session/);
    expect(out).not.toContain('#some-room');
  });

  test('the last Discord drop discord-mcpl logged in the last hour is shown with its reason, on the forward stage', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const log = join(at.work, 'data', 'discord-mcpl-debug.log');
    writeFileSync(log, [
      `${iso(at.now - 50)} handleDiscordMessage:enter {"channelName":"general","contentPreview":"hello"}`,
      `${iso(at.now - 48)} handleDiscordMessage:drop {"reason":"bot message"}`,
      `${iso(at.now - 45)} handleDiscordMessage:drop {"reason":"channel not in scope"}`,
      '',
    ].join('\n'));
    const { out } = ladder(at);
    expect(out).toMatch(/mcpl forward to host .*last drop .*: channel not in scope/);
    expect(out).not.toContain('bot message');
    writeFileSync(log, [
      `${iso(at.now - 50)} handleDiscordMessage:enter {"channelName":"general","contentPreview":"hello"}`,
      `${iso(at.now - 3_700)} handleDiscordMessage:drop {"reason":"channel not in scope"}`,
      '',
    ].join('\n'));
    expect(ladder(at).out).not.toContain('last drop');
  });

  test('with no discord-mcpl debug log where it reads one, both Discord stages are not known, with why, and not never', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const { out } = ladder(at);
    const log = join(at.work, 'data', 'discord-mcpl-debug.log');
    expect(out).toMatch(/· discord event seen +can't be seen here: discord-mcpl's debug log isn't at (\S+), and it writes one only when DISCORD_MCPL_DEBUG_LOG names it$/m);
    expect(out.match(/debug log isn't at (\S+),/)?.[1]).toBe(log);
    expect(out).toMatch(/· mcpl forward to host +can't be seen here: it's read from the same debug log$/m);
    expect(out).not.toMatch(/(discord event seen|mcpl forward to host) .*never/);
    expect(out).not.toContain('In a channel the resident');
  });

  test('a debug log that can\'t be read leaves both Discord stages not known, with why, not never', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    mkdirSync(join(at.work, 'data', 'discord-mcpl-debug.log'));
    const { out } = ladder(at);
    expect(out).toMatch(/· discord event seen +can't be seen here: discord-mcpl's debug log at \S+ can't be read \(.+\)$/m);
    expect(out).toMatch(/· mcpl forward to host +can't be seen here: it's read from the same debug log$/m);
  });

  test('with nothing found, the summary names the stages the ladder couldn\'t see, not that the pipeline looks alive', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'),
      `${at.now - 10}.000000 host bun[1]: [routeSpeech] discord:1/2: routed 12 chars -> discord:1/2 (server=discord, delivered=true)\n`);
    at.started = at.now - 600;
    systemctl(at);
    const { out } = ladder(at);
    expect(out).toMatch(/^=== no obvious problems in what it could see; not known: (.+, )?discord event seen, mcpl forward to host(, .+)? ===$/m);
    expect(out).not.toContain('pipeline looks alive');
  });

  test('a last drop for a channel that isn\'t open shows discord-mcpl\'s own reason on the forward stage', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const iso = (s: number) => new Date(s * 1000).toISOString();
    writeFileSync(join(at.work, 'data', 'discord-mcpl-debug.log'), [
      `${iso(at.now - 50)} handleDiscordMessage:enter {"channelName":"bloop","contentPreview":"hi"}`,
      `${iso(at.now - 49)} handleDiscordMessage:drop {"reason":"ambient-not-subscribed","channelId":"2","channelName":"bloop","tracked":false}`,
      '',
    ].join('\n'));
    const { out } = ladder(at);
    expect(out).toMatch(/o discord event seen .*#bloop: hi/);
    expect(out).toMatch(/mcpl forward to host .*last drop .*: ambient-not-subscribed$/m);
    expect(out).not.toContain('isn\'t open to it');
  });

  test('the forward stage shows the last message passed on to the host', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const iso = (s: number) => new Date(s * 1000).toISOString();
    writeFileSync(join(at.work, 'data', 'discord-mcpl-debug.log'), [
      `${iso(at.now - 50)} handleDiscordMessage:enter {"channelName":"bloop","contentPreview":"hi"}`,
      `${iso(at.now - 49)} handleDiscordMessage:forwarding {"via":"push/event"}`,
      '',
    ].join('\n'));
    const { out } = ladder(at);
    expect(out).toMatch(new RegExp(`o mcpl forward to host +${stamp(at.now - 49)} .*push/event`));
  });

  test('the last message discord-mcpl\'s filters refused within the hour is shown on the first stage, with its reason, leaving out the bot\'s own', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const log = join(at.work, 'data', 'discord-mcpl-debug.log');
    const drop = (s: number, reason: string) =>
      `${iso(s)} gateway:message-create-drop {"msgId":"9","guildId":"1","channelId":"7","authorId":"5","reason":"${reason}"}`;
    for (const reason of ['channel-not-allowed', 'guild-not-allowed', 'dm-user-not-allowed']) {
      writeFileSync(log, `${drop(at.now - 40, reason)}\n${drop(at.now - 30, 'self-authored')}\n`);
      expect(ladder(at).out).toMatch(new RegExp(`x discord event seen .*never.*last filter drop .*: ${reason}$`, 'm'));
    }
    writeFileSync(log, `${drop(at.now - 3_700, 'channel-not-allowed')}\n`);
    expect(ladder(at).out).not.toContain('last filter drop');
  });
});

describe.skipIf(ladderUnrunnable)('what the ladder cuts', () => {
  const longFields = async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'logs', 'failures.log'), `${JSON.stringify({ reason: `Error: ${'y'.repeat(200)}FAIL-TAIL-END` })}\n`);
    writeFileSync(join(at.work, 'data', 'discord-mcpl-debug.log'),
      `${new Date(at.now * 1000).toISOString()} handleDiscordMessage:enter {"channelName":"general","contentPreview":"${'p'.repeat(60)}PREVIEW-TAIL-END"}\n`);
    writeFileSync(join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl'), `${JSON.stringify({
      timestamp: new Date(at.now * 1000).toISOString(), kind: 'stream', type: 'error', error: { message: `${'z'.repeat(100)}ERR-TAIL-END` } })}\n`);
    return at;
  };

  test('run alone, it cuts a message\'s preview at 40 characters with "…", a model call\'s error at 80 and a failure line at 150', async () => {
    const { out } = ladder(await longFields());
    expect(out).toMatch(/discord event seen .*#general: p{40}…/);
    expect(out).toMatch(/err=z{80}(?!z)/);
    expect(out).toContain(`{"reason":"Error: ${'y'.repeat(132)}`);
    for (const end of ['PREVIEW-TAIL-END', 'ERR-TAIL-END', 'FAIL-TAIL-END', 'y'.repeat(133)]) expect(out).not.toContain(end);
  });

  test('a line a file\'s tail read cuts through is dropped whole, so no part of a value in it shows', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const secret = 'Zq9-STRADDLE-SECRET-41';
    const first = `${'x'.repeat(100)}${secret} tail\n`;
    const cut = Buffer.byteLength(first) - (100 + 10);
    writeFileSync(join(at.work, 'logs', 'failures.log'), `${first}${'y'.repeat(400_000 - cut - 1)}\n`);
    const { out } = ladder(at);
    expect(out).toContain('yyyy');
    expect(out).not.toContain(secret.slice(10));
  });
});

describe.skipIf(ladderUnrunnable)('what the ladder can\'t see, and the resident\'s own sleep', () => {
  test('what the ladder can\'t see is a finding', async () => {
    const at = await install({ listens: true, journalFails: 'Failed to open the journal: Permission denied', mainPidNow: '0' });
    const { out } = ladder(at);
    expect(foundIn(out)).toContainEqual(expect.stringMatching(/journal can't be read/));
  });

  test('the resident\'s own sleep is a finding, and a turn in flight withdraws the no-turn finding', async () => {
    const at = await install({ listens: true, dumpsTo: 'host.err' });
    const file = join(at.work, 'host.err');
    writeFileSync(file, '');
    systemctl(at, { text: `[Service]\nStandardError=append:${file}\n` });
    const session = join(at.work, 'data', 'sessions', 's-active');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(at.work, 'data', 'sessions.json'), JSON.stringify({ activeSessionId: 's-active', sessions: {} }));
    const payload = [...Buffer.from(JSON.stringify({ triggered: true, channelName: 'room', participant: 'ann' }))].join(',');
    writeFileSync(join(session, 'records.log'),
      `{"record_id":1,"global_sequence":1,"state_id":"messages","data":[${payload}],"timestamp":${(at.now - 600) * 1_000_000}}\n`);
    const quiet = foundIn(ladder(at).out);
    await settled(at.host);
    expect(quiet).toContainEqual(expect.stringMatching(/^a gate-TRIGGERED event was ingested but NO turn was recorded after it/));
    writeFileSync(join(at.work, 'dump-line'),
      `[diagnostics] {"activeStreams":["resident"],"gate":{"inferring":false,"sleepUntil":${(at.now + 3_600) * 1000}}}\n`);
    const { out } = ladder(at);
    await settled(at.host);
    const found = foundIn(out);
    expect(out).toContain('turn in-flight for: resident');
    expect(found.join('\n')).not.toContain('NO turn was recorded after it');
    expect(found).toContainEqual(expect.stringMatching(/^agent is ASLEEP until /));
  });
});

describe.skipIf(ladderUnrunnable)('the ladder, its round on the review of 3c6be0fd0', () => {
  const exhausted = (at: Install, s: number) => writeFileSync(join(at.work, 'logs', 'failures.log'), `${JSON.stringify({
    at: new Date(s * 1000).toISOString(), agent: 'resident', consecutive: 3, reason: '529 overloaded', kind: 'inference-exhausted' })}\n`);
  const row = (s: number, kind: string, rawResponse: unknown = { stop_reason: 'end_turn' }) =>
    JSON.stringify({ timestamp: new Date(s * 1000).toISOString(), kind, rawResponse });
  const findings = (at: Install): string[] => foundIn(ladder(at).out);
  const hardDown = expect.stringMatching(/^inference failures, the last \d+m ago, with no successful turn found since/);
  const failedToo = expect.stringMatching(/^inference failures, the last \d+m ago, and the newest turn's model call, at \S+ \S+, failed too/);
  const startsAfter = expect.stringMatching(new RegExp('^inference failures, the last \\d+m ago; whether a turn has succeeded ' +
    'since isn\'t known, since the call log read here starts at \\S+ \\S+, after it$'));

  test('a failure from before the call log the ladder reads isn\'t called hard-down: whether a turn has succeeded since isn\'t known', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), '');
    exhausted(at, at.now - 300);
    const before = join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl');
    writeFileSync(before, `${row(at.now - 200, 'stream')}\n`);
    utimesSync(before, at.now - 200, at.now - 200);
    const newest = join(at.work, 'data', 'llm-calls.2026-10-31T00-00-00.jsonl');
    writeFileSync(newest, `${row(at.now - 50, 'complete')}\n`);
    expect(findings(at)).toContainEqual(startsAfter);
    expect(findings(at)).not.toContainEqual(hardDown);
    writeFileSync(newest, `${row(at.now - 400, 'complete')}\n${row(at.now - 50, 'complete')}\n`);
    expect(findings(at)).toContainEqual(hardDown);
  });

  test('a failure from before the call log the ladder reads isn\'t called hard-down when that log\'s last turn failed too', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), '');
    exhausted(at, at.now - 300);
    const before = join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl');
    writeFileSync(before, `${row(at.now - 200, 'stream')}\n`);
    utimesSync(before, at.now - 200, at.now - 200);
    const started = new Date((at.now - 100) * 1000).toISOString().replace(/:/g, '-').replace('.', '-');
    const newest = join(at.work, 'data', `llm-calls.${started}.jsonl`);
    writeFileSync(newest, `${row(at.now - 50, 'stream', { stop_reason: null, error: 'overloaded' })}\n`);
    expect(findings(at)).toContainEqual(startsAfter);
    expect(findings(at)).not.toContainEqual(failedToo);
    const earlier = new Date((at.now - 400) * 1000).toISOString().replace(/:/g, '-').replace('.', '-');
    renameSync(newest, join(at.work, 'data', `llm-calls.${earlier}.jsonl`));
    expect(findings(at)).toContainEqual(failedToo);
  });

  test('a failure from before the last 30 MB of the call log isn\'t called hard-down either', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), '');
    exhausted(at, at.now - 300);
    const poke = JSON.stringify({ timestamp: new Date((at.now - 100) * 1000).toISOString(), kind: 'keepalive', pad: 'x'.repeat(900) });
    writeFileSync(join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl'),
      `${row(at.now - 200, 'stream')}\n${`${poke}\n`.repeat(Math.ceil(31_000_000 / (poke.length + 1)))}`);
    expect(findings(at)).toContainEqual(startsAfter);
    expect(findings(at)).not.toContainEqual(hardDown);
  }, 60_000);

  test('with no readable turn\'s call, rows of the call log that can\'t be read leave whether a turn has succeeded since not known', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    writeFileSync(join(at.work, 'journal.txt'), '');
    exhausted(at, at.now - 300);
    const calls = join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl');
    const unread = expect.stringMatching(new RegExp('^inference failures, the last \\d+m ago; whether a turn has succeeded ' +
      'since isn\'t known, since rows of the call log can\'t be read$'));
    writeFileSync(calls, `${row(at.now - 400, 'complete')}\n{"timestamp":"${new Date((at.now - 90) * 1000).toISOString()}","kind":"str`);
    expect(findings(at)).toContainEqual(unread);
    expect(findings(at)).not.toContainEqual(hardDown);
    writeFileSync(calls, `{"timestamp": not json, "kind":"stream"}\n${row(at.now - 400, 'complete')}\n`);
    expect(findings(at)).toContainEqual(unread);
    expect(findings(at)).not.toContainEqual(hardDown);
  });

  test('a turn\'s call whose rawResponse, or the response in it, isn\'t an object is read as one with no stop reason, and the ladder goes on', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const calls = join(at.work, 'data', 'llm-calls.2026-10-30T00-00-00.jsonl');
    for (const raw of ['bad', ['bad'], { response: 'bad' }]) {
      writeFileSync(calls, `${row(at.now - 5, 'stream', raw)}\n`);
      const { out } = ladder(at);
      expect([raw, out]).toEqual([raw, expect.stringMatching(/inference \(llm call\)\s+\S+ \S+\s+\(\s*\d+s ago\)\s+answered/)]);
    }
  });
});

describe.skipIf(ladderUnrunnable)('the ladder\'s disk check', () => {
  const RISK = 'agents corrupt stores when writes fail (see 2026-07-02)';
  const disks = (out: string): string[] => out.split('\n').filter((line) => line.startsWith('disk '));
  const diskFindings = (out: string): string[] => foundIn(out).filter((line) => line.startsWith('disk '));
  // /proc is a mount and a device of its own on every Linux, and /proc/sys/kernel is a directory on it.
  const ELSEWHERE = '/proc/sys/kernel';

  test('measures the data directory\'s volume, not /, and names both in the line and the finding', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    symlinkSync(ELSEWHERE, join(at.work, 'moved'));
    const moved = join(at.work, 'moved');
    usage(at, { [ELSEWHERE]: 950 });
    const { out } = ladder(at, ['--data-dir', moved]);
    expect(disks(out)[0]).toBe(`disk       : 95% used  (50.0G free)  on /proc: the data directory, ${moved}`);
    expect(diskFindings(out)).toEqual([`disk at 95% on /proc, which holds the data directory, ${moved} — ${RISK}`]);
  });

  test('is a finding from 88%, rounded up as df does, and measures an install on the same device once', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const data = join(at.work, 'data');
    // The install's own usage isn't asked for: an error there would be a line and a finding.
    usage(at, { [data]: 870, [at.work]: 'EIO' });
    const below = ladder(at).out;
    expect(disks(below)).toEqual([expect.stringMatching(/^disk {7}: 87% used {2}\(130\.0G free\) {2}on \//)]);
    expect(diskFindings(below)).toEqual([]);
    usage(at, { [data]: 871, [at.work]: 'EIO' });
    expect(diskFindings(ladder(at).out)).toEqual([expect.stringMatching(/^disk at 88% on \//)]);
  });

  test('an install on another device than the data gets a line of its own, and its finding is about logs', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    usage(at, { [ELSEWHERE]: 400, [at.work]: 900 });
    const { out } = ladder(at, ['--data-dir', ELSEWHERE]);
    expect(disks(out)).toEqual([
      `disk       : 40% used  (600.0G free)  on /proc: the data directory, ${ELSEWHERE}`,
      expect.stringMatching(/^disk {7}: 90% used .*: the install directory, /),
    ]);
    expect(diskFindings(out)).toEqual([expect.stringMatching(/^disk at 90% on .* the install directory, .* — logs kept there are lost when writes fail$/)]);
  });

  test('a data directory that can\'t be looked up is unknown, with no store warning from another disk, and the ladder goes on', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const loop = join(at.work, 'loop');
    symlinkSync(loop, loop);
    usage(at, { [at.work]: 900 });
    // Without a look at the disk, missing/../data reads as data, which exists.
    for (const [dir, why] of [[loop, 'Too many levels of symbolic links'], [`${at.work}/missing/../data`, 'No such file or directory']] as const) {
      const { out } = ladder(at, ['--data-dir', dir]);
      expect(disks(out)).toEqual([
        `disk       : unknown  (${why}): the data directory, ${dir}`,
        expect.stringMatching(/^disk {7}: 90% used .*: the install directory, /),
      ]);
      expect(diskFindings(out)[0]).toBe(`disk usage for the data directory, ${dir}, is unknown: ${why}`);
      expect(out).not.toContain(RISK);
      expect(out).toMatch(/o routeSpeech delivery /);
    }
  });

  test('a mount that can\'t be named costs neither the usage nor the store warning', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    usage(at, { [join(at.work, 'data')]: 950 });
    const gone = join(at.work, 'gone');
    mkdirSync(gone);
    // The kernel still follows .. from a removed directory; Python can't make the path absolute.
    const { stdout } = spawnSync('sh', ['-c', 'cd "$1" && rmdir "$1" && exec python3 "$2" --data-dir ../data "$3" connectome-test.service', 'sh', gone, LADDER, at.work], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: `${at.bins}:${process.env.PATH}`, PYTHONPATH: at.bins },
      timeout: 30_000,
    });
    expect(disks(stdout)).toEqual(['disk       : 95% used  (50.0G free)  on an unknown mount: the data directory, ../data']);
    expect(diskFindings(stdout)).toEqual([`disk at 95% on an unknown mount, which holds the data directory, ../data — ${RISK}`]);
  });

  test('a path the output\'s encoding can\'t hold is escaped in the disk lines, and the output\'s own error handling stays', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const data = join(at.work, 'ж');
    mkdirSync(data);
    for (const encoding of ['cp1252', 'ascii:backslashreplace']) {
      const { out } = ladder(at, ['--data-dir', data], { PYTHONIOENCODING: encoding });
      expect(disks(out)).toEqual([expect.stringMatching(/^disk {7}: 10% used .*: the data directory, .*\/\\u0436$/)]);
      expect(out).toContain('\njournal    : last entry ');
    }
  });

  test('a disk that gives an error or no usage is a finding, and the ladder goes on', async () => {
    const at = await install({ listens: true, mainPidNow: '0' });
    const data = join(at.work, 'data');
    for (const [answer, why] of [['EIO', 'Input/output error'], ['none', 'its file system reports no usage']] as const) {
      usage(at, { [data]: answer });
      const { out } = ladder(at);
      expect(disks(out)).toEqual([
        `disk       : unknown  (${why}): the data directory, ${data}`,
        expect.stringMatching(/^disk {7}: 10% used .*: the install directory, /),
      ]);
      expect(diskFindings(out)).toEqual([`disk usage for the data directory, ${data}, is unknown: ${why}`]);
      expect(out).toMatch(/o routeSpeech delivery /);
    }
  });
});
