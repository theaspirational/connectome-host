import { readDnaManifest } from '../../extensions/bundle-memory/dna-manifest.js';

if (process.argv.length !== 3) {
  console.error('Usage: bun scripts/pilot/dna-digest.ts <bundle-root>');
  process.exitCode = 1;
} else {
  try {
    console.log(readDnaManifest(process.argv[2]!).sha256);
  } catch (err) {
    console.error(`Cannot pin DNA: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
