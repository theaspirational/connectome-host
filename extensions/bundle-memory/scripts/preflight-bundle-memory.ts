import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CODE_TEXT, decodeReport, MAX_REPORT_BYTES, RUN_FAILURE_TEXT, type PublicReport, type RunFailureCode,
} from './preflight-bundle-memory-report.js';

/**
 * The bundle-memory preflight CLI. It is only a parent: the check itself
 * (recipe load, extension import and registration, the Host's connector
 * admission and, in full mode, the DNA, bundle-policy, git, launcher and
 * provider checks) runs in a child process, preflight-bundle-memory-check.ts,
 * started in this process's working directory with this process's environment.
 *
 * The child's stdout and stderr (file descriptors 1 and 2, whatever writes to
 * them: the recipe loader, the build's extension, the framework, a launcher or
 * git it starts) are /dev/null, as is its stdin (it reads end of file). The child
 * returns exactly one report through a dedicated channel: a fresh file in a
 * private (0700) temporary directory this parent creates and removes. The
 * parent accepts at most MAX_REPORT_BYTES of it (reading one byte more to
 * detect an over-size report) and only if it is
 * exactly the encoding of a report in the closed schema (fixed check names,
 * fixed codes, counts and booleans; preflight-bundle-memory-report.ts). No
 * report, a malformed, over-size or extra-data report, a time-out, a signal or
 * a non-zero exit gives a fixed refusal code instead; the parent never prints
 * anything the child wrote other than the validated report. These checks
 * are a format check, not authentication: code in the child knows the
 * file's name and could write a valid report of its choosing.
 *
 * This isolates the diagnostics of a trusted build from the CLI's output. It
 * is not a sandbox: the child runs the build's code with the service's
 * environment and files.
 */

/** The child entry this CLI starts: the check module of the same build. */
export const CHECK_CHILD_ENTRY = fileURLToPath(new URL('./preflight-bundle-memory-check.ts', import.meta.url));

/** How long the check may run before the parent stops it and refuses. */
export const DEFAULT_CHILD_TIMEOUT_MS = 120_000;

export interface IsolatedPreflightOptions {
  readonly recipePath: string;
  readonly dataDir?: string;
  readonly admissionOnly?: boolean;
  readonly timeoutMs?: number;
  /** Tests only: another child entry, started and read in exactly the same way. */
  readonly childEntry?: string;
}

export type IsolatedPreflightOutcome =
  | { readonly report: PublicReport; readonly failure?: undefined }
  | { readonly failure: RunFailureCode; readonly report?: undefined };

/** Stops the running child's process group (set while one runs). */
let stopActiveChild: (() => void) | undefined;

/**
 * How the child ended. `stopped`: the CLI was interrupted and tried to stop
 * the child, which may have already exited before its exit event arrived.
 */
export type ChildExit =
  | { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly stopped?: boolean }
  | 'timeout' | 'spawn-error';

/**
 * The fixed refusal code for a child that did not end normally, or undefined
 * for an uninterrupted exit status 0 with no signal: only then is a report read.
 * Neither the status nor the signal's name is part of the outcome.
 */
export function childExitFailure(exit: ChildExit): RunFailureCode | undefined {
  if (exit === 'timeout') return 'preflight-timeout';
  if (exit === 'spawn-error') return 'preflight-error';
  const { code, signal } = exit;
  if (exit.stopped) return 'preflight-child-failed';
  if (code === 0 && signal === null) return undefined;
  if (code === null && typeof signal === 'string') return 'preflight-child-signal';
  if (signal === null && typeof code === 'number' && Number.isInteger(code)) return 'preflight-child-exit';
  return 'preflight-child-failed';
}

function runChild(args: string[], timeoutMs: number): Promise<ChildExit> {
  return new Promise((resolveExit) => {
    let child: ReturnType<typeof spawn>;
    try {
      // Its own process group, so a time-out or interrupt stops whatever it started too.
      child = spawn(process.execPath, args, { stdio: 'ignore', detached: true });
    } catch {
      resolveExit('spawn-error');
      return;
    }
    let timedOut = false;
    let stopped = false;
    let settled = false;
    // Only while the child has not exited (its pid, the group id, is still ours).
    const stopGroup = () => {
      if (child.pid === undefined || settled) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    };
    const settle = (exit: ChildExit) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopActiveChild = undefined;
      resolveExit(exit);
    };
    const timer = setTimeout(() => { timedOut = true; stopGroup(); }, timeoutMs);
    stopActiveChild = () => { stopped = true; stopGroup(); };
    child.on('error', () => settle('spawn-error'));
    child.on('exit', (code, signal) => settle(timedOut ? 'timeout' : { code, signal, stopped }));
  });
}

