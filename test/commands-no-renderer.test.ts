import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';

// The resident imports commands before deciding whether to start a terminal.
// A fresh process prevents module caches in other tests from hiding a load.
test('resident commands work without loading the OpenTUI native renderer', () => {
  const probe = spawnSync(process.execPath, ['--no-install', '-e', `
    const { exactTokens } = await import('./src/commands.ts');
    const renderer = Object.keys(require.cache).includes(require.resolve('@opentui/core'));
    console.log(JSON.stringify({ formatted: exactTokens(150000), renderer }));
  `], { cwd: import.meta.dir + '/..', encoding: 'utf8', timeout: 20000 });
  if (probe.status !== 0) throw new Error(probe.stderr || String(probe.error ?? probe.signal));
  expect(JSON.parse(probe.stdout)).toEqual({ formatted: '150.0k', renderer: false });
}, 25000);
