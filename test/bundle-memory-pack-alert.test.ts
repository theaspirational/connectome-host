import './bundle-memory-host.js';
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';

function fixture(t: TestContext) {
  const bundlePath = realpathSync(mkdtempSync(join(tmpdir(), 'pack-alert-')));
  t.after(() => rmSync(bundlePath, { recursive: true, force: true }));
  const sample = new URL('../extensions/bundle-memory/pilots/', import.meta.url);
  const seed = new URL('dna/10-discipline.md', sample);
  const path = join(bundlePath, 'dna/10-discipline.md');
  cpSync(new URL('dna/', sample), join(bundlePath, 'dna'), { recursive: true });
  const recipe = JSON.parse(readFileSync(new URL('pilot-recipe.sample.json', sample), 'utf8'));
  const config = resolveBundleMemoryConfig({ ...recipe.extensions['bundle-memory'].config, bundlePath });
  assert.match(config.dnaSha256 ?? '', /^[0-9a-f]{64}$/);
  const c = new BundleMemoryCoordinator(config);
  const alerts: string[] = [];
  c.bindRuntime('Synthetic', kind => alerts.push(kind));
  const dna = c.refreshAndVerifyDna();
  assert.ok(dna.ok);
  const core = c.loadDiskCore(dna.text);
  c.installActiveCore(core, dna.sha256);
  c.setActiveGeneration({ ...c.getActiveGeneration(), coreSha256: core.sha256 });
  const valid = { system: c.gatherPack() };
  // Another generation's pack: the same DNA, another core.
  const wrong = { system: valid.system + '\n\n## core/other-generation.md\nA core file of another generation.' };
  return { bundlePath, seed, path, c, alerts, valid, wrong, dna, file: config.dnaAlertKind };
}

const pack = 'bundle-pack-unavailable';
const omission = 'bundle-request-dna-missing';
const disk = 'bundle-disk-core-unavailable';

test('formatted DNA omission is independent of file verification and wrong generation', t => {
  const { c, valid, wrong, alerts, path, seed, file } = fixture(t);
  c.assertProviderPack(valid); // healthy startup is not a recovery
  const omit = () => c.assertProviderPack({ system: 'no rules here' });
  assert.throws(omit, /missing from formatted request/);
  assert.throws(omit, /missing from formatted request/);
  unlinkSync(path);
  assert.throws(() => c.assertProviderPack(valid), /Verified DNA unavailable/);
  copyFileSync(seed, path);
  assert.ok(c.refreshAndVerifyDna().ok);
  assert.equal(c.gatherPack(), valid.system);
  const prefix = [omission, file, file + '-clear'];
  assert.deepEqual(alerts, prefix);

  // DNA is back in the request, but the independently checked generation is wrong.
  assert.throws(() => c.assertProviderPack(wrong), /Incorrect memory generation/);
  assert.throws(() => c.assertProviderPack(wrong), /Incorrect memory generation/);
  assert.deepEqual(alerts, [...prefix, omission + '-clear', pack]);
  assert.throws(omit, /missing from formatted request/);
  c.assertProviderPack(valid);
  c.assertProviderPack(valid);
  assert.deepEqual(alerts, [...prefix, omission + '-clear', pack, omission, omission + '-clear', pack + '-clear']);
});

test('only matching confirmed disk bytes clear the disk incident, not a valid active request', t => {
  const { c, valid, wrong, alerts, bundlePath, dna } = fixture(t);
  const dir = join(bundlePath, 'core');
  mkdirSync(dir);
  const changed = join(dir, 'external.md');
  writeFileSync(changed, 'Unconfirmed.');
  for (let i = 0; i < 2; i++) {
    assert.throws(() => c.confirmedDiskCore(), /Out-of-band core change/);
    c.assertProviderPack(valid);
    assert.deepEqual(alerts, [disk]);
  }
  assert.throws(() => c.assertProviderPack(wrong), /Incorrect memory generation/);
  unlinkSync(changed);
  c.loadDiskCore(dna.text); // a successful read alone is not confirmation
  assert.deepEqual(alerts, [disk, pack]);
  c.confirmedDiskCore();
  c.confirmedDiskCore();
  assert.deepEqual(alerts, [disk, pack, disk + '-clear']);
  c.assertProviderPack(valid);
  writeFileSync(changed, Buffer.from([0xff]));
  assert.throws(() => c.confirmedDiskCore(), /Cannot read core snapshot/);
  assert.deepEqual(alerts, [disk, pack, disk + '-clear', pack + '-clear', disk]);
});
