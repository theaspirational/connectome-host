/**
 * What the Web UI shows only on hover, or only past the edge of a box, on a
 * screen that can't hover or is narrow. Read from the components' classes and
 * the CSS Tailwind makes of them; nothing here lays a page out.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { compile } from '../web/node_modules/tailwindcss/dist/lib.mjs';

const web = new URL('../web/', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, web), 'utf8');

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

  test('each also shows on a touch screen and on keyboard focus', () => {
    for (const { file, classes } of hoverOnly) {
      expect(classes, file).toContain('touch:opacity-100');
      expect(classes.some((name) => /^focus-(visible|within):opacity-100$/.test(name)), `${file}: ${classes.join(' ')}`).toBe(true);
    }
  });

  test('the touch variant applies without hover or with a coarse pointer, and wins over opacity-0', async () => {
    const { build } = await compile(read('src/styles.css'), {
      base: web.pathname,
      loadStylesheet: async (_id, base) => ({ path: 'tailwindcss', base, content: read('node_modules/tailwindcss/index.css') }),
    });
    const css = build(['opacity-0', 'touch:opacity-100']);
    const shown = css.search(/\.touch\\:opacity-100 \{\s*@media \(hover: none\), \(pointer: coarse\) \{\s*opacity: 100%;/);
    expect(shown).toBeGreaterThan(css.indexOf('.opacity-0 {'));
    expect(css).toContain('.opacity-0 {');
  });
});

test('the call ledger is one box that scrolls sideways, its header and rows as wide as their columns', () => {
  const ledger = read('src/Usage.tsx').match(/function CallLedgerSection[\s\S]*?\n}\n/)![0];
  const [box, header, rows] = [...ledger.slice(ledger.indexOf('rounded px-2 py-2')).matchAll(/<div class="([^"]*)"/g)]
    .map((match) => match[1]!.split(' '));
  expect(box).toContain('overflow-auto');
  expect(header).toContain('min-w-min');
  expect(rows).toContain('min-w-min');
  expect(rows!.some((name) => name.startsWith('overflow-'))).toBe(false);
});
