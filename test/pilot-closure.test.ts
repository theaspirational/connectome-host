// Offline consistency of the committed Pilot closure (scripts/pilot/closure):
// the derived locks carry exactly the pinned stack, the Host lock still matches
// this package.json with those pins applied (so `npm ci` in materialize.sh
// accepts it), and the OKFy requirements are exact and hash-locked. Nothing is
// installed or fetched; scripts/pilot/closure/check.sh tests a real
// materialization.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const DIR = join(ROOT, 'scripts/pilot/closure');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

interface LockEntry { version?: string; resolved?: string; integrity?: string; dependencies?: Record<string, string> }
interface Lock { packages: Record<string, LockEntry> }

const pins = json(join(DIR, 'pins.json'));
const hostLock: Lock = json(join(DIR, 'host.package-lock.json'));
const afLock: Lock = json(join(DIR, 'af-build.package-lock.json'));
const AF = pins.agentFramework.name as string;
const STACK = Object.keys(pins.npm) as string[];

function copies(lock: Lock, name: string): Array<[string, LockEntry]> {
  return Object.entries(lock.packages).filter(([k]) => k === `node_modules/${name}` || k.endsWith(`/node_modules/${name}`));
}

describe('Pilot closure pins', () => {
  test('commits and digests are full-length hex', () => {
    for (const v of [pins.agentFramework.commit, pins.agentFramework.tree, pins.agentFramework.ancestor, pins.okfy.commit, pins.okfy.tree]) {
      expect(v).toMatch(/^[0-9a-f]{40}$/);
    }
    for (const name of STACK) expect(pins.npm[name].treeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(pins.agentFramework.tarballIntegrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
    expect(pins.agentFramework.installedTreeDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  // The candidate is not stock-Host-compatible; check.sh stock-differential runs exactly
  // these on a materialized tree. A renamed or deleted test would drop out of that gate
  // silently, so every entry must name a test its file still declares, and README.md
  // must list it.
  test('every stock differential entry names a test that exists, and README.md lists it', () => {
    const h = pins.hostCompatibility as { claim: string; knownFailures: Array<Record<string, string>>; controls: Array<Record<string, string>> };
    expect(h.claim).toStartWith('NOT stock-Host-compatible');
    expect(h.knownFailures.length).toBeGreaterThan(0);
    expect(h.controls.length).toBeGreaterThan(0);
    const readme = readFileSync(join(DIR, 'README.md'), 'utf8');
    for (const t of [...h.knownFailures, ...h.controls]) {
      const source = readFileSync(join(ROOT, t.file!), 'utf8');
      const quoted = (s: string) => [`'${s}'`, `'${s.replace(/'/g, "\\'")}'`, `"${s}"`, `\`${s}\``].some((q) => source.includes(q)) ||
        // a name built from a loop variable: `${kind} queued acceptance ...` for kind 'fork'
        source.includes('`${kind} ' + s.replace(/^(fork|spawn) /, '') + '`');
      expect(quoted(t.describe!) || source.includes(t.describe!)).toBe(true);
      expect(quoted(t.test!)).toBe(true);
      expect(readme).toContain(t.test!);
    }
    const check = readFileSync(join(DIR, 'check.sh'), 'utf8');
    // On by default: every run without gate names runs every execution gate.
    expect(check).toMatch(/^EXECUTION=\([^)]*\bstock-differential\b[^)]*\)$/m);
  });

  test('the Host lock installs one copy of each stack package, exactly as pinned', () => {
    for (const name of STACK) {
      const found = copies(hostLock, name);
      expect(found.map(([k]) => k)).toEqual([`node_modules/${name}`]);
      const [, entry] = found[0]!;
      expect(entry.version).toBe(pins.npm[name].version);
      expect(entry.integrity).toBe(pins.npm[name].integrity);
      expect(entry.resolved).toBe(`https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-${pins.npm[name].version}.tgz`);
    }
    const af = copies(hostLock, AF);
    expect(af.map(([k]) => k)).toEqual([`node_modules/${AF}`]);
    expect(af[0]![1]).toMatchObject({
      version: pins.agentFramework.version,
      resolved: `file:${pins.agentFramework.tarballPath}`,
      integrity: pins.agentFramework.tarballIntegrity,
    });
  });

  test('the AF build lock compiles AF against the same stack', () => {
    for (const name of STACK) {
      const found = copies(afLock, name);
      expect(found).toHaveLength(1);
      expect(found[0]![1]).toMatchObject({ version: pins.npm[name].version, integrity: pins.npm[name].integrity });
    }
    expect(copies(afLock, AF)).toHaveLength(0);
  });

  test('the Host lock root is this package.json with the pins applied (else run relock.sh)', () => {
    const pkg = json(join(ROOT, 'package.json'));
    const want = { ...pkg.dependencies };
    for (const name of STACK) want[name] = pins.npm[name].version;
    want[AF] = `file:${pins.agentFramework.tarballPath}`;
    const root = hostLock.packages['']! as LockEntry & { devDependencies?: Record<string, string> };
    expect(root.dependencies).toEqual(want);
    expect(root.devDependencies).toEqual(pkg.devDependencies);
  });

  test('every OKFy Python requirement is an exact, hash-locked pin', () => {
    const text = readFileSync(join(DIR, pins.okfy.requirements), 'utf8');
    const reqs = text.replace(/\s*\\\n\s*/g, ' ').split('\n').filter((l) => l && !l.startsWith('#'));
    expect(reqs.length).toBeGreaterThan(10);
    for (const line of reqs) {
      expect(line).toMatch(/^[A-Za-z0-9._-]+==[^\s;]+( ; [^-]+)? (--hash=sha256:[0-9a-f]{64} ?)+$/);
    }
    // OKFy itself comes from the pinned archive, never from an index.
    expect(reqs.some((l) => /^okfy(-mcp)?==/.test(l))).toBe(false);
    expect(reqs.some((l) => l.startsWith('mcp=='))).toBe(true);
  });
});
