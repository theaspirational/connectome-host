// The private directory of OKFy's clones (okfy.ts, publicationScratchPath): where it is, what the Host makes, takes and refuses,
// and the clones that killed processes left. The last part runs OKFy's real core and MCP adapter and needs
// OKFY_PUBLICATION_PYTHON (as bundle-memory-git-publication.test.ts). Fictional data only; no provider, network or credentials.
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { readDnaManifest } from '../extensions/bundle-memory/dna-manifest.js';
import { openReviewMemory, publicationScratchPath } from '../extensions/bundle-memory/okfy.js';
import { isolateOrdinaryConnector } from '../extensions/bundle-memory/ordinary-connectors.js';
import { BundleMemoryStrategy } from '../extensions/bundle-memory/strategy.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';

const PYTHON = process.env.OKFY_PUBLICATION_PYTHON ?? '';
if (PYTHON && !existsSync(PYTHON)) throw new Error('OKFY_PUBLICATION_PYTHON names no file');
const mode = (path: string) => lstatSync(path).mode & 0o7777;

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-scratch-'))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('the path', () => {
  test('is in the system\'s temporary directory, of this user and bundle, and the same however the bundle is named', () => {
    const [a, b] = [join(root, 'a'), join(root, 'b')];
    for (const dir of [a, b]) mkdirSync(dir);
    symlinkSync(a, join(root, 'link'));
    const path = publicationScratchPath(a);
    expect([dirname(path), basename(path)]).toEqual([realpathSync(tmpdir()), expect.stringMatching(new RegExp(`^okfy-publication-${process.getuid!()}-[0-9a-f]{32}$`))]);
    expect([publicationScratchPath(a), publicationScratchPath(join(root, 'link'))]).toEqual([path, path]);
    expect(publicationScratchPath(b)).not.toBe(path);
    // Only named, not made.
    expect(existsSync(path)).toBe(false);
    expect(() => publicationScratchPath(realpathSync(tmpdir()))).toThrow('inside the bundle');
  });

  test('may not be named by an ordinary connector', () => {
    const scratch = join(root, 'scratch');
    const of = (arg: string) => () => isolateOrdinaryConnector({ id: 'files', toolPrefix: 'files', command: '/usr/bin/true', args: [arg] }, 'open',
      [join(root, 'bundle'), join(root, 'store'), scratch]);
    expect(of(join(scratch, 'okfy-plan-x'))).toThrow('private clones');
    expect(of(`--dir=${scratch}`)).toThrow('private clones');
    expect(of(`DIR=${scratch}`)).toThrow('private clones');
    // Relative ones are of the directory the connector runs in, the Host's.
    expect(of(relative(process.cwd(), scratch))).toThrow('private clones');
    expect(of(`--dir=${relative(process.cwd(), scratch)}`)).toThrow('private clones');
    expect(of(join(root, 'other'))).not.toThrow();
    expect(of(`--dir=${join(root, 'other')}`)).not.toThrow();
  });
});

describe('what the Host makes, takes and refuses', () => {
  /** The directory is looked at before the child is started; `false` starts nothing that speaks. */
  const prepare = (scratch: string) => openReviewMemory({ id: 'memory', command: '/usr/bin/false', args: [], env: {} },
    { journal: () => null, scratch }).then(() => 'taken', (err: Error) => err.message.includes('mode 0700') ? 'refused' : 'taken');

  test('a new one has mode 0700, also below a parent with setgid, whose other entries and mode stay', async () => {
    chmodSync(root, 0o2700);
    mkdirSync(join(root, 'beside'));
    expect(mode(join(root, 'beside')) & 0o2000).toBe(0o2000);   // this file system does hand the bit on
    const scratch = join(root, 'scratch');
    for (let i = 0; i < 2; i++) expect([await prepare(scratch), mode(scratch)]).toEqual(['taken', 0o700]);
    expect([mode(root), mode(join(root, 'beside')) & 0o2000]).toEqual([0o2700, 0o2000]);
  });

  test('one that is there and not private is refused and left as it is', async () => {
    for (const bits of [0o755, 0o2700, 0o1700, 0o500]) {
      const scratch = join(root, `mode-${bits}`);
      mkdirSync(scratch);
      chmodSync(scratch, bits);
      expect([await prepare(scratch), mode(scratch)]).toEqual(['refused', bits]);
    }
    const real = join(root, 'real');
    mkdirSync(real, { mode: 0o700 });
    for (const [name, target] of [['link', real], ['dangling', join(root, 'nowhere')]] as const) {
      symlinkSync(target, join(root, name));
      expect(await prepare(join(root, name))).toBe('refused');
      expect(lstatSync(join(root, name)).isSymbolicLink()).toBe(true);
    }
    expect([existsSync(join(root, 'nowhere')), readdirSync(real)]).toEqual([false, []]);
    writeFileSync(join(root, 'file'), 'x', { mode: 0o700 });
    expect(await prepare(join(root, 'file'))).toBe('refused');
  });

  test('another user\'s is refused, though it is a directory with mode 0700', async () => {
    const scratch = join(root, 'scratch');
    mkdirSync(scratch, { mode: 0o700 });
    const getuid = process.getuid!;
    // No second user is needed: this process says that it is another one than the directory's.
    process.getuid = () => getuid() + 1;
    try {
      expect(await prepare(scratch)).toBe('refused');
    } finally {
      process.getuid = getuid;
    }
    expect([await prepare(scratch), mode(scratch)]).toEqual(['taken', 0o700]);
  });
});

