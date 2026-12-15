import { AgentFramework } from '@animalabs/agent-framework';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages;
const replacements: Record<string, string> = {
  'node_modules/@animalabs/agent-framework': '0.34.0',
  'node_modules/@animalabs/chronicle': '0.6.0',
  'node_modules/@animalabs/context-manager': '0.27.0',
  'node_modules/@animalabs/membrane': '0.10.4',
};
for (const [path, entry] of Object.entries(lock) as [string, { version: string; optional?: boolean }][]) {
  if (!path) continue;
  const metadata = Bun.file(join(path, 'package.json'));
  if (entry.optional && !await metadata.exists()) continue;
  if ((await metadata.json()).version !== (replacements[path] ?? entry.version)) {
    throw new Error('Wrong fixture dependency version at ' + path);
  }
}
const af = realpathSync(import.meta.resolve('@animalabs/agent-framework').slice('file://'.length));
const hostRequire = createRequire(import.meta.url);
const afRequire = createRequire(af);
const cm = afRequire.resolve('@animalabs/context-manager');
const cmRequire = createRequire(cm);
for (const name of ['chronicle', 'context-manager', 'membrane']) {
  const dep = '@animalabs/' + name;
  const hostPath = realpathSync(hostRequire.resolve(dep));
  if (hostPath !== realpathSync(afRequire.resolve(dep)) ||
      (name !== 'context-manager' && hostPath !== realpathSync(cmRequire.resolve(dep)))) {
    throw new Error('Multiple resolutions for ' + dep);
  }
}
if (!af.endsWith('/src/index.ts') ||
  !readFileSync(join(dirname(af), 'framework.ts'), 'utf8').includes('async openPrivateMainRound(') ||
  typeof AgentFramework.prototype.openPrivateMainRound !== 'function') {
  throw new Error('Expected patched AF Bun source entry');
}
console.log('Pinned package versions, shared AF/CM/Membrane/Chronicle resolution and Bun opener verified');

if (['itinerary', 'viewer', 'startup-preview', 'gate-route', 'zulip', 'passive', 'native-plan', 'fictional-plan'].includes(process.argv[2]!)) {
  const membrane = realpathSync(import.meta.resolve('@animalabs/membrane').slice('file://'.length));
  if (!membrane.endsWith('/src/index.ts') ||
      createHash('sha256').update(readFileSync(join(dirname(membrane), 'providers/anthropic.ts'))).digest('hex') !==
        '2e485efa4549ff8b2a956dd9c363278bf0e462af7b2e5338efda3dc7e184d4a6') {
    throw new Error('Expected the pinned Membrane 0.10.4 Bun direct-transport companion');
  }
  console.log('Pinned Membrane 0.10.4 Bun direct-transport companion verified');
}
