/** An agent's own code on disk: what is sealed, what a person is shown, and what counts as a yes. */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { show } from '../src/own-code/cli.js';
import { fitsTogether } from '../src/own-code/check.js';
import { crashes, isNotTheProgram, noteStart } from '../src/own-code/runs.js';
import { givesWay } from '../src/own-code/start.js';
import { endHost, watch } from '../src/own-code/watch.js';
import { bootId } from '../src/update/launcher.js';
import {
  approve, ask, askBack, buildApp, carry, diffOf, inRunningApp, isApproved, keep, KEPT_PARTS, makeSource, NEW_RELEASE, OwnCodeRefusal, ownBuildProblem, PARTS,
  prepareRoot, seal, sealProblem, sourceChanges, sourceDir, visible,
} from '../src/own-code/store.js';

const HOST = resolve(import.meta.dir, '..');
let dir: string, root: string, n = 0;
beforeAll(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'own-code-store-'))); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const put = (path: string, text: string | Buffer): void => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
/** A small released program. */
function release(name: string, files: Record<string, string> = {}): string {
  const app = join(dir, `${name}-${++n}`);
  for (const [path, text] of Object.entries({
    'src/index.ts': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n', 'src/gone.ts': 'gone\n', 'src/own-code/start.ts': 'start\n', 'extensions/e/index.ts': 'e\n', 'package.json': '{}\n',
    'dist/web/page.html': 'p\n', 'node_modules/other/index.js': 'o\n', 'node_modules/@animalabs/membrane/src/m.ts': 'm\n',
    'node_modules/@animalabs/agent-framework/package.json': '{}\n', 'node_modules/@animalabs/agent-framework/src/index.ts': 'af\n',
    'node_modules/@animalabs/context-manager/src/index.ts': 'cm\n', ...files,
  })) put(join(app, path), text);
  return app;
}
const source = (path: string): string => join(sourceDir(root), path);
beforeEach(() => {
  root = join(dir, `root-${++n}`);
  prepareRoot(root, release('app'), join(dir, 'data'));
  makeSource(root);
});

test('a build is the released program with the change in it, and nothing else is a file of its own', () => {
  put(source('host/src/index.ts'), 'one\nTWO\nthree\nfour\nfive\nsix\nseven\n');
  put(source('agent-framework/src/new.ts'), 'new\n');
  rmSync(source('host/src/gone.ts'));
  expect(sourceChanges(root)).toEqual(['agent-framework/src/new.ts', 'host/src/gone.ts', 'host/src/index.ts']);
  const { build } = seal(root, 'why');
  const app = buildApp(root, build);
  expect(readFileSync(join(app, 'src/index.ts'), 'utf-8')).toContain('TWO');
  expect(readFileSync(join(app, 'node_modules/@animalabs/membrane/src/m.ts'), 'utf-8')).toBe('m\n');
  expect(existsSync(join(app, 'src/gone.ts'))).toBe(false);
  const { changed, diff } = diffOf(root, build);
  expect(changed).toEqual(['agent-framework/src/new.ts', 'host/src/gone.ts', 'host/src/index.ts']);
  for (const line of ['-two', '+TWO', '+new', '-gone', '--- not in the release', '+++ removed']) expect(diff.split('\n')).toContain(line);
  expect(sealProblem(root, build)).toBeNull();
});

test('a yes is for one build, once: a build that is submitted again needs it anew', () => {
  put(source('host/src/index.ts'), 'mine\n');
  const { build } = seal(root, 'why');
  ask(root, build);
  expect(ownBuildProblem(root, build)).toBe('nobody approved it');
  approve(root, build, 'person');
  expect(ownBuildProblem(root, build)).toBeNull();
  expect(seal(root, 'another why').build).toBe(build);
  ask(root, build);
  expect(isApproved(root, build)).toBe(false);
});

test('files that change after they were sealed do not run, whatever is said about them', () => {
  put(source('host/src/index.ts'), 'mine\n');
  const { build } = seal(root, 'why');
  approve(root, build, 'person');
  const file = join(buildApp(root, build), 'src/index.ts');
  chmodSync(file, 0o644);
  writeFileSync(file, 'something else\n');
  expect(ownBuildProblem(root, build)).toBe('its files are not the ones that were sealed');
  rmSync(file);
  symlinkSync('/etc/hostname', file);
  expect(ownBuildProblem(root, build)).toContain("can't be checked");
});

test('the person sees what differs, not what the seal says does', () => {
  put(source('host/src/index.ts'), 'mine\n');
  put(source('context-manager/src/index.ts'), 'hidden\n');
  const { build } = seal(root, 'why'), sealed = join(root, 'releases', build, 'sealed.json');
  ask(root, build);
  writeFileSync(sealed, JSON.stringify({ ...JSON.parse(readFileSync(sealed, 'utf-8')), changed: ['host/src/index.ts'] }));
  expect(show(root).waiting!.changed).toEqual(['context-manager/src/index.ts', 'host/src/index.ts']);
  expect(show(root).waiting!.diff).toContain('+hidden');
});