describe.skipIf(!PYTHON)('clones that are left, with the real OKFy', () => {
  const env = () => ({
    ...PROGRAMS, HOME: root, TMPDIR: root, LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  });

  test('at a start the clone of a killed process goes; one that is worked in, and one that is not proven OKFy\'s, stay', async () => {
    const [bundle, scratch] = [join(root, 'pack/bundle'), join(root, 'scratch')];
    mkdirSync(dirname(bundle));
    mkdirSync(scratch, { mode: 0o700 });
    const git = (...args: string[]) => execFileSync('git', ['-C', bundle, ...args], { encoding: 'utf8', env: env() });
    execFileSync(PYTHON, ['-B', join(import.meta.dir, 'fixtures/okfy-publication-stdio.py'), 'provision', bundle, resolve(import.meta.dir, '../extensions/bundle-memory/pilots')],
      { env: env(), stdio: ['ignore', 'ignore', 'inherit'] });
    const clones = () => readdirSync(scratch).sort();
    const settled: string[] = [];
    /** Another OKFy process with a plan open. */
    const holder = async () => {
      const before = clones();
      const child = Bun.spawn([PYTHON, '-B', '-c', 'import sys, time, uuid\nfrom pathlib import Path\nfrom okfy.bundle import Bundle\nfrom okfy.plan import Plan\n' +
        'plan, _ = Plan.begin(Bundle(Path(sys.argv[1])), Path(sys.argv[2]), str(uuid.uuid4()), actor="agent:fixture")\nprint("open", flush=True)\ntime.sleep(50)',
      bundle, scratch], { env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' });
      children.push(child);
      await child.stdout.getReader().read();
      return { clone: clones().find(name => !before.includes(name))!, end: async () => { child.kill('SIGKILL'); await child.exited; } };
    };
    const children: Array<{ kill(signal: 'SIGKILL'): void; exited: Promise<number> }> = [];
    /** The clones after the look at a start, once those of `gone` are not there any more. */
    const startAndLook = async (gone: string) => {
      const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({ bundlePath: bundle, dnaSha256: readDnaManifest(bundle).sha256, gitPublication: true }));
      coordinator.bindRuntime('Synthetic', () => {});
      const strategy = new BundleMemoryStrategy(coordinator, 'synthetic-model');
      const path = join(root, 'store');
      const store = existsSync(path) ? JsStore.open({ path }) : JsStore.create({ path });
      coordinator.reviewOpener = () => openReviewMemory({ id: 'memory', command: PYTHON, args: ['-B', '-m', 'okfy_mcp', 'serve', bundle], env: env(), requestTimeoutMs: 20_000 },
        { journal: () => coordinator.publications, scratch, ledgerBeforeWrite: async () => await coordinator.ledgerBeforeWrite?.() ?? null });
      await strategy.initialize({ store, namespace: 'scratch', messageStore: { getAll: () => [] } } as never);
      try {
        coordinator.reviewMemory = await coordinator.reviewOpener();
        await strategy.releasePublications();
        // OKFy's lock is taken for the cleanup, and this client's own look waits for that instead of meeting it.
        expect(await coordinator.reviewMemory.publications!.ledger()).toMatchObject({ state: 'valid' });
        for (let i = 0; i < 200 && clones().some(name => name === gone || !settled.includes(name)); i++) await Bun.sleep(50);
        expect([coordinator.hasUnreconciledWrite(), coordinator.reviewMemory.publications!.lost()]).toEqual([false, false]);
        const left = clones();
        expect(left).not.toContain(gone);
        // The same client can open a plan afterwards, and its own clone goes with it.
        await (await coordinator.reviewMemory.openPlan!(crypto.randomUUID())).discard();
        expect(clones()).toEqual(left);
        return left;
      } finally {
        coordinator.setStopped(true);
        strategy.detach();
        await coordinator.closeReviewWriter();
        store.close();
      }
    };
    try {
      const dead = await holder();
      await dead.end();
      const active = await holder();      // began after it, and removes it already: OKFy does so at each begin
      expect(clones()).toEqual([active.clone]);
      const killed = await holder();
      await killed.end();
      const unproven = `okfy-plan-${'0'.repeat(32)}`;
      mkdirSync(join(scratch, unproven), { mode: 0o700 });
      writeFileSync(join(scratch, unproven, 'note'), 'Somebody\'s.');
      const [at, status] = [git('rev-parse', 'main'), git('status', '--porcelain')];
      settled.push(active.clone, unproven);
      expect(clones()).toEqual([active.clone, killed.clone, unproven].sort());
      expect(await startAndLook(killed.clone)).toEqual([active.clone, unproven].sort());
      expect(existsSync(join(scratch, active.clone, 'bundle/core/identity.md'))).toBe(true);
      await active.end();
      expect(await startAndLook(active.clone)).toEqual([unproven]);
      expect([git('rev-parse', 'main'), git('status', '--porcelain'), readdirSync(join(scratch, unproven))]).toEqual([at, status, ['note']]);
    } finally {
      for (const child of children) { child.kill('SIGKILL'); await child.exited; }
    }
  }, 60_000);
});
