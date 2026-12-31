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

/** Each line of a component that hides something until a hover shows it. */
const hoverOnly = readdirSync(new URL('src/', web))
  .filter((file) => file.endsWith('.tsx'))
  .flatMap((file) => read(`src/${file}`).split('\n')
    .map((line) => ({ file, classes: line.split(/[\s'"`{}]+/) })))
  .filter(({ classes }) => classes.includes('opacity-0')
    && classes.some((name) => /^(group-)?hover(\/\w+)?:opacity-/.test(name)));

describe('controls that show on hover', () => {
  test('the scan finds them', () => {
    expect(hoverOnly.map(({ file }) => file).sort())
      .toEqual(['Branches.tsx', 'ChatPane.tsx', 'ChatPane.tsx', 'ChatPane.tsx']);
  });

  test('each also shows with the touch variant and on keyboard focus', () => {
    for (const { file, classes } of hoverOnly) {
      expect(classes, file).toContain('touch:opacity-100');
      expect(classes.some((name) => /^focus-(visible|within):opacity-100$/.test(name)), `${file}: ${classes.join(' ')}`).toBe(true);
    }
  });

  test('the touch variant applies without hover or with a coarse pointer, and wins over what it undoes', async () => {
    const { build } = await compile(read('src/styles.css'), {
      base: web.pathname,
      loadStylesheet: async (_id, base) => ({ path: 'tailwindcss', base, content: read('node_modules/tailwindcss/index.css') }),
    });
    const css = build(['opacity-0', 'touch:opacity-100', 'hidden', 'touch:block']);
    for (const [off, on] of [
      ['.opacity-0 {', /\.touch\\:opacity-100 \{\s*@media \(hover: none\), \(pointer: coarse\) \{\s*opacity: 100%;/],
      ['.hidden {', /\.touch\\:block \{\s*@media \(hover: none\), \(pointer: coarse\) \{\s*display: block;/],
    ] as const) {
      expect(css).toContain(off);
      expect(css.search(on)).toBeGreaterThan(css.indexOf(off));
    }
  });
});

describe('a tool result shown under its call', () => {
  const call = { id: 'a', storeId: 'a', participant: 'assistant', text: '', blocks: [{ kind: 'tool_use', id: 'c1', name: 'read_file', inputJson: '{}' }] };
  const result = { id: 'r', storeId: 'r', participant: 'tool', text: '', blocks: [{ kind: 'tool_result', toolUseId: 'c1', text: 'the payload' }] };
  let vite: ViteDevServer;
  /** The last row of a chat, rendered. */
  let lastRow: (rows: object[], actions?: { canRollback?: boolean; canSuppress?: boolean; selecting?: boolean; selected?: string[] }) => string;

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
    lastRow = (rows, actions) => {
      const html: string = renderToString(() => createComponent(ChatPane, {
        chat: { rows, active: () => true, history: () => null },
        ...(actions ? { actions: { canRollback: false, canSuppress: false, selecting: false, ...actions, selected: new Set(actions.selected) } } : {}),
      }));
      return html.slice(html.lastIndexOf('class="group relative'));
    };
  }, 30_000);
  afterAll(async () => {
    globalThis.ResizeObserver = before;
    await vite?.close();
  });

  test('keeps a labelled row with its own buttons', () => {
    const row = lastRow([call, result], { canRollback: true, canSuppress: true });
    expect(row).toMatch(/class="hidden touch:block [^"]*">tool result · (<!--[^>]*-->)?read_file/);
    expect(row).toContain('roll back');
    expect(row).toContain('suppress');
    expect(row).not.toContain('the payload');
    expect(row).not.toMatch(/touch:(\S+:)?hidden/);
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
});