test('what hides in a line is spelled out', () => {
  put(source('host/src/index.ts'), 'a\u202Eb\u001b[2Kc\rd\n');
  const { build } = seal(root, 'why\u001b[2J');
  ask(root, build);
  const { diff, why } = show(root).waiting!;
  // The diff of a Mac begins a new line after a carriage return.
  expect(diff).toMatch(/a\\u\{202e\}b\\u\{1b\}\[2Kc\\u\{d\}(\n\+)?d/);
  expect(why).toBe('why\\u{1b}[2J');
  expect(visible('ok\n\tї')).toBe('ok\n\tї');
  // Valid in a name, or nothing at all, and shown as nothing or as a space.
  expect(visible('a\u3164b\uFE0Fc\u2800d\u00A0e\u200Bf')).toBe('a\\u{3164}b\\u{fe0f}c\\u{2800}d\\u{a0}e\\u{200b}f');
});

test('what a person could not read, or the way back rests on, is refused', () => {
  const refused = (why: string): void => { expect(() => seal(root, 'why')).toThrow(OwnCodeRefusal); expect(() => seal(root, 'why')).toThrow(why); };
  refused('Nothing in the working copy differs');
  put(source('host/src/own-code/start.ts'), 'mine\n');
  refused('stay as released');
  makeSource(root);
  put(source('host/src/image.bin'), Buffer.from([0, 1, 2]));
  refused('not plain UTF-8 text');
  makeSource(root);
  symlinkSync('/etc/passwd', source('host/src/link.ts'));
  refused('neither a plain file nor a folder');
});

test('everything that the start, its watcher and the person\'s command load stays as released', () => {
  const transpiler = new Bun.Transpiler({ loader: 'ts' }), seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const { path } of transpiler.scanImports(readFileSync(file, 'utf-8'))) if (path.startsWith('.')) walk(join(dirname(file), path.replace(/\.js$/, '.ts')));
  };
  for (const entry of ['start', 'watch', 'cli']) walk(join(HOST, 'src', 'own-code', `${entry}.ts`));
  const loose = [...seen].map((file) => `host/${relative(HOST, file)}`).filter((path) => !KEPT_PARTS.some((kept) => kept.endsWith('/') ? path.startsWith(kept) : path === kept));
  expect(loose).toEqual([]);
  for (const kept of KEPT_PARTS) expect(existsSync(join(HOST, kept.replace('host/', '')))).toBe(true);
  for (const [, path] of PARTS) expect(existsSync(join(HOST, path))).toBe(true);
});