/** The report file, read without following links, at most MAX_REPORT_BYTES + 1 bytes. */
function readReport(dir: string, file: string, admissionOnly: boolean): IsolatedPreflightOutcome {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    return { failure: (err as { code?: unknown }).code === 'ENOENT' ? 'preflight-no-report' : 'preflight-report-invalid' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (process.getuid && st.uid !== process.getuid())) return { failure: 'preflight-report-invalid' };
    if (st.size > MAX_REPORT_BYTES) return { failure: 'preflight-report-too-large' };
    const buffer = Buffer.alloc(MAX_REPORT_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_REPORT_BYTES) return { failure: 'preflight-report-too-large' };
    // Nothing but the one report in the private directory.
    if (readdirSync(dir).length !== 1) return { failure: 'preflight-report-invalid' };
    const report = decodeReport(buffer.subarray(0, length).toString('utf8'), admissionOnly);
    return report ? { report } : { failure: 'preflight-report-invalid' };
  } catch {
    return { failure: 'preflight-report-invalid' };
  } finally {
    closeSync(fd);
  }
}

/**
 * Run the check as a child process and return its validated report, or a
 * fixed failure code. Nothing the child writes to stdout or stderr is read.
 */
export async function runIsolatedPreflight(options: IsolatedPreflightOptions): Promise<IsolatedPreflightOutcome> {
  const admissionOnly = options.admissionOnly ?? false;
  let dir: string;
  try {
    // mkdtemp creates the directory 0700.
    dir = mkdtempSync(join(tmpdir(), 'bm-preflight-'));
  } catch {
    return { failure: 'preflight-error' };
  }
  try {
    const reportFile = join(dir, 'report.json');
    const exit = await runChild([
      // No package auto-install (network) in the child.
      '--no-install',
      options.childEntry ?? CHECK_CHILD_ENTRY,
      '--report-file', reportFile,
      ...(options.dataDir !== undefined ? ['--data-dir', options.dataDir] : []),
      ...(admissionOnly ? ['--admission-only'] : []),
      options.recipePath,
    ], options.timeoutMs ?? DEFAULT_CHILD_TIMEOUT_MS);
    const failure = childExitFailure(exit);
    if (failure !== undefined) return { failure };
    return readReport(dir, reportFile, admissionOnly);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The one document the CLI prints: from fixed text, codes, counts and booleans only. */
export function formatOutcome(outcome: IsolatedPreflightOutcome, json: boolean, admissionOnly: boolean): string {
  if (outcome.failure !== undefined) {
    return json
      ? JSON.stringify({ ok: false, error: outcome.failure }, null, 2) + '\n'
      : `[FAIL] preflight: ${outcome.failure}\n       ${RUN_FAILURE_TEXT[outcome.failure]}\n\nPreflight failed: no verdict.\n`;
  }
  const { report } = outcome;
  if (json) return JSON.stringify(report, null, 2) + '\n';
  const lines: string[] = [];
  for (const check of report.checks) {
    const facts = Object.entries(check.facts ?? {}).map(([key, value]) => `${key}=${String(value)}`);
    lines.push(`[${check.ok ? 'OK  ' : 'FAIL'}] ${check.name}: ${check.code}${facts.length ? ` (${facts.join('; ')})` : ''}`);
    if (check.code !== 'ok') for (const line of CODE_TEXT[check.code].split('\n')) lines.push(`       ${line}`);
  }
  lines.push(
    !report.ok
      ? '\nPreflight failed: fix the failing check(s) above before running a model.'
      : admissionOnly
        ? '\nAdmission passed: the Host admits these connectors at start (nothing was started; this does not show they connect).'
        : '\nPreflight passed: bundle-memory agent is ready to run.',
  );
  return lines.join('\n') + '\n';
}

function usage(): string {
  return [
    'Usage: bun extensions/bundle-memory/scripts/preflight-bundle-memory.ts <recipe.json> [--data-dir <dir>] [--admission-only] [--json]',
    '',
    'Checks bundle-memory readiness BEFORE model use (read-only, offline, zero provider calls):',
    '  - Recipe load, Host tool isolation, DNA SHA-256 verification',
    '  - OKFy bundle direct.prefixes policy and packaged protocols/memory.md',
    '  - Usable Git committer identity from the effective OKFy stdio child environment',
    '  - OKFy stdio launcher handshake and required tools (okfy_show/okfy_query/okfy_write)',
    '',
    'Host tool isolation is the admission the Host runs at start: the toolIsolation the recipe\'s',
    'bundle-memory extension registers, over the recipe\'s servers plus mcpl-servers.json of the',
    'WORKING DIRECTORY. The agent\'s own connectors (own-connectors.json in the data directory) are not checked:',
    'a start leaves out what it can\'t use of them.',
    'Run it from the directory the service starts in (a Kitchen service: its DATA_DIR) with the',
    'service\'s environment (DATA_DIR, AGENT_TIMEZONE, the recipe\'s ${VAR}s), or it checks other files.',
    '',
    'Supported layout: DATA_DIR/sessions holds only plain directories and regular files (no symlink,',
    'FIFO, socket or device at any depth, nothing mounted inside), sessions.json is absent or a regular',
    'file naming plain session ids, and there is no legacy DATA_DIR/store (which the Host would migrate',
    'at start). Only a pending first selection requires reading files under sessions/, to verify',
    'the bound stage or renamed store without opening a Chronicle. Start the same Host bundle',
    'after admission to finish the install. The whole sessions tree counts as the',
    'session store (stricter than start). The recipe and mcpl-servers.json are each',
    'opened without following a symlink or blocking and read only if fstat shows a regular file (the',
    'Host\'s loaders get those bytes); a FIFO, symlink, directory, device or socket is refused at once.',
    'The recipe is required; mcpl-servers.json is optional (absent: no servers, as at start).',
    'The recipe must be a local file whose only extension is this build\'s',
    'extensions/bundle-memory/index.ts (checked before any extension code is imported); a URL system',
    'prompt is refused, not fetched.',
    '',
    'The verdict is a snapshot of stable files of an immutable prepared build: it refuses differences it',
    'observes while it runs, but does not protect against files changed during or after the run that it',
    'does not observe, or against mounts or bind mounts it cannot see.',
    '',
    'The check runs in a child process (same working directory and environment). Its stdout and stderr',
    'are discarded; it returns one report over a private channel, which this command validates against',
    'a fixed schema (a format check, not authentication). Output (text and --json, passed or failed)',
    'varies only in fixed codes, counts and booleans: no path, name, id, key or value from the input',
    '(the text form adds only fixed labels and sentences). No valid report in time gives a fixed',
    'preflight-* refusal.',
    'This isolates the diagnostics of a trusted build (the child imports and registers that build\'s',
    'extension); it is not a sandbox. Detailed reasons are available only from the in-process API',
    '(runBundleMemoryPreflight in preflight-bundle-memory-check.ts).',
    '',
    '  --data-dir <dir>   DATA_DIR (default: $DATA_DIR, else ./data), relative to the working directory',
    '  --admission-only   stop after recipe and host-isolation: the CLI starts only its check child, and',
    '                     the check starts no connector, OKFy launcher or git, makes no network call and',
    '                     writes nothing but its private report file (then removed). It opens no Chronicle,',
    '                     but with sessions.json missing beside one store: then it copies that store to its',
    '                     private directory under TMPDIR, opens the copy, and removes it',
    '  --json             print the result as one JSON document',
  ].join('\n');
}

/** The arguments; usage errors are fixed text (no argument is echoed). */
function parseCli(argv: string[]):
  { recipePath: string; dataDir?: string; json: boolean; admissionOnly: boolean } | { help: true } | { error: string } {
  let recipePath: string | undefined;
  let dataDir: string | undefined;
  let json = false;
  let admissionOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') return { help: true };
    if (arg === '--json') {
      json = true;
    } else if (arg === '--admission-only') {
      admissionOnly = true;
    } else if (arg === '--data-dir') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) return { error: '--data-dir requires a directory path' };
      dataDir = value;
    } else if (arg.startsWith('-')) {
      return { error: 'unknown option' };
    } else if (recipePath !== undefined) {
      return { error: 'unexpected extra argument' };
    } else {
      recipePath = arg;
    }
  }
  if (recipePath === undefined) return { error: 'missing required <recipe.json> argument' };
  return { recipePath, dataDir, json, admissionOnly };
}

