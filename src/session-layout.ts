// Read-only layout checks shared by startup, audit and bundle preflight.
// In particular, never open a Chronicle just to identify a pending install.
import fs from 'node:fs';
import { join } from 'node:path';
import type { SessionIndex, SessionMeta } from './session-manager.js';
import { StartRefusal } from './update/host.js';

export const entryAt = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false });

export function refuse(reason: string): never {
  throw new StartRefusal(`Session startup refused: ${reason}`);
}

export function checkRemnants(dir: string, installed?: string): void {
  for (const name of fs.readdirSync(dir)) {
    if (name === installed) continue;
    const path = join(dir, name);
    // Never descend into, remove or reuse an orphan, even a complete one.
    if (!/^\.new-[a-f0-9]{8}$/.test(name) || !fs.lstatSync(path).isDirectory()) refuse(`unexpected entry ${path}`);
  }
}

// DATA_DIR can be the service working directory, a fleet child's launch
// directory or the setup conversation's .setup. Unrelated files are not
// evidence of a resident. Refuse known state without its session roots.
const residentState = new Set([
  'lessons.json', 'heartbeat.json', 'thinking-binding.json', 'notice-home',
  'self-restart.json', 'self-restart.last.json', 'headless.pid',
  'fleet-children.json', 'MANIFEST', 'records.log', 'branches.bin', 'state-indexes.bin', 'state.bin',
]);

function checkFresh(data: string): void {
  for (const name of fs.readdirSync(data)) {
    const path = join(data, name);
    if (name === 'own-settings') {
      if (fs.lstatSync(path).isDirectory() && !fs.readdirSync(path).length) continue;
    } else if (['.recipe.json', 'model-facts.json', 'readline-error.log'].includes(name)
      || /^sessions\.json\.[a-f0-9]{32}\.tmp$/.test(name)) {
      const file = fs.lstatSync(path);
      if (file.isFile() && file.nlink === 1) continue;
    } else if (!residentState.has(name) && !/^llm-calls\..*\.jsonl$/.test(name)
      && !/^\.new-[a-f0-9]{8}$/.test(name) && !/^[a-f0-9]{8}\.import-source\.json$/.test(name)) continue;
    refuse(`can't identify a first install with ${path} present; check the mount and session data`);
  }
}

export function checkLayout(data: string, indexed: boolean): 'legacy' | 'fresh' | 'indexed' {
  const dir = join(data, 'sessions');
  const root = entryAt(dir);
  if (root && !root.isDirectory()) refuse(`${dir} isn't a plain directory`);
  const legacy = entryAt(join(data, 'store'));
  if (legacy) {
    if (indexed || (root && fs.readdirSync(dir).length)) refuse('legacy store alongside session data');
    if (legacy.isSymbolicLink() && fs.existsSync(join(data, 'store'))) refuse('legacy store cannot be a symbolic link');
    return 'legacy';
  }
  if (!indexed) {
    if (root) checkRemnants(dir);
    checkFresh(data);
    return 'fresh';
  }
  if (!root) refuse(`expected sessions directory ${dir} is missing; check the mount`);
  return 'indexed';
}

export const plainSessionId = (id: string) => /^[a-zA-Z0-9_-]+$/.test(id);

export function selectedSession(data: string, index: SessionIndex, purpose: 'start' | 'audit' | 'settled'): SessionMeta {
  const id = index.activeSessionId;
  if (index.version !== 1 || typeof id !== 'string' || !id || !index.sessions
    || !Object.hasOwn(index.sessions, id) || Array.isArray(index.sessions)) {
    refuse('sessions.json does not select a session');
  }
  const dir = join(data, 'sessions');
  for (const [key, meta] of Object.entries(index.sessions)) {
    if (meta?.id !== key) refuse('invalid session identity in sessions.json: key and entry id disagree');
    // The audit also diagnoses unreachable and out-of-tree inactive paths.
    if (!plainSessionId(key) && (purpose !== 'audit' || key === id || key.split('/').some(part => part.startsWith('.new-')))) {
      refuse('invalid session identity in sessions.json');
    }
    if (meta.pendingCreation !== undefined) {
      if (purpose !== 'start' || key !== id) refuse('pending or conflicting first session; restart the same Host bundle first');
    } else if (plainSessionId(key) && entryAt(join(dir, '.new-' + key))) {
      refuse(`reserved stage collides with session ${key}`);
    }
  }
  return index.sessions[id]!;
}

export function checkPreflightLayout(data: string, index?: SessionIndex): void {
  const layout = checkLayout(data, !!index);
  if (layout === 'legacy') refuse('legacy store');
  if (!index) return;
  const { id } = selectedSession(data, index, 'settled');
  const path = join(data, 'sessions', id);
  if (!entryAt(path)?.isDirectory() || !entryAt(join(path, 'MANIFEST'))?.isFile()) {
    refuse(`expected a selected store at ${path}; check the mount and session data`);
  }
}
