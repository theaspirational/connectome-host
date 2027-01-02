/**
 * The agent goes back to a release whose recipe pins the DNA (gitPublication before a change of the DNA was taken up by itself).
 * That Host starts only where the pin, the files of dna/ and the digest in the memory state are one and the same, and the DNA may
 * have changed since. So the recipe of that release gets the digest of the files as they are now; the memory state has it
 * already, since a running Host notes the newest committed DNA each time it looks, and as it stops (noteCommittedDna).
 *
 * Called by the launcher of the release that the agent goes back from (src/update/launcher.ts, readyToGoBack), once it is settled
 * which data the older one starts on.
 */
import { SessionManager } from '../../src/session-manager.js';
import { BundleStore } from './bundle-store.js';
import { committedDna, dnaDraft } from './dna-in-use.js';
import { readDnaManifest } from './dna-manifest.js';
import { sessionBundlePath } from './session-bundle.js';

/** Changes the older release's `recipe` where it has to, and says whether it did. Throws where that release can't use the DNA as it is. */
export default function goingBack(recipe: unknown, dataDir: string): boolean {
  const config = (recipe as { extensions?: { 'bundle-memory'?: { config?: Record<string, unknown> } } } | null)?.extensions?.['bundle-memory']?.config;
  if (config?.gitPublication !== true || typeof config.dnaSha256 !== 'string' || typeof config.bundlePath !== 'string') return false;
  const bundlePath = sessionBundlePath(config.bundlePath, new SessionManager(dataDir).getActiveSession()?.memory);
  const store = new BundleStore({ bundlePath });
  const committed = committedDna(store, store.gitHead(), null, null), wrong = committed.faults[0] ?? dnaDraft(store, committed);
  if (wrong !== undefined && wrong !== null) {
    throw new Error(`it starts only on DNA that is committed and can be used, and in ${bundlePath} that isn't so (${wrong}). Put it right and commit, then go back`);
  }
  const { sha256 } = readDnaManifest(bundlePath);
  if (config.dnaSha256 === sha256) return false;
  config.dnaSha256 = sha256;
  return true;
}
