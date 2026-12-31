import {
  close, closeSync, constants, createWriteStream, fstatSync, ftruncateSync, open, openSync, readSync, renameSync, rmSync, write, writeFileSync, writeSync, type WriteStream,
} from 'node:fs';
import { basename } from 'node:path';
import { rolloverNotice, sessionMarker } from './session-marker.js';

/** Past this, a log's lines are moved to `<name>.1`, one generation kept, as
 *  headless.log's are: /bug reads the last 4 MiB. */
export const LOG_MAX_BYTES = 64 * 1024 * 1024;
/** After a live rollover that failed, how much more the log takes before the next try. */
const RETRY_STEP = 1024 * 1024;

/** Copy the open log to `<name>.1`, replacing the one before only once the copy
 *  is whole, and empty the log. The log stays the same file, so its owner, mode,
 *  ACL and any link to it stay as they are, and every descriptor open on it for
 *  appending goes on at its new end. What another process writes between the
 *  copy's last read and the truncate is lost. */
function moveLines(logPath: string, fd: number): void {
  const copy = `${logPath}.1.tmp`;
  const from = openSync(logPath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const atPath = fstatSync(from, { bigint: true });
    const written = fstatSync(fd, { bigint: true });
    if (atPath.dev !== written.dev || atPath.ino !== written.ino) throw new Error('another file is at its path now');
    // One a crash left behind; the new one is made here, for its owner alone.
    rmSync(copy, { force: true });
    const to = openSync(copy, 'wx', 0o600);
    try {
      try {
        const chunk = Buffer.allocUnsafe(1024 * 1024);
        for (let read; (read = readSync(from, chunk, 0, chunk.length, null)) > 0;) writeFileSync(to, chunk.subarray(0, read));
      } finally {
        closeSync(to);
      }
      renameSync(copy, `${logPath}.1`);
    } catch (err) {
      try { rmSync(copy, { force: true }); } catch {}
      throw err;
    }
    ftruncateSync(fd, 0);
  } finally {
    closeSync(from);
  }
}

/** Roll over the log open for appending on `fd` if it is at the cap.
 *  `said` is the line for the log that says so, or why it couldn't be done and
 *  the log is as it was; null when it wasn't due. */
export function rollOverIfLarge(logPath: string, fd: number): { done: boolean; said: string } | null {
  const { size } = fstatSync(fd);
  if (size < LOG_MAX_BYTES) return null;
  const name = basename(logPath);
  try {
    moveLines(logPath, fd);
    return { done: true, said: `${rolloverNotice(size, name)}\n` };
  } catch (err) {
    return { done: false, said: `${name} is past ${LOG_MAX_BYTES} bytes and couldn't be rolled over to ${name}.1 (${(err as Error).message})\n` };
  }
}

/** The rollover of a log this process holds open, to call before each write to
 *  it. The emptied log opens with a session marker and the notice /bug follows
 *  to `<name>.1`. */
export function liveRollover(logPath: string): (fd: number) => void {
  let tryAt = LOG_MAX_BYTES;
  return (fd) => {
    const { size } = fstatSync(fd);
    // Emptied, by a rollover or by someone else, since a try that failed.
    if (size < LOG_MAX_BYTES) tryAt = LOG_MAX_BYTES;
    if (size < tryAt) return;
    const rolled = rollOverIfLarge(logPath, fd);
    if (!rolled) return;
    if (!rolled.done) tryAt = size + RETRY_STEP;
    // The caller's own write follows, and meets and reports the same failure.
    try { writeSync(fd, rolled.done ? `\n${sessionMarker(new Date())}\n${rolled.said}` : rolled.said); } catch {}
  };
}

/** An appending file stream to a log, rolled over live: the stream makes one
 *  write at a time, so none is under way while its lines are moved. */
export function createLogStream(logPath: string): WriteStream {
  const rollOver = liveRollover(logPath);
  const rollOverAndWrite = (fd: number, ...rest: unknown[]): void => {
    try { rollOver(fd); } catch {}
    (write as (...args: unknown[]) => void)(fd, ...rest);
  };
  return createWriteStream(logPath, { flags: 'a', fs: { open, close, write: rollOverAndWrite as typeof write } });
}
