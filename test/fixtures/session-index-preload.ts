// Loaded only in the fixture process. Observe the real Host's synchronous
// filesystem calls, not a second implementation of /session or save().
import fs from 'node:fs';
import { join } from 'node:path';

const index = join(process.env.DATA_DIR!, 'sessions.json');
const fault = process.env.INDEX_FAULT;
const { openSync, fstatSync, writeSync, fchmodSync, fsyncSync, closeSync, renameSync } = fs;
let attempt = 0;
let probe: number | undefined;
let temporary: number | undefined;
let directory: number | undefined;
let renamed = false;
let firstWrite = true;

function step<T>(name: string, operation: () => T): T {
  function mark(side: string) {
    const point = side + ':' + name;
    writeSync(2, 'index-step ' + point + '\n');
    if (fault === point) process.kill(process.pid, 'SIGKILL');
  }
  mark('before');
  // Report close errors after consuming the descriptor. Never retry close.
  const fail = fault === 'fail:' + name || fault === `once:${name}:${attempt}`;
  if (fail && !name.endsWith('close')) throw new Error('injected ' + name);
  const result = operation();
  if (fail) throw new Error('injected ' + name);
  mark('after');
  return result;
}

fs.openSync = (path, flags, mode) => {
  if (typeof path === 'string' && path.startsWith(index + '.') && path.endsWith('.probe')) {
    return probe = openSync(path, flags, mode);
  }
  if (typeof path === 'string' && path.startsWith(index + '.') && path.endsWith('.tmp')) {
    attempt++;
    if (fault === 'collision') fs.writeFileSync(path, 'not ours', { flag: 'wx' });
    firstWrite = true;
    return temporary = step('open', () => openSync(path, flags, mode));
  }
  if (renamed && path === process.env.DATA_DIR) {
    return directory = step('parent-open', () => openSync(path, flags, mode));
  }
  return openSync(path, flags, mode);
};

fs.fstatSync = ((fd: number, ...args: any[]) => {
  const stat = Reflect.apply(fstatSync, fs, [fd, ...args]);
  if (fd === temporary || fd === probe) {
    if (fault === 'foreign-group') stat.gid++;
    if (fault === 'foreign-owner') stat.uid++;
  }
  return stat;
}) as typeof fstatSync;

fs.writeSync = ((fd: number, ...args: any[]) => {
  if (fd !== temporary) return Reflect.apply(writeSync, fs, [fd, ...args]);
  const [buffer, offset, length] = args;
  if (fault === 'zero') return 0;
  // Make a partial file a deterministic interruption point.
  if (firstWrite) {
    firstWrite = false;
    return step('partial', () => writeSync(fd, buffer, offset, 7));
  }
  return step('write', () => writeSync(fd, buffer, offset, length));
}) as typeof writeSync;

fs.fchmodSync = (fd, mode) => fd === temporary
  ? step('mode', () => fchmodSync(fd, mode)) : fchmodSync(fd, mode);
fs.fsyncSync = (fd) => {
  if (fd === temporary) return step('sync', () => fsyncSync(fd));
  if (fd === directory) return step('parent-sync', () => fsyncSync(fd));
  fsyncSync(fd);
};
fs.closeSync = (fd) => {
  if (fd === probe) probe = undefined;
  if (fd === temporary) {
    temporary = undefined;
    return step('close', () => closeSync(fd));
  }
  if (fd === directory) {
    directory = undefined;
    renamed = false;
    return step('parent-close', () => closeSync(fd));
  }
  closeSync(fd);
};
fs.renameSync = (from, to) => {
  if (to !== index) return renameSync(from, to);
  step('rename', () => renameSync(from, to));
  renamed = true;
};
