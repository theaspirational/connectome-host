import { readFileSync } from 'node:fs';

const NUMBERS = { SIGTERM: 15, SIGINT: 2, SIGHUP: 1 } as const;

type StopSignal = keyof typeof NUMBERS;

/** Enough by default for a fleet child that has to be killed, 19 s, after a notice still going out, 6 s. */
const STOP_LIMIT_MS = 30_000;

/** The stop signals the host can listen for. One it ignores, as `nohup` has it do with SIGHUP, isn't among them, since
 *  a listener would undo that. Only Linux tells which those are; elsewhere every signal keeps its default effect. */
function hearable(): StopSignal[] {
  try {
    const ignored = BigInt(`0x${/^SigIgn:\s*([0-9a-f]+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))![1]}`);
    return (Object.keys(NUMBERS) as StopSignal[]).filter((signal) => ((ignored >> BigInt(NUMBERS[signal] - 1)) & 1n) === 0n);
  } catch {
    return [];
  }
}

export interface StopSignals {
  /** The first signal heard, or null. Later ones change nothing: they join the stop the first began. */
  heard(): StopSignal | null;
  /** Resolves at the first signal. */
  first: Promise<void>;
  /** Stops listening, and ends the process by the signal heard, if any. */
  finish(): void;
}

/** Hears stop signals instead of letting them end the process, until `finish`, which has to come within the limit once
 *  one is heard. */
export function hearStopSignals(): StopSignals {
  const signals = hearable();
  const streams = [process.stdin, process.stdout, process.stderr];
  const terminals = signals.includes('SIGHUP') ? streams.filter((stream) => stream.isTTY) : [];
  let heard: StopSignal | null = null;
  let resolve!: () => void;
  const first = new Promise<void>((done) => { resolve = done; });

  const hear = (signal: StopSignal): void => {
    if (heard !== null) return;
    heard = signal;
    // The signal may have ended what the output goes to as well. Unheard, a failed write would cut the stop short.
    for (const stream of streams) stream.on('error', () => {});
    setTimeout(() => {
      console.error(`[host] the stop hadn't finished ${STOP_LIMIT_MS / 1000} s after ${signal}, so the host ends without it`);
      finish();
    }, STOP_LIMIT_MS);
    resolve();
  };
  // Once the terminal is gone, reading or writing it fails, perhaps before the SIGHUP is heard.
  const lost = (): void => { hear('SIGHUP'); };

  const finish = (): void => {
    for (const signal of signals) process.off(signal, hear);
    for (const terminal of terminals) terminal.off('error', lost);
    if (heard === null) return;
    const signal = heard;
    // Last of the exit handlers, which kill the fleet children that are left. The code is for where the signal
    // doesn't end it: something else still listens for it, or the host is a container's first process.
    process.once('exit', () => { process.kill(process.pid, signal); });
    process.exit(128 + NUMBERS[signal]);
  };

  for (const signal of signals) process.on(signal, hear);
  for (const terminal of terminals) terminal.on('error', lost);
  return { heard: () => heard, first, finish };
}