test('a change goes into a new release: untouched files as they were, both changes of one file together, and a clash between marks', () => {
  put(source('host/src/index.ts'), 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\n');
  put(source('extensions-less.md'), '');
  put(source('context-manager/src/index.ts'), 'mine\n');
  put(source('agent-framework/src/new.ts'), 'new\n');
  rmSync(source('host/src/gone.ts'));
  const { build } = seal(root, 'why');
  approve(root, build, 'person');
  prepareRoot(root, release('newer', { 'src/index.ts': 'one\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n', 'node_modules/@animalabs/context-manager/src/index.ts': 'theirs\n' }), join(dir, 'data'));
  expect(ownBuildProblem(root, build)).toBe(NEW_RELEASE);
  expect(carry(root, build)).toEqual(['context-manager/src/index.ts']);
  expect(readFileSync(source('host/src/index.ts'), 'utf-8')).toBe('ONE\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n');
  expect(readFileSync(source('agent-framework/src/new.ts'), 'utf-8')).toBe('new\n');
  expect(existsSync(source('host/src/gone.ts'))).toBe(false);
  const clash = readFileSync(source('context-manager/src/index.ts'), 'utf-8');
  for (const text of ['<<<<<<< the new release', 'theirs', 'mine', '>>>>>>> your change']) expect(clash).toContain(text);
});

test('what makes a start go back', () => {
  put(source('host/src/index.ts'), 'mine\n');
  const { build } = seal(root, 'why');
  expect(givesWay(root, build, true)!.why).toBe('nobody approved it');
  approve(root, build, 'person');
  expect(givesWay(root, build, true)).toBeNull();
  expect(givesWay(root, build, false)!.by).toBe('person');
  // A start without a proper end, by a process that is gone.
  noteStart(root, build);
  expect(crashes(root, build)).toBe(1);
  expect(givesWay(root, build, true)!.why).toBe('it ended by itself before you confirmed it');
  keep(root, build);
  expect(givesWay(root, build, true)).toBeNull();
  noteStart(root, build);
  noteStart(root, build);
  expect(givesWay(root, build, true)!.why).toBe('it ended by itself 3 times in a row');
  // A start that the memory or the settings refuse is noted as a proper end: no program would have started.
  expect([isNotTheProgram(new Error('x', { cause: Object.assign(new Error('y'), { notTheProgram: true }) })), isNotTheProgram(new Error('x'))]).toEqual([true, false]);
  expect(givesWay(root, build, true, new Date(Date.now() + 31 * 60_000))).toBeNull();
  askBack(root, 'the person asked for it', 'person');
  expect(givesWay(root, build, true)).toEqual({ why: 'the person asked for it', by: 'person' });
});

test('an extension of the released program loads from the build that runs, and any other from where it is', () => {
  put(source('host/src/index.ts'), 'mine\n');
  const { build } = seal(root, 'why'), app = buildApp(root, build), released = resolve(join(root, 'releases', 'release'), readFileSync(join(root, 'releases', 'release', 'host'), 'utf-8').trim());
  expect(inRunningApp(join(released, 'extensions/e/index.ts'), app)).toBe(join(app, 'extensions/e/index.ts'));
  expect(inRunningApp('/elsewhere/e.ts', app)).toBe('/elsewhere/e.ts');
  expect(inRunningApp(join(released, 'extensions/e/index.ts'), released)).toBe(join(released, 'extensions/e/index.ts'));
});

test('links in the released program are fine, and one more file of the Finder changes nothing', () => {
  const app = release('linked');
  mkdirSync(join(app, 'node_modules/.bin'));
  symlinkSync('../other/index.js', join(app, 'node_modules/.bin/other'));
  symlinkSync('other', join(app, 'node_modules/alias'));
  prepareRoot(root, app, join(dir, 'data'));
  put(source('host/src/index.ts'), 'mine\n');
  const { build } = seal(root, 'why');
  expect(sealProblem(root, build)).toBeNull();
  expect(readFileSync(join(buildApp(root, build), 'node_modules/alias/index.js'), 'utf-8')).toBe('o\n');
});

test('a released program that cannot be read is a reason to go back, not to stop', () => {
  put(source('host/src/index.ts'), 'mine\n');
  const { build } = seal(root, 'why');
  approve(root, build, 'person');
  prepareRoot(root, dir, join(dir, 'data'));
  writeFileSync(join(root, 'releases', 'release', 'host'), `${join(dir, 'gone')}\n`);
  expect(givesWay(root, build, true)!.why).toContain("can't be checked");
});

test('a build that was left half written is put there again', () => {
  put(source('host/src/index.ts'), 'mine\n');
  const { build } = seal(root, 'why'), file = join(buildApp(root, build), 'src/index.ts');
  chmodSync(file, 0o644);
  writeFileSync(file, '');
  expect(seal(root, 'why').build).toBe(build);
  expect(sealProblem(root, build)).toBeNull();
});

test('a fresh copy keeps the one before, also where its README is gone', () => {
  put(source('host/src/index.ts'), 'mine\n');
  rmSync(source('README.md'));
  expect(sourceChanges(root)).toEqual(['host/src/index.ts']);
  makeSource(root);
  expect(readFileSync(join(root, 'source.before/host/src/index.ts'), 'utf-8')).toBe('mine\n');
  rmSync(source('host/extensions'), { recursive: true });
  expect(sourceChanges(root)).toEqual(['host/extensions/e/index.ts']);
});

test('the agent is not told what stands in a file outside the program', async () => {
  const secret = join(dir, 'secret.env');
  writeFileSync(secret, 'TOKEN=12345:abcdef\n');
  put(source('host/src/index.ts'), `import x from ${JSON.stringify(secret)} with { type: 'json' };\nconsole.log(x);\n`);
  const fault = await fitsTogether(root, seal(root, 'why').build, []);
  expect(fault).toContain('is no part of the program');
  expect(fault).not.toContain('abcdef');
  put(source('host/src/index.ts'), "import { nothing } from './gone.js';\nconsole.log(nothing);\n");
  const own = await fitsTogether(root, seal(root, 'why').build, []);
  expect(own).toContain('nothing');
  expect(own).toContain('src/index.ts');
});

test('the way back ends this host alone, and gives the agent the time of its turn', async () => {
  const sleeper = Bun.spawn(['sleep', '30']);
  const lock = (bootId: string | null): void => writeFileSync(join(root, 'lock.json'), JSON.stringify({ v: 1, pid: sleeper.pid, bootId, at: '' }));
  try {
    lock('another boot');
    expect(await endHost(root, sleeper.pid, 0)).toBe(false);
    lock(bootId());
    expect(await endHost(root, sleeper.pid, 0)).toBe(false);
    expect(sleeper.exitCode).toBeNull();
    put(source('host/src/index.ts'), 'mine\n');
    const { build } = seal(root, 'why');
    askBack(root, 'you asked for it', 'agent');
    const since = Date.now();
    await watch(root, build, sleeper.pid, { confirm: 2_000, stop: 0 });
    expect(Date.now() - since).toBeGreaterThan(1_900);
  } finally { sleeper.kill(); }
});
