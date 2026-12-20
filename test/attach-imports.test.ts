import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';

test('the attached terminal loads OpenTUI without the resident framework or store', () => {
  // Probe in a new process so another test cannot have loaded these already.
  const child = spawnSync(process.execPath, ['--no-install', '-e', `
    await import('./src/attach.ts');
    const loaded = Object.keys(require.cache);
    const has = (name) => loaded.includes(require.resolve(name));
    console.log(JSON.stringify({
      renderer: has('@opentui/core'),
      framework: has('@animalabs/agent-framework'),
      store: has('@animalabs/chronicle'),
    }));
  `], { cwd: import.meta.dir + '/..', encoding: 'utf8', timeout: 20000 });
  if (child.status !== 0) throw new Error(child.stderr || String(child.error ?? child.signal));
  expect(JSON.parse(child.stdout)).toEqual({ renderer: true, framework: false, store: false });
}, 25000);
