import { BundleStore } from '../bundle-store.js';
import { readDnaManifest } from '../dna-manifest.js';
import { resolveBundleMemoryConfig } from '../types.js';

// The core snapshot digest the Host compares with a confirmed generation,
// under the bundle's current DNA (whose copies are left out of the core):
//   <bundle-root>           the on-disk core, as the Host reads it (ownerAdoption.core.from
//                           while the bundle is at its confirmed state);
//   <bundle-root> <commit>  the core committed at <commit> (ownerAdoption.core.to: the value
//                           the Host derives from that commit's tree, not from the working tree).
// A recipe with gitPublication needs neither: it takes a committed core by itself, and leaves no copy of the DNA out of it.
const args = process.argv.slice(2);
if (args.length !== 1 && args.length !== 2) {
  console.error('Usage: bun extensions/bundle-memory/scripts/core-digest.ts <bundle-root> [<full commit ID>]');
  process.exitCode = 1;
} else {
  try {
    const bundlePath = args[0]!;
    const dna = readDnaManifest(bundlePath);
    const store = new BundleStore(resolveBundleMemoryConfig({ bundlePath, dnaSha256: dna.sha256 }));
    const core = args[1] === undefined
      ? store.loadCoreSnapshot(dna.text)
      : store.coreSnapshotOfFiles(store.committedCoreFiles(args[1]), dna.text);
    console.log(core.sha256);
  } catch (err) {
    console.error(`Cannot digest core: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
