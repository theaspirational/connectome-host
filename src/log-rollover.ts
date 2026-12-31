import {
  close, closeSync, fchmodSync, fchownSync, fstatSync, open, openSync, realpathSync, renameSync, statSync, write, writeSync, type Stats,
} from 'node:fs';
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

/** The file a log's lines go to: a link there is followed, so that its target
 *  is what moves, beside itself, and the link goes on naming the log. */
export function logTarget(logPath: string): string {
  try { return realpathSync(logPath); } catch { return logPath; }
}

/** Open the file that takes over from `old`. One made here gets that one's mode
 *  and group (and owner, where the host is root), so no one reads it who
 *  couldn't read the old one. One already there keeps its own; one made through
 *  a link whose target is gone gets the mode alone. */
function openAfter(path: string, old: Stats): number {
  let mode = old.mode & 0o777;
  let fd: number;
  try {
    fd = openSync(path, 'ax', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return openSync(path, 'a', mode);
  }
  try {
    const made = fstatSync(fd);
    const uid = process.getuid?.() === 0 ? old.uid : made.uid;
    if (made.gid !== old.gid || made.uid !== uid) {
      // Where the group can't be given, its bits would go to another group.
      try { fchownSync(fd, uid, old.gid); } catch { mode &= 0o707; }
    }
    fchmodSync(fd, mode);
  } catch {}
  return fd;
}

/** Move a log past the cap aside and open its next file, whose descriptor is
 *  returned. When that can't be opened, the log gets its name back. */
function replaceIfLarge(target: string, size?: number): number | 'gone' | 'below' | Error {
  const rolled = rollOverIfLarge(target, size);
  if (rolled !== 'moved') return rolled;
  try {
    return openAfter(target, statSync(`${target}.1`));
  } catch (err) {
    try { renameSync(`${target}.1`, target); } catch {}
    return err instanceof Error ? err : new Error(String(err));
  }
}

/** Roll a log over, if it is due, before it is opened. `said` is the line
 *  its new run opens with to say so, or '' when there is nothing to say;
 *  `live` is the rollover from then on, for a log this process holds open. */
export function rollOverAtOpen(logPath: string): { said: string; live: LiveRollover } {
  const target = logTarget(logPath);
  const name = basename(target);
  const rolled = replaceIfLarge(target);
  if (rolled instanceof Error) {
    // Just tried and said: the next try is a MiB on, not at the first line.
    let size = LOG_MAX_BYTES;
    try { size = statSync(target).size; } catch {}
    return {
      said: `${name} is over ${LOG_MAX_BYTES} bytes and couldn't be moved to ${name}.1: ${rolled.message}\n`,
      live: liveRollover(logPath, size + RETRY_STEP),
    };
  }
  if (typeof rolled !== 'number') return { said: '', live: liveRollover(logPath) };
  closeSync(rolled);
  return { said: `${name} was over ${LOG_MAX_BYTES} bytes and was moved to ${name}.1\n`, live: liveRollover(logPath) };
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
function liveRollover(logPath: string, tryAt = LOG_MAX_BYTES): LiveRollover {
  const say = (fd: number, text: string): void => {
    // The caller's own write follows, and meets and reports the same failure.
    try { writeSync(fd, text); } catch {}
  };
  return (fd) => {
    const current = fstatSync(fd);
    const { size } = current;
    if (size < tryAt) return fd;
    const target = logTarget(logPath);
    const name = basename(target);
    let next = isOpenFile(target, fd) ? replaceIfLarge(target, size) : 'gone';
    let notice = rolloverNotice(size, name);
    if (typeof next === 'string') {
      notice = openedAnewNotice(basename(logPath));
      try { next = openAfter(logPath, current); } catch (err) { next = err as Error; }
    }
    if (typeof next !== 'number') {
      tryAt = size + RETRY_STEP;
      say(fd, `${name} is past ${LOG_MAX_BYTES} bytes and couldn't be rolled over to ${name}.1 (${next.message}); trying again in ${RETRY_STEP} bytes\n`);
      return fd;
    }
    tryAt = LOG_MAX_BYTES;
    say(next, `\n${sessionMarker(new Date())}\n${notice}\n`);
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
      if (chunk.length === 0) { done(); return; }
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
