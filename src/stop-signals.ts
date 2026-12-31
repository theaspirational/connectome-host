import { readFileSync } from 'node:fs';

const NUMBERS = { SIGTERM: 15, SIGINT: 2, SIGHUP: 1 } as const;

export type StopSignal = keyof typeof NUMBERS;

/** Runs the process's exit handlers and ends it by `signal`, given back its default action, as though it had never been
 *  heard: a shell's loop goes on after a command that exits 130, and stops after one that SIGINT ended. Where the
 *  signal is ignored or still heard, the exit code is the one a shell reports for it. */
export function endBySignal(signal: StopSignal): never {
  process.once('exit', () => { process.kill(process.pid, signal); });
  process.exit(128 + NUMBERS[signal]);
}

/** Whether the host was started with SIGHUP ignored, as `nohup` does so that it outlives its terminal. Hearing the
 *  signal would undo that. Only Linux tells; elsewhere this is false. */
export function hangupIgnored(): boolean {
  try {
    const mask = /^SigIgn:\s*([0-9a-f]+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1];
    return mask !== undefined && (BigInt(`0x${mask}`) & 1n) === 1n;
  } catch {
    return false;
  }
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
export function hearStopSignals(): StopSignals {
  let heard: StopSignal | null = null;
  let resolve!: () => void;
  const first = new Promise<void>((done) => { resolve = done; });
  const hear = (signal: StopSignal): void => { heard ??= signal; resolve(); };
  const signals = (Object.keys(NUMBERS) as StopSignal[]).filter((signal) => signal !== 'SIGHUP' || !hangupIgnored());
  for (const signal of signals) process.on(signal, hear);
  // Once the terminal is gone, reading or writing it fails, perhaps before the SIGHUP is heard. Unheard, that error
  // would end the process, so this one is heard for good.
  for (const stream of [process.stdin, process.stdout, process.stderr]) {
    if (stream.isTTY) stream.on('error', () => { hear('SIGHUP'); });
  }
  return { heard: () => heard, first, end: () => { for (const signal of signals) process.off(signal, hear); } };
}
