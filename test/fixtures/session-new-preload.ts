// Only in a fixture process: ends the Host by SIGKILL at one step of `/session new`, named by SESSION_NEW_CUT.
import fs from 'node:fs';
import { basename, join } from 'node:path';

const { renameSync, mkdirSync, readFileSync, writeSync } = fs;
function step(name: string) {
  writeSync(2, `session-new ${name}\n`);
  if (process.env.SESSION_NEW_CUT === name) process.kill(process.pid, 'SIGKILL');
}
let selected = '';
try { selected = (JSON.parse(readFileSync(join(process.env.DATA_DIR!, 'sessions.json'), 'utf8')) as { activeSessionId: string }).activeSessionId; } catch { /* a first start */ }
fs.mkdirSync = ((path, ...args) => {
  const result = Reflect.apply(mkdirSync, fs, [path, ...args]);
  const name = basename(String(path));
  if (/^\..+-[0-9a-f]{8}\.new$/.test(name)) step('memory-begun');
  // The first start makes a store, too: only with a session selected is it a new session's.
  if (/^\.new-[0-9a-f]{8}$/.test(name) && selected) step('store-begun');
  return result;
}) as typeof fs.mkdirSync;
fs.renameSync = ((from, to) => {
  const memory = /^\..+-[0-9a-f]{8}\.new$/.test(basename(String(from)));
  const index = basename(String(to)) === 'sessions.json' ? JSON.parse(readFileSync(from, 'utf8')) as { activeSessionId: string; sessions: object } : null;
  const what = memory ? 'memory' : !index || Object.keys(index.sessions).length < 2 ? null
    : index.activeSessionId === selected ? 'listing' : 'selection';
  if (what) step(`${what}-ready`);
  renameSync(from, to);
  if (index) selected = index.activeSessionId;
  if (what) step(`${what}-done`);
}) as typeof fs.renameSync;
