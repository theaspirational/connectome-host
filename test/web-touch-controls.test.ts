/**
 * What the Web UI shows only on hover, or only past the edge of a box, on a
 * device that can't hover or is narrow. Read from the components' classes and
 * the CSS Tailwind makes of them, and from the chat's rows rendered to HTML;
 * nothing here lays a page out.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compile } from '../web/node_modules/tailwindcss/dist/lib.mjs';
import { createServer, type ViteDevServer } from '../web/node_modules/vite/dist/node/index.js';
import solid from '../web/node_modules/vite-plugin-solid/dist/esm/index.mjs';

const web = new URL('../web/', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, web), 'utf8').replaceAll('\r\n', '\n');

/** The CSS that Tailwind makes of these classes. */
const tailwind = async (classes: string[]): Promise<string> => {
  const { build } = await compile(read('src/styles.css'), {
    base: web.pathname,
    loadStylesheet: async (_id, base) => ({ path: 'tailwindcss', base, content: read('node_modules/tailwindcss/index.css') }),
  });
  return build(classes);
};

/** Each line of a component that hides something until a hover shows it. */
const hoverOnly = readdirSync(new URL('src/', web))
  .filter((file) => file.endsWith('.tsx'))
  .flatMap((file) => read(`src/${file}`).split('\n')
    .map((line) => ({ file, classes: line.split(/[\s'"`{}]+/) })))
  .filter(({ classes }) => classes.includes('opacity-0')
    && classes.some((name) => /^(group-)?hover(\/\w+)?:opacity-/.test(name)));

describe('controls that show on hover', () => {
  test('the scan finds them', () => {
    expect(hoverOnly.map(({ file }) => file)).toEqual(expect.arrayContaining(['Branches.tsx', 'ChatPane.tsx']));
  });

  test('each also shows with the touch variant and on keyboard focus', () => {
    for (const { file, classes } of hoverOnly) {
      expect(classes, file).toContain('touch:opacity-100');
      expect(classes.some((name) => /^focus-(visible|within):opacity-100$/.test(name)), `${file}: ${classes.join(' ')}`).toBe(true);
    }
  });

  test('the touch variant applies without hover or with a coarse pointer, and wins over what it undoes', async () => {
    const css = await tailwind(['opacity-0', 'touch:opacity-100', 'hidden', 'touch:block']);
    for (const [off, on] of [
      ['.opacity-0 {', /\.touch\\:opacity-100 \{\s*@media \(hover: none\), \(pointer: coarse\) \{\s*opacity: 100%;/],
      ['.hidden {', /\.touch\\:block \{\s*@media \(hover: none\), \(pointer: coarse\) \{\s*display: block;/],
    ] as const) {
      expect(css).toContain(off);
      expect(css.search(on)).toBeGreaterThan(css.indexOf(off));
    }
  });
});

test('the list of slash commands is above the buttons of the rows behind it', () => {
  const pane = read('src/ChatPane.tsx');
  const layer = (box: RegExp): number => Number(pane.match(box)?.[0].match(/ z-(\d+)/)?.[1] ?? 0);
  const buttons = layer(/absolute [^`]*right-0 top-0[^`]*/);
  expect(buttons).toBeGreaterThan(0);
  expect(layer(/absolute [^"]*bottom-full[^"]*/)).toBeGreaterThan(buttons);
});

describe('a tool result shown under its call', () => {
  const call = { id: 'a', storeId: 'a', participant: 'assistant', text: '', blocks: [{ kind: 'tool_use', id: 'c1', name: 'read_file', inputJson: '{}' }] };
  const result = { id: 'r', storeId: 'r', participant: 'tool', text: '', blocks: [{ kind: 'tool_result', toolUseId: 'c1', text: 'the payload' }] };
  let vite: ViteDevServer;
  /** Each row of a chat, rendered. */
  let render: (rows: object[], actions?: { canRollback?: boolean; canSuppress?: boolean; selecting?: boolean; selected?: string[] }) => string[];
  const lastRow = (...args: Parameters<typeof render>): string => render(...args).at(-1)!;
  /** The line that stands for a result shown under its call. */
  const line = (row: string): string | undefined =>
    row.match(/class="hidden touch:block [^"]*">([^<]*)</)?.[1];
  /** The classes of the button with this label. */
  const button = (row: string, label: string): string[] =>
    row.match(new RegExp(`<button[^>]* class="([^"]*)"[^>]*>(<!--[^>]*-->)*${label}`))?.[1]?.split(/\s+/) ?? [];

  const { ResizeObserver: before } = globalThis;

  beforeAll(async () => {
    // The pane makes one as it renders, and Bun has none.
    globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    vite = await createServer({
      root: fileURLToPath(web),
      configFile: false,
      logLevel: 'error',
      appType: 'custom',
      plugins: [solid({ ssr: true, hot: false })],
      resolve: { alias: { '@conhost': fileURLToPath(new URL('../src', import.meta.url)) } },
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    });
    const { ChatPane } = await vite.ssrLoadModule('/src/ChatPane.tsx');
    const { renderToString, createComponent } = await vite.ssrLoadModule('solid-js/web');
    render = (rows, actions) => {
      const html: string = renderToString(() => createComponent(ChatPane, {
        chat: { rows, active: () => true, history: () => null },
        ...(actions ? { actions: { canRollback: false, canSuppress: false, selecting: false, ...actions, selected: new Set(actions.selected) } } : {}),
      }));
      return html.split('class="group relative').slice(1);
    };
  }, 30_000);
  afterAll(async () => {
    globalThis.ResizeObserver = before;
    await vite?.close();
  });

  test('keeps a labelled row with its own buttons', () => {
    const row = lastRow([call, result], { canRollback: true, canSuppress: true });
    expect(line(row)).toBe('tool result · the payload');
    expect(row).toContain('roll back');
    expect(row).toContain('suppress');
    expect(row).not.toMatch(/touch:(\S+:)?hidden/);
  });

  test('is labelled from the message itself, also where a later call reuses its id', () => {
    const rows = render([
      call, result,
      { ...call, id: 'a2', storeId: 'a2', blocks: [{ ...call.blocks[0], name: 'other_tool' }] },
      { ...result, id: 'r2', storeId: 'r2', blocks: [{ ...result.blocks[0], text: 'a later payload' }] },
    ], { canSuppress: true });
    expect([rows[1], rows[3]].map((row) => line(row!))).toEqual(['tool result · the payload', 'tool result · a later payload']);
    // Its call isn't loaded, and a later one has its id.
    expect(line(render([result, call], { canSuppress: true })[0]!)).toBe('tool result · the payload');
  });

  test('says how many results its message holds, and what they begin with', () => {
    const calls = { ...call, blocks: ['c1', 'c2'].map((id) => ({ ...call.blocks[0], id })) };
    const results = (...texts: string[]) => ({ ...result, blocks: texts.map((text, i) => ({ kind: 'tool_result', toolUseId: `c${i + 1}`, text })) });
    expect(line(lastRow([calls, results('one\n  two', 'x'.repeat(200))], { canSuppress: true }))).toBe(`2 tool results · one two ${'x'.repeat(82)}…`);
    expect(line(lastRow([calls, results('')], { canSuppress: true }))).toBe('tool result');
  });

  test('gives its buttons the same width while rows are selected', () => {
    const actions = { canRollback: true, canSuppress: true };
    const idle = lastRow([call, result], actions);
    const selecting = lastRow([call, result], { ...actions, selecting: true });
    const selected = lastRow([call, result], { ...actions, selecting: true, selected: ['r'] });
    expect(button(idle, '⏪ roll back')).not.toContain('touch:invisible');
    for (const row of [selecting, selected]) {
      expect(button(row, '⏪ roll back')).toEqual(expect.arrayContaining(['hidden', 'touch:block', 'touch:invisible']));
    }
    // Its label is shorter then.
    for (const [row, label] of [[idle, '⊘ suppress'], [selecting, '⊘ select'], [selected, '✓ selected']] as const) {
      expect(button(row, label)).toContain('touch:min-w-[calc(11ch+1rem)]');
    }
  });

  test('has its buttons beside its first line, not over it, and stacked where they have no room', () => {
    const row = lastRow([call, result], { canRollback: true, canSuppress: true });
    expect(row.split('"')[0]!.split(' ')).toContain('touch:flow-root');
    expect(row.match(/class="(absolute [^"]*)"/)?.[1]?.split(' '))
      .toEqual(expect.arrayContaining(['touch:relative', 'touch:float-right', 'touch:max-w-full', 'touch:flex-wrap']));
    // What stands beside them goes below rather than shrink to nothing.
    expect(row).toMatch(/class="hidden touch:block min-w-\[min\(100%,10rem\)\] /);
    expect(lastRow([{ ...call, toChild: 'miner', text: 'hello' }], { canSuppress: true })).toMatch(/<summary class="[^"]* touch:min-w-\[min\(100%,10rem\)\] /);
  });

  test('keeps its label and its deselect button when its call is loaded after it was selected', () => {
    const selecting = { canSuppress: true, selecting: true, selected: ['r'] };
    expect(lastRow([result], selecting)).toContain('the payload');
    const row = lastRow([call, result], selecting);
    expect(row).toContain('tool result · ');
    expect(row).toContain('✓ selected');
  });

  test('has no row where a message has no buttons', () => {
    expect(lastRow([call, result])).not.toContain('tool result');
    expect(lastRow([call, result], {})).not.toContain('tool result');
  });
});

test('the confirm dialogs preview a message as its line does, tool results included', () => {
  expect(read('src/App.tsx')).toMatch(/const previewOf = [^;]*;\s*return `\$\{who\}: \$\{bodyPreview\(m\)\}`;/);
});

test('the call ledger is one box that scrolls sideways, its header and rows on the same columns', () => {
  const usage = read('src/Usage.tsx');
  const [box, header, rows] = [...usage.slice(usage.indexOf('when={rows().length > 0}')).matchAll(/<div class="([^"]*)"/g)]
    .map((match) => match[1]!.split(' '))
    .slice(1); // the first is what stands there without rows
  expect(box).toContain('overflow-auto');
  expect(header).toEqual(expect.arrayContaining(['sticky', 'top-0', 'min-w-min']));
  expect(rows).toContain('min-w-min');
  expect(rows!.some((name) => name.startsWith('overflow-'))).toBe(false);
  const row = usage.slice(usage.indexOf('function CallLedgerRowView')).match(/<div class="([^"]*)"/)?.[1]?.split(' ') ?? [];
  const layout = (classes: string[]): string[] => classes.filter((name) => /^(grid|gap-|px-)/.test(name));
  expect(layout(header!).some((name) => name.startsWith('grid-cols-'))).toBe(true);
  expect(layout(row)).toEqual(layout(header!));
  // The flags may go to the line below the verdict.
  expect(usage).toMatch(/\{props\.row\.verdict\}<\/span>\s*<wbr \/>\s*<span [^>]*>\{flags\(\)\}/);
});

describe('a panel and the chat beside it', () => {
  const app = read('src/App.tsx');
  /** The classes of a panel's own box, by file. */
  const panel = (file: string): string[] => read(`src/${file}`).match(/return \(\s*<div class="(border-l [^"]*)"/)?.[1]?.split(' ') ?? [];
  const phone = ['fixed', 'inset-0', 'z-30', 'w-auto', 'border-l-0'].map((name) => `max-md:${name}`);
  const over = ['absolute', 'inset-0', 'z-30', 'w-auto', 'border-l-0'];

  test('share a container without the sidebar in it, which is no container and no box on a phone', () => {
    const row = app.match(/<div ref=\{chatAndPanel\} class="([^"]*)">([\s\S]*?)\n        <\/div>\n([^\n]*)/);
    expect(row?.[1]?.split(' ')).toEqual(expect.arrayContaining(['md:@container', 'relative', 'flex', 'flex-1', 'min-w-0', 'max-md:contents']));
    for (const inside of ['<main ', '<StreamPanel', '<UsagePanel', '<BranchPanel']) expect(row?.[2]).toContain(inside);
    expect(row?.[2]).not.toContain('<aside');
    expect(row?.[3]).toContain('<aside ');
  });

  test('the usage panel leaves the chat 24rem, and covers it where it would get less itself', async () => {
    const classes = panel('Usage.tsx');
    expect(classes).toEqual(expect.arrayContaining([...phone, 'max-w-[calc(100cqw-24rem)]', '@max-3xl:max-w-none', ...over.map((name) => `@max-3xl:${name}`)]));
    expect(classes.filter((name) => /^max-w-/.test(name))).toHaveLength(1);
    const css = await tailwind(classes);
    const limit = css.indexOf('max-width: calc(100cqw - 24rem)');
    expect(limit).toBeGreaterThan(-1);
    // Twice 24rem, and after the limit it undoes.
    expect(css.search(/@container \(width < 48rem\) \{\s*max-width: none;/)).toBeGreaterThan(limit);
  });

  test('the stream and branches panels cover the chat where they would leave it under 16rem', () => {
    for (const file of ['Stream.tsx', 'Branches.tsx']) {
      expect(panel(file), file).toEqual(expect.arrayContaining(['w-96', ...phone, ...over.map((name) => `@max-[40rem]:${name}`)]));
    }
  });

  test('what answers in the main pane closes a panel that covers it', () => {
    expect(app).toMatch(/const showMainPane = [^}]*\.position !== 'static'\)\) closePanel\(\);\s*\}/);
    // A child's chat, an update and a dry run. The tab bar is for phones, where a panel covers it.
    expect(app.match(/showMainPane\(\);/g)).toHaveLength(3);
    expect(app.match(/setMobilePane\('main'\)/g)).toHaveLength(2);
  });
});
