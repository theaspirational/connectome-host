#!/usr/bin/env bun
// Bundle Memory state compatibility fixture: summarize one stored strategy
// state and the upgrade preconditions this fixture established.
//
//   bun inspect.ts --host <OUT>/host --store <COPY of a session store dir> [--agent PilotAgent]
//
// ONLY on a copy (cp -a, with the Host stopped): Chronicle 0.6.0 rewrites
// its checkpoint files (state.bin, state-indexes.bin) on every open, even a
// read. Prints JSON; exit 0 when every precondition holds, 3 when one does
// not (each is named), 2 when the state cannot be read.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values: a } = parseArgs({ options: { host: { type: 'string' }, store: { type: 'string' }, agent: { type: 'string' } } });
if (!a.host || !a.store) throw new Error('--host and --store are required');
const { JsStore } = await import(Bun.resolveSync('@animalabs/chronicle', resolve(a.host)));
const stateId = `agents/${a.agent ?? 'PilotAgent'}/bundle-memory:okfy-state`;

/** The field names the reader knows (types.ts), per object: the legacy set, plus `v1WindowMove` (an earlier reader carries it but ignores it). */
const KNOWN: Record<string, string[]> = {
  state: ['version', 'dnaSha256', 'activeFiles', 'anchor', 'reviewedThroughSequence', 'activeGeneration', 'pendingGeneration',
    'generations', 'reviewWriteJournal', 'v1Pressure', 'v1Gaps', 'v1WindowMove'],
  generation: ['sharedNote', 'gen', 'tag', 'gitCommit', 'coreSha256', 'reviewedThroughSequence', 'activatedAt', 'provenanceCount'],
  pending: ['sharedNote', 'gen', 'tag', 'gitCommit', 'coreSha256', 'reviewedThroughSequence', 'createdAt', 'provenance'],
  v1Pressure: ['boundary', 'attempts', 'actualTokens', 'capTokens', 'limitTokens', 'startedAt', 'moveThrough'],
  gap: ['fromSequence', 'throughSequence', 'reason', 'cause', 'at', 'attempts'],
  v1WindowMove: ['throughSequence'],
};
const unknownKeys = (o: unknown, kind: string, at: string): string[] =>
  o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).filter((k) => !KNOWN[kind]!.includes(k)).map((k) => `${at}.${k}`) : [];

const s = JsStore.open({ path: resolve(a.store) });
let raw: Record<string, any> | null;
let sequence: number;
try { raw = s.getStateJson(stateId); sequence = s.currentSequence(); } finally { s.close(); }
if (!raw || typeof raw !== 'object') { console.log(JSON.stringify({ stateId, readable: false })); process.exit(2); }

const unknown = [
  ...unknownKeys(raw, 'state', 'state'),
  ...unknownKeys(raw.activeGeneration, 'generation', 'activeGeneration'),
  ...(Array.isArray(raw.generations) ? raw.generations.flatMap((g: unknown, i: number) => unknownKeys(g, 'generation', `generations[${i}]`)) : []),
  ...unknownKeys(raw.pendingGeneration, 'pending', 'pendingGeneration'),
  ...unknownKeys(raw.v1Pressure, 'v1Pressure', 'v1Pressure'),
  ...(Array.isArray(raw.v1Gaps) ? raw.v1Gaps.flatMap((g: unknown, i: number) => unknownKeys(g, 'gap', `v1Gaps[${i}]`)) : []),
  ...unknownKeys(raw.v1WindowMove, 'v1WindowMove', 'v1WindowMove'),
];
// Credit at or past the anchor that no settled episode and no saved owed move (v1WindowMove,
// restored by a reader supporting the owed move) accounts for: an earlier Host may have owed a move it kept in
// memory only. Which pass credited is not recorded, so the move is not derived after a restart.
const savedMove = Number.isSafeInteger(raw.v1WindowMove?.throughSequence) && raw.v1WindowMove.throughSequence >= raw.anchor;
const owedMove = raw.reviewedThroughSequence > 0 && raw.reviewedThroughSequence >= raw.anchor &&
  raw.v1Pressure?.moveThrough === undefined && !savedMove;
const preconditions = {
  'state version is 3': raw.version === 3,
  'no unknown fields (the legacy reader carries them but ignores them)': unknown.length === 0,
  'no write journal (an uncertain or incomplete Review write holds Review and rollover)': raw.reviewWriteJournal == null,
  'no open v1 pressure episode (a held input is answered only with the next message after a restart)': raw.v1Pressure == null || raw.v1Pressure.moveThrough !== undefined,
  'no unrecorded owed v1 window move (credit >= anchor without a settled episode or a saved v1WindowMove: a move an earlier Host kept in memory, if one is owed, is lost on restart and the next over-cap turn is held)': !owedMove,
};
const failed = Object.entries(preconditions).filter(([, ok]) => !ok).map(([k]) => k);
console.log(JSON.stringify({
  stateId, sequence, version: raw.version, anchor: raw.anchor, reviewedThroughSequence: raw.reviewedThroughSequence,
  activeGeneration: raw.activeGeneration?.tag, pendingGeneration: raw.pendingGeneration?.tag ?? null,
  generations: Array.isArray(raw.generations) ? raw.generations.length : null,
  v1Pressure: raw.v1Pressure ?? null, v1WindowMove: raw.v1WindowMove ?? null, v1Gaps: raw.v1Gaps ?? [], writeJournal: raw.reviewWriteJournal == null ? null : 'present',
  unknownFields: unknown, preconditions, failed,
}, null, 2));
process.exit(failed.length ? 3 : 0);
