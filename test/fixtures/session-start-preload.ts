// Only in a fixture process. Observe the actual native store close, Host
// barriers, index renames and framework handoff. No Host test hooks.
import fs from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { AgentFramework } from '@animalabs/agent-framework';
import { JsStore } from '@animalabs/chronicle';

const data = resolve(process.env.DATA_DIR ?? 'data');
const dir = join(data, 'sessions');
const index = join(data, 'sessions.json');
const { openSync, fsyncSync, closeSync, renameSync, writeSync, mkdirSync } = fs;
function step(name: string) {
  writeSync(2, 'startup ' + name + '\n');
  if (process.env.START_CUT === name) process.kill(process.pid, 'SIGKILL');
  if (process.env.START_CUT === 'fail:' + name) throw new Error('injected ' + name);
}
const paths = new Map<number, string>();
let publication = '';
let stage = '';
fs.mkdirSync = ((path, ...args) => {
  const result = Reflect.apply(mkdirSync, fs, [path, ...args]);
  const absolute = resolve(String(path));
  if (absolute === dir) step('sessions');
  if (dirname(absolute) === dir && basename(absolute).startsWith('.new-')) {
    stage = absolute;
    step('stage');
  }
  return result;
}) as typeof fs.mkdirSync;
const { close } = JsStore.prototype;
JsStore.prototype.close = function () {
  if (stage) step('closing');
  const result = close.call(this);
  if (stage) step('closed');
  return result;
};
fs.openSync = (path, flags, mode) => {
  if (typeof path === 'string' && resolve(path) === dir && fs.existsSync(index)) step('renamed');
  const fd = openSync(path, flags, mode);
  if (typeof path === 'string') paths.set(fd, resolve(path));
  return fd;
};
fs.closeSync = fd => {
  paths.delete(fd);
  closeSync(fd);
};
fs.fsyncSync = fd => {
  fsyncSync(fd);
  const path = paths.get(fd);
  if (!path) return;
  if (stage && dirname(path) === stage) step('sync-' + basename(path));
  if (path === stage) step('sync-stage');
  if (path === dir) step(fs.existsSync(index) ? 'installed' : 'sync-sessions');
  if (path === data) {
    step(publication ? 'sync-' + publication : 'sync-data');
    publication = '';
  }
  if (path === dirname(data)) step('sync-parent');
};
fs.renameSync = (from, to) => {
  renameSync(from, to);
  if (resolve(String(to)) !== index) return;
  const { sessions, activeSessionId } = JSON.parse(fs.readFileSync(index, 'utf8'));
  publication = sessions[activeSessionId].pendingCreation ? 'selected' : 'retired';
  step(publication);
  if (publication === 'retired') stage = '';
};
const create = AgentFramework.create;
AgentFramework.create = function (...args) {
  step('framework');
  return create.apply(this, args);
};
