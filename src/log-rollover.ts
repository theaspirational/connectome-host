import { close, closeSync, fstatSync, open, openSync, renameSync, statSync, write, writeSync } from 'node:fs';
import { basename } from 'node:path';
import { Writable } from 'node:stream';
import { openedAnewNotice, rolloverNotice, sessionMarker } from './session-marker.js';

/** A log the host appends to is rolled over to `<name>.1` past this, one
 *  generation kept: nothing else rotates it, and /bug reads its last 4 MiB. */
export const LOG_MAX_BYTES = 64 * 1024 * 1024;
/** After a live rollover that failed, how much more the log takes before the next try. */
const RETRY_STEP = 1024 * 1024;

/** Move a log at or past the cap aside as `<name>.1` (replacing the one
 *  before), so the file opened next starts near empty. ENOENT means the file
 *  is already gone (an operator deleted it while the host ran): nothing to
 *  move, and the caller opens a fresh one. Any other error is returned for
 *  the caller to say once and back off from. */
export function rollOverIfLarge(logPath: string, size?: number): 'moved' | 'gone' | 'below' | Error {
  try {
    const bytes = size ?? statSync(logPath).size;
    if (bytes < LOG_MAX_BYTES) return 'below';
    renameSync(logPath, `${logPath}.1`);
    return 'moved';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return size === undefined ? 'below' : 'gone';
    return err instanceof Error ? err : new Error(String(err));
  }
}

/** Roll a log over, if it is due, before it is opened. `said` is the line
 *  its new run opens with to say so, or '' when there is nothing to say;
 *  `live` is the rollover from then on, for a log this process holds open. */
export function rollOverAtOpen(logPath: string, mode?: number): { said: string; live: LiveRollover } {
  const name = basename(logPath);
  const rolled = rollOverIfLarge(logPath);
  if (rolled instanceof Error) {
    // Just tried and said: the next try is a MiB on, not at the first line.
    let size = LOG_MAX_BYTES;
    try { size = statSync(logPath).size; } catch {}
    return {
      said: `${name} is over ${LOG_MAX_BYTES} bytes and couldn't be moved to ${name}.1: ${rolled.message}\n`,
      live: liveRollover(logPath, mode, size + RETRY_STEP),
    };
  }
  return {
    said: rolled === 'moved' ? `${name} was over ${LOG_MAX_BYTES} bytes and was moved to ${name}.1\n` : '',
    live: liveRollover(logPath, mode),
  };
}

/** Whether `logPath` is the open file. A stat that fails for another reason
 *  than the path being gone counts as yes. */
function isOpenFile(logPath: string, fd: number): boolean {
  try {
    const atPath = statSync(logPath);
    const opened = fstatSync(fd);
    return atPath.dev === opened.dev && atPath.ino === opened.ino;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

type LiveRollover = (fd: number) => number;

/**
 * The live rollover of a log this process holds open. The function returned
 * is called before each write with the open descriptor, and gives the one to
 * write to: the same, or past the cap a new file's, the old one closed. The
 * new file opens with a session marker and the notice /bug follows to
 * `<name>.1`. A path that is no longer the open file (deleted, or moved by
 * something else) is opened anew and nothing is renamed.
 */
function liveRollover(logPath: string, mode = 0o666, tryAt = LOG_MAX_BYTES): LiveRollover {
  const name = basename(logPath);
  const say = (fd: number, text: string): void => {
    // The caller's own write follows, and meets and reports the same failure.
    try { writeSync(fd, text); } catch {}
  };
  return (fd) => {
    const size = fstatSync(fd).size;
    if (size < tryAt) return fd;
    const rolled = isOpenFile(logPath, fd) ? rollOverIfLarge(logPath, size) : 'gone';
    let failure = rolled instanceof Error ? rolled : null;
    let next = fd;
    if (!failure) {
      try {
        next = openSync(logPath, 'a', mode);
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err));
        // The open file gets its name back, so the next try starts from here again.
        if (rolled === 'moved') try { renameSync(`${logPath}.1`, logPath); } catch {}
      }
    }
    if (failure) {
      tryAt = size + RETRY_STEP;
      say(fd, `${name} is past ${LOG_MAX_BYTES} bytes and couldn't be rolled over to ${name}.1 (${failure.message}); trying again in ${RETRY_STEP} bytes\n`);
      return fd;
    }
    tryAt = LOG_MAX_BYTES;
    say(next, `\n${sessionMarker(new Date())}\n${rolled === 'moved' ? rolloverNotice(size, name) : openedAnewNotice(name)}\n`);
    try { closeSync(fd); } catch {}
    return next;
  };
}

/** An appending stream to a log, rolled over live. As a file stream does, it
 *  opens and writes without blocking, and reports a failure as 'error'. */
export function createLogStream(logPath: string, rollOver: LiveRollover): Writable {
  let fd = -1;
  return new Writable({
    construct(done) {
      open(logPath, 'a', (err, opened) => { if (!err) fd = opened; done(err); });
    },
    write(chunk: Buffer, _encoding, done) {
      try { fd = rollOver(fd); } catch (err) { done(err as Error); return; }
      const from = (at: number): void => {
        write(fd, chunk, at, chunk.length - at, null, (err, wrote) => {
          if (err || wrote <= 0) done(err ?? new Error('the log took none of a write'));
          else if (at + wrote < chunk.length) from(at + wrote);
          else done();
        });
      };
      from(0);
    },
    destroy(err, done) {
      if (fd < 0) { done(err); return; }
      close(fd, (closeErr) => done(err ?? closeErr));
    },
  });
}
