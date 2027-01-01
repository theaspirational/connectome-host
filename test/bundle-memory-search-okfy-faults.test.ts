// An ordinary search when OKFy, a page or the query is not as expected, through the agent's memory tools
// (memory-tools.ts). A stand-in OKFy where OKFy itself fails; the real one for what it finds. No provider or network.
import { PROGRAMS } from './fixtures/programs.js';
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { memoryTools, type Answer } from './fixtures/memory-tools.js';
import { OKFY_PYTHON } from './fixtures/okfy-search.js';

let root: string;
let bundle: string;
let okfy: string;
const readers: Array<{ stop(): Promise<void> }> = [];
const env = { ...PROGRAMS, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (...args: string[]) => execFileSync('git', ['-C', bundle, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env }).trim();
const write = (rel: string, text: string) => {
  mkdirSync(dirname(join(bundle, rel)), { recursive: true });
  writeFileSync(join(bundle, rel), text);
};
const commit = () => { git('add', '-A'); git('commit', '-q', '-m', 'x'); };

function reader(readMain: boolean, idleMs?: number) {
  const tools = memoryTools({ root: bundle, readMain, tools: ['okfy_query', 'okfy_show', 'okfy_overview'],
    server: { id: 'memory', command: okfy, args: ['serve', bundle], env: { ...env, HOME: root, TMPDIR: root } } }, idleMs);
  readers.push(tools);
  return { ...tools, found: async (text: string, more: object = {}): Promise<Answer[]> => (await tools.ok('okfy_query', { text, ...more })).results };
}
const ids = (results: Answer[]) => results.map(result => result.id);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-search-faults-')));
  bundle = join(root, 'bundle');
  okfy = join(root, 'okfy');
  write('meta/purpose.md', '---\ntype: Purpose\ntitle: p\n---\np\n');
  write('notes/a.md', '---\ntype: note\ntitle: Garden\n---\nRoses.\n');
  git('init', '-q', '-b', 'main');
  commit();
});
afterEach(async () => {
  for (const one of readers.splice(0)) await one.stop();
  rmSync(root, { recursive: true, force: true });
});

describe('OKFy that fails while the agent works', () => {
  /** Counts its starts; `onCall`: what it does with a tools/call. */
  const standIn = (onCall: string) => writeFileSync(okfy, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync('${root}/starts', 'x');
const start = (await Bun.file('${root}/starts').text()).length;
let ready = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const say = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  if (method === 'notifications/initialized') ready = true;
  else if (method === 'initialize') say({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'okfy', version: '0' } });
  else if (method === 'tools/list') say({ tools: [{ name: 'okfy_query' }] });
  else if (method === 'tools/call' && ready) {
    const { name, arguments: input } = params;
    const text = value => say({ content: [{ type: 'text', text: JSON.stringify(value) }] });
    const answer = () => text({ results: [{ id: 'notes/a', score: 1, excerpt: 'Garden' }], prefix: input.prefix, commit: input.commit });
    ${onCall}
  }
}`, { mode: 0o700 });
  const starts = () => readFileSync(join(root, 'starts'), 'utf8').length;

  for (const readMain of [false, true]) {
    const mode = readMain ? ' (gitPublication)' : '';
    test(`stops in a search: another one is started for it, and the agent sees only the answer${mode}`, async () => {
      standIn('if (start === 1) process.exit(1); answer();');
      const r = reader(readMain);
      expect(ids(await r.found('garden'))).toEqual(['notes/a']);
      expect(starts()).toBe(2);
    });

    test(`stops in every search: the agent is told, the other reads go on, and the next search starts OKFy again${mode}`, async () => {
      standIn('if (start < 3) process.exit(1); answer();');
      const r = reader(readMain);
      expect(await r.no('okfy_query', { text: 'garden' })).toContain('the search did not run (OKFy stopped)');
      expect((await r.raw('okfy_overview', {})).isError).toBe(false);
      expect(starts()).toBe(2);
      expect(ids(await r.found('garden'))).toEqual(['notes/a']);
      expect(starts()).toBe(3);
    });

    test(`cannot be started for a while: only a search fails, and it works again once OKFy is there${mode}`, async () => {
      const r = reader(readMain);
      expect(await r.no('okfy_query', { text: 'garden' })).toContain('the search did not run (OKFy could not be started)');
      writeFileSync(okfy, '#!/bin/sh\nexit 3\n', { mode: 0o700 });
      expect(await r.no('okfy_query', { text: 'garden' })).toContain('the search did not run (OKFy could not be started)');
      expect((await r.raw('okfy_overview', {})).isError).toBe(false);
      standIn('answer();');
      expect(ids(await r.found('garden'))).toEqual(['notes/a']);
    });
  }

  test('stops in a show it was asked for: another one is started for it; when none can be, the page is not called absent', async () => {
    standIn("if (start === 1) process.exit(1); text({ id: 'notes/a', content: 'Roses.' });");
    const r = reader(false);
    expect((await r.raw('okfy_show', { concept_id: 'notes/a' })).text).toContain('Roses.');
    standIn('process.exit(1);');
    await r.stop();
    expect(await reader(false).no('okfy_show', { concept_id: 'notes/a' })).toContain('this does not say that it is absent');
  });
});

describe.skipIf(!OKFY_PYTHON)('OKFy as it is served', () => {
  beforeEach(() => writeFileSync(okfy, `#!/bin/sh\nexec '${OKFY_PYTHON}' -B -m okfy_mcp "$@"\n`, { mode: 0o700 }));

  for (const readMain of [false, true]) {
    test(`a line separator in a page, and half a surrogate pair in the query, leave no search without an answer${readMain ? ' (gitPublication)' : ''}`, async () => {
      write('notes/pasted.md', '---\ntype: note\ntitle: Pasted\n---\nTulips \u2028 and \u2029 lilies \u0085.\n');
      commit();
      const r = reader(readMain);
      expect(await r.found('tulips')).toMatchObject([{ id: 'notes/pasted', excerpt: expect.stringContaining('Tulips \u2028 and \u2029 lilies') }]);
      expect((await r.raw('okfy_show', { concept_id: 'notes/pasted' })).text).toContain('lilies');
      expect(ids(await r.found('\ud83c tulips \udf37'))).toEqual(['notes/pasted']);
    }, 60_000);
  }

  test('a page with a title or description of another kind hides no other page', async () => {
    write('notes/day.md', '---\ntype: note\ntitle: 2026-12-15\ndescription: 5\n---\nRoses.\n');
    write('notes/list.md', '---\ntype: note\ntitle: [a, b]\ndescription: {a: 1}\n---\nRoses.\n');
    commit();
    expect(ids(await reader(true).found('roses')).sort()).toEqual(['notes/a', 'notes/day', 'notes/list']);
  }, 60_000);

  test('a query of common words alone still searches for them', async () => {
    write('notes/it.md', '---\ntype: note\ntitle: Office\n---\nAsk IT about the printer.\n');
    commit();
    const r = reader(true);
    expect(ids(await r.found('IT'))).toEqual(['notes/it']);
    expect(ids(await r.found('what is it'))).toEqual(['notes/it']);
  }, 60_000);
});