if (import.meta.main) {
  const parsed = parseCli(process.argv.slice(2));
  if ('help' in parsed) {
    process.stdout.write(usage() + '\n', () => process.exit(0));
  } else if ('error' in parsed) {
    process.stderr.write(`preflight-bundle-memory: ${parsed.error}\n${usage()}\n`, () => process.exit(1));
  } else {
    const cli = parsed;
    let printed = false;
    const finish = (outcome: IsolatedPreflightOutcome) => {
      if (printed) return;
      printed = true;
      const ok = outcome.report?.ok === true;
      process.stdout.write(formatOutcome(outcome, cli.json, cli.admissionOnly), () => process.exit(ok ? 0 : 1));
    };
    const fatal = () => {
      stopActiveChild?.();
      finish({ failure: 'preflight-error' });
    };
    process.on('uncaughtException', fatal);
    process.on('unhandledRejection', fatal);
    // Interrupted: stop the check's process group; its exit then reports preflight-child-failed.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.on(signal, () => {
        if (stopActiveChild) stopActiveChild();
        else finish({ failure: 'preflight-error' });
      });
    }
    finish(await runIsolatedPreflight({
      recipePath: cli.recipePath,
      dataDir: cli.dataDir,
      admissionOnly: cli.admissionOnly,
    }));
  }
}
