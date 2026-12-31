import { readFileSync } from 'node:fs';

const NUMBERS = { SIGTERM: 15, SIGINT: 2, SIGHUP: 1 } as const;

/** How long a failed write to a pipe waits for the signal that may have ended the pipe's reader too. */
const SIGNAL_GRACE_MS = 250;

export type StopSignal = keyof typeof NUMBERS;

/** Runs the process's exit handlers and ends it by `signal`, given back its default action, as though it had never been
 *  heard: a shell's loop goes on after a command that exits 130, and stops after one that SIGINT ended. Where the
 *  signal is ignored or still heard, the exit code is the one a shell reports for it. */
export function endBySignal(signal: StopSignal): never {
  process.once('exit', () => { process.kill(process.pid, signal); });
  process.exit(128 + NUMBERS[signal]);
}

/** Whether the host was started with `signal` ignored, as `nohup` does with SIGHUP, and a script's shell with SIGINT for
 *  a job it runs in the background. Hearing the signal would undo that. Null where the host can't tell: only Linux
 *  says. */
function startedIgnoring(signal: StopSignal): boolean | null {
  try {
    const mask = /^SigIgn:\s*([0-9a-f]+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1];
    return mask === undefined ? null : ((BigInt(`0x${mask}`) >> BigInt(NUMBERS[signal] - 1)) & 1n) === 1n;
  } catch {
    return null;
  }
}

/** Whether a host that may be meant to outlive its terminal, a batch or headless one, hears SIGHUP: only where it can
 *  tell that `nohup` didn't start it. */
export function hearsHangup(): boolean {
  return startedIgnoring('SIGHUP') === false;
}

export interface StopSignals {
  /** The first signal heard, or null. Later ones change nothing: they join the stop the first began. */
  heard(): StopSignal | null;
  /** Resolves at the first signal. */
  first: Promise<void>;
  /** Gives the signals back their default action, which ends the process. */
  end(): void;
}

/** Hears SIGTERM, SIGINT and SIGHUP instead of letting them end the process. */
export function hearStopSignals(batch: boolean): StopSignals {
  let heard: StopSignal | null = null;
  let resolve!: () => void;
  const first = new Promise<void>((done) => { resolve = done; });
  const hear = (signal: StopSignal): void => { heard ??= signal; resolve(); };
  const signals = (Object.keys(NUMBERS) as StopSignal[])
    .filter((signal) => batch && signal === 'SIGHUP' ? hearsHangup() : startedIgnoring(signal) !== true);
  for (const signal of signals) process.on(signal, hear);
  // Once the terminal is gone, reading or writing it fails, perhaps before the SIGHUP is heard. Unheard, that error
  // would end the process, so this one is heard for good.
  for (const stream of [process.stdin, process.stdout, process.stderr]) {
    if (stream.isTTY) stream.on('error', () => { hear('SIGHUP'); });
  }
  // Ctrl+C also ends what the output is piped to, and the failed write can come before the signal is heard. It mustn't
  // cut the stop short. With no signal, it ends the process as an unheard error does.
  for (const stream of [process.stdout, process.stderr]) {
    if (!stream.isTTY) stream.on('error', (error) => { setTimeout(() => { if (heard === null) throw error; }, SIGNAL_GRACE_MS); });
  }
  return { heard: () => heard, first, end: () => { for (const signal of signals) process.off(signal, hear); } };
}
