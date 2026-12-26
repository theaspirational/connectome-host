// An ordinary search when OKFy, a page or the query is not as expected, through the real reader process
// (read-only-stdio.ts). A stand-in OKFy where OKFy itself fails; the real one for what it finds. No provider or network.
import './bundle-memory-host.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { READ_MAIN } from '../extensions/bundle-memory/notes-scope.js';
import { OKFY_PYTHON } from './fixtures/okfy-search.js';

let root: string;
let bundle: string;
let okfy: string;
const children: Array<{ kill(): void; exited: Promise<number> }> = [];
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (...args: string[]) => execFileSync('git', ['-C', bundle, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env }).trim();
const write = (rel: string, text: string) => {
  mkdirSync(dirname(join(bundle, rel)), { recursive: true });
  writeFileSync(join(bundle, rel), text);
};
const commit = () => { git('add', '-A'); git('commit', '-q', '-m', 'x'); };

type Answer = Record<string, any>;
async function reader(readMain: boolean) {
  const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../extensions/bundle-memory/read-only-stdio.ts'), okfy, bundle,
    ...(readMain ? [READ_MAIN] : [])], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { ...env, HOME: root, TMPDIR: root } });
  children.push(child);
  const replies = new Map<unknown, (reply: Answer) => void>();
  void (async () => {
    let rest = '';
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream() as never) as unknown as AsyncIterable<string>) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop()!;
      for (const line of lines) { const reply = JSON.parse(line) as Answer; replies.get(reply.id)?.(reply); }
    }
  })();
  let id = 0;
  const send = async (method: string, params: object = {}): Promise<Answer> => {
    const at = ++id;
    const answered = new Promise<Answer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} was never answered`)), 15_000);
      replies.set(at, reply => { clearTimeout(timer); resolve(reply); });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: at, method, params })}\n`);
    await child.stdin.flush();
    return answered;
  };
  await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const call = async (name: string, args: object) => {
    const { result } = await send('tools/call', { name, arguments: args });
    return { text: result.content[0].text as string, isError: Boolean(result.isError) };
  };
  const found = async (text: string, more: object = {}): Promise<Answer[]> => {
    const answer = await call('okfy_query', { text, ...more });
    if (answer.isError) throw new Error(answer.text);
    return JSON.parse(answer.text).results;
  };
  return { child, send, call, found };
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
  for (const child of children.splice(0)) { child.kill(); await child.exited; }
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
  else if (method === 'initialize') say({ start });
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
    test(`stops in a search: the agent is told, the reader goes on and the next search starts OKFy again${readMain ? ' (gitPublication)' : ''}`, async () => {
      standIn('if (start === 1) process.exit(1); answer();');
      const r = await reader(readMain);
      const stopped = await r.call('okfy_query', { text: 'garden' });
      expect(stopped).toEqual({ isError: true, text: expect.stringContaining('the search did not run (OKFy stopped)') });
      expect((await r.call('okfy_overview', {})).isError).toBe(false);
      expect(starts()).toBe(1);
      expect(ids(await r.found('garden'))).toEqual(['notes/a']);
      expect((await r.send('tools/list')).result.tools).toHaveLength(1);
      expect(starts()).toBe(2);
    });
  }

  test('stops in a show it was asked for: that call fails at once and the next one is served', async () => {
    standIn("if (start === 1) process.exit(1); text({ id: 'notes/a', content: 'Roses.' });");
    const r = await reader(false);
    expect(await r.call('okfy_show', { concept_id: 'notes/a' })).toEqual({ isError: true, text: expect.stringContaining('OKFy stopped before it answered') });
    expect((await r.call('okfy_show', { concept_id: 'notes/a' })).text).toContain('Roses.');
  });

  test('a launcher that cannot start is not hidden: the reader ends with an error', async () => {
    writeFileSync(okfy, '#!/bin/sh\nexit 3\n', { mode: 0o700 });
    const child = Bun.spawn([process.execPath, 'extensions/bundle-memory/read-only-stdio.ts', okfy, bundle], { stdin: 'pipe', stdout: 'ignore' });
    expect(await child.exited).toBe(3);
  });

  test('closing the reader ends OKFy too', async () => {
    standIn('answer();');
    const r = await reader(true);
    r.child.stdin.end();
    expect(await r.child.exited).toBe(0);
  });
});

describe.skipIf(!OKFY_PYTHON)('OKFy as it is served', () => {
  beforeEach(() => writeFileSync(okfy, `#!/bin/sh\nexec '${OKFY_PYTHON}' -B -m okfy_mcp "$@"\n`, { mode: 0o700 }));

  for (const readMain of [false, true]) {
    test(`a line separator in a page, and half a surrogate pair in the query, leave no search without an answer${readMain ? ' (gitPublication)' : ''}`, async () => {
      write('notes/pasted.md', '---\ntype: note\ntitle: Pasted\n---\nTulips \u2028 and \u2029 lilies \u0085.\n');
      commit();
      const r = await reader(readMain);
      expect(await r.found('tulips')).toMatchObject([{ id: 'notes/pasted', description: expect.stringContaining('Tulips \u2028 and \u2029 lilies') }]);
      expect((await r.call('okfy_show', { concept_id: 'notes/pasted' })).text).toContain('lilies');
      expect(ids(await r.found('\ud83c tulips \udf37'))).toEqual(['notes/pasted']);
    }, 60_000);
  }

  test('a page with a title or description of another kind hides no other page', async () => {
    write('notes/day.md', '---\ntype: note\ntitle: 2026-12-15\ndescription: 5\n---\nRoses.\n');
    write('notes/list.md', '---\ntype: note\ntitle: [a, b]\ndescription: {a: 1}\n---\nRoses.\n');
    commit();
    expect(ids(await (await reader(true)).found('roses')).sort()).toEqual(['notes/a', 'notes/day', 'notes/list']);
  }, 60_000);

  test('a query of common words alone still searches for them', async () => {
    write('notes/it.md', '---\ntype: note\ntitle: Office\n---\nAsk IT about the printer.\n');
    commit();
    const r = await reader(true);
    expect(ids(await r.found('IT'))).toEqual(['notes/it']);
    expect(ids(await r.found('what is it'))).toEqual(['notes/it']);
  }, 60_000);
});
