import { isDeepStrictEqual } from 'node:util';
import type { StoreCheck, StoredStates } from './host-api.js';
import type { PersistedBundleStrategyState, ResolvedBundleMemoryConfig } from './types.js';
import { BundleStore } from './bundle-store.js';
import { PublicationJournal, publicationRecordType } from './publication-journal.js';
import { readIdleScanCursor } from './review-runner.js';
import { storedStateFault } from './strategy.js';

/**
 * Whether the memory in a store whose sessions.json is missing is settled,
 * and is that of the bundle on disk: what the Host asks before it selects
 * that store again, and the preflight before such a start (StoreCheck).
 *
 * Every Review write is journaled in the state, and synced, before it is
 * sent, and the journal goes only once its effects are credited or
 * reconciled. So a state with no journal has no write in doubt. A Review
 * that was only reading leaves nothing behind, and a later one reads again.
 * All else the state can owe is a field of its own, and stops the selection:
 * an owed move or wake would act on a history that may not be the latest.
 * Publications by Git refs (gitPublication) are records and no state, and can
 * be held with no journal beside them, so they are asked for by themselves.
 *
 * Reads the bundle's dna/ (where the recipe pins it) and core/, and changes nothing.
 */
export function bundleMemoryStoreCheck(config: ResolvedBundleMemoryConfig): StoreCheck {
  return stored => {
    const [memory, timeline, scan] = ['okfy-state', 'v1-timeline', 'idle-scan']
      .map(name => `${stored.namespace}/bundle-memory:${name}`) as [string, string, string];
    return { covers: [memory, timeline, scan], unsettled: unsettled(stored, config, memory, timeline, scan) };
  };
}

function unsettled(stored: StoredStates, config: ResolvedBundleMemoryConfig, memory: string, timeline: string, scan: string): string[] {
  const state = stored.read(memory) as PersistedBundleStrategyState | null;
  if (state === null || state === undefined) return [`the store has no memory state ${memory}, so nothing binds it to this bundle`];
  if (typeof state !== 'object' || state.version !== 3 || !Array.isArray(state.activeFiles)) return ['the memory state is of another version'];
  const fault = storedStateFault(state, stored.sequence);
  if (fault !== null) return [`the memory state isn't sound (${fault})`];

  const why: string[] = [];
  if (config.ownerAdoption) why.push('the recipe has an ownerAdoption, which only an ordinary start may carry out');
  const bundle = new BundleStore(config);
  const dna = config.gitPublication ? null : bundle.loadVerifiedDna();
  if (dna && !dna.ok) why.push(`the bundle's DNA isn't what the recipe names (${dna.code})`);
  else if (dna && state.dnaSha256 !== dna.sha256) why.push("the memory state belongs to another bundle's DNA");
  else if (bundle.loadCoreSnapshot(dna?.text).sha256 !== (state.pendingGeneration ?? state.activeGeneration).coreSha256) {
    why.push(`the bundle's core/ isn't what the memory state last confirmed`);
  }

  if (state.reviewWriteJournal) why.push('a Memory Review write is on record whose effect was never settled');
  const publications = PublicationJournal.stored(stored.records(publicationRecordType(stored.namespace)), stored.namespace);
  if (publications.fault !== null) why.push(`the record of the memory's publications isn't sound (${publications.fault})`);
  else if (publications.held().length > 0) why.push('a publication of a Memory Review write is on record that was never settled');
  if (state.pendingGeneration) why.push(`the memory generation ${state.pendingGeneration.tag} waits to become active`);
  if (state.v1Pressure) why.push('the memory state holds a turn back until a Memory Review ends');
  // The move is dropped only when a later state is written; one the window is past is done.
  if (state.v1WindowMove && state.v1WindowMove.throughSequence >= state.anchor) why.push('the memory state owes a window move');
  if (state.v1HandoffWake) why.push('the memory state owes a wake');
  // Recorded entries stay in `owed` until the next one is added.
  const { next, owed, skipped } = state.v1Timeline ?? { next: 0, owed: [] };
  const written = stored.read(timeline) ?? [];
  if (!Array.isArray(written) || skipped || next !== written.length
    || owed.some(entry => !isDeepStrictEqual(written[entry.ordinal], entry))) {
    why.push("the memory timeline lacks entries that the memory state owes it, or doesn't match it");
  }
  const cursor = stored.read(scan) ?? null;
  if (cursor !== null && !isDeepStrictEqual(readIdleScanCursor(cursor), cursor)) why.push("the memory's idle scan cursor has another form");
  return why;
}
