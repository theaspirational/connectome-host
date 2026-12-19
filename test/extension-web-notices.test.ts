/**
 * Recipe extensions' web notices (extensions.ts registerWebNotice,
 * web/ops-alert-notices.ts): the Web UI shows an ops alert of a registered
 * kind as the extension renders it, never with its producer's text.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateRecipe } from '../src/recipe.js';
import { emptyExtensionRegistry, loadExtensions } from '../src/extensions.js';
import { opsAlertDisplay, withWebNotice, type WebNoticeRenderer } from '../src/web/ops-alert-notices.js';
import { startObservedHost, type ObservedHost } from './web-ui-observed-host.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ext-web-notice-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const load = (extensions: Record<string, string>) => {
  const entries = Object.fromEntries(Object.entries(extensions).map(([name, body]) => {
    const path = join(dir, `${name}.mjs`);
    writeFileSync(path, body);
    return [name, { kind: 'module', path }];
  }));
  return loadExtensions(validateRecipe({ name: 'r', agent: { systemPrompt: 'x' }, extensions: entries }));
};

/** A quota alert whose producer's message quotes what it shouldn't. */
const alert = (kind = 'quota-low', more: Record<string, unknown> = {}) => ({
  type: 'ops:alert', kind, agentName: 'main', message: 'left: 12 (the user asked about their diagnosis)',
  data: { left: 12, query: 'their diagnosis' }, timestamp: 1, ...more,
});

const quota: WebNoticeRenderer = ({ data }) => typeof data?.left === 'number'
  ? { message: `${data.left} requests left this hour.`, data: { left: data.left }, ...(data.left < 20 ? { tone: 'error' as const } : {}) }
  : null;

describe('registerWebNotice', () => {
  test('an extension-free registry has none', () => {
    expect(emptyExtensionRegistry().webNotices.size).toBe(0);
  });

  test('collects renderers by kind; refuses a clear kind, an empty kind, a non-function and a second renderer for a kind', async () => {
    const registry = await load({ q: 'export function register(api) { api.registerWebNotice("quota-low", () => null); }' });
    expect([...registry.webNotices.keys()]).toEqual(['quota-low']);
    await expect(load({ a: 'export function register(api) { api.registerWebNotice("quota-low-clear", () => null); }' }))
      .rejects.toThrow('extension "a": registerWebNotice requires an ops alert kind that doesn\'t end in "-clear", got "quota-low-clear"');
    await expect(load({ b: 'export function register(api) { api.registerWebNotice(" ", () => null); }' }))
      .rejects.toThrow('registerWebNotice requires an ops alert kind');
    await expect(load({ c: 'export function register(api) { api.registerWebNotice("k", "text"); }' }))
      .rejects.toThrow('extension "c": registerWebNotice("k") requires a render function');
    const clears = await load({ qc: 'export function register(api) { api.registerWebNotice("quota-low", () => null, { clear: true }); }' });
    expect([...clears.webNotices.keys()]).toEqual(['quota-low', 'quota-low-clear']);
    const twice = 'export function register(api) { api.registerWebNotice("k", () => null); }';
    await expect(load({ one: twice, two: twice }))
      .rejects.toThrow('extension "two": a web notice for ops alert kind "k" is already registered');
  });
});

describe('withWebNotice', () => {
  const notices = new Map([['quota-low', quota]]);

  test("an alert of a registered kind carries the notice's text, data and display, and nothing of its producer's", () => {
    const shown = withWebNotice(alert(), notices);
    expect(shown).toEqual({
      type: 'ops:alert', kind: 'quota-low', agentName: 'main', timestamp: 1,
      message: '12 requests left this hour.', data: { left: 12 }, display: { tone: 'error' },
    });
    expect(JSON.stringify(shown)).not.toContain('diagnosis');
    expect(opsAlertDisplay(shown)).toEqual({ tone: 'error' });
    expect(withWebNotice(alert('quota-low', { data: { left: 50 } }), notices))
      .toEqual({ type: 'ops:alert', kind: 'quota-low', agentName: 'main', timestamp: 1, message: '50 requests left this hour.', data: { left: 50 } });
  });

  test('a notice may keep the alert out of the strip, and leave out data', () => {
    const quiet = new Map<string, WebNoticeRenderer>([['quota-low', () => ({ message: 'quiet', strip: false })]]);
    const shown = withWebNotice(alert(), quiet);
    expect(shown).toEqual({ type: 'ops:alert', kind: 'quota-low', agentName: 'main', timestamp: 1, message: 'quiet', display: { strip: false } });
    expect(opsAlertDisplay(shown)).toEqual({ strip: false });
  });

  test('other events, other kinds, a clear, and an alert the renderer declines (null) pass as they came', () => {
    for (const event of [{ type: 'inference:started', agentName: 'main' }, alert('other'), alert('quota-low-clear'), alert('quota-low', { data: {} })]) {
      expect(withWebNotice(event, notices)).toBe(event);
    }
    expect(withWebNotice(alert(), undefined)).toEqual(alert());
    expect(opsAlertDisplay(alert())).toEqual({});
  });

  test('a renderer registered for its clear renders it too, and the clear keeps its kind', () => {
    const both = new Map<string, WebNoticeRenderer>([['quota-low', quota], ['quota-low-clear', ({ kind, data }) =>
      kind === 'quota-low-clear' ? { message: 'Quota recovered.', data: { left: data?.left } } : quota({ kind, agentName: '', message: '', data })]]);
    expect(withWebNotice(alert('quota-low-clear', { data: { left: 90, query: 'their diagnosis' } }), both))
      .toEqual({ type: 'ops:alert', kind: 'quota-low-clear', agentName: 'main', timestamp: 1, message: 'Quota recovered.', data: { left: 90 } });
  });

  test("the renderer gets a copy of the producer's data; a renderer that throws or returns another shape withholds the producer's text", () => {
    const original = alert();
    withWebNotice(original, new Map<string, WebNoticeRenderer>([['quota-low', ({ data }) => { data!.left = 0; return null; }]]));
    expect(original.data.left).toBe(12);
    const logged: string[] = [];
    for (const render of [() => { throw new Error('boom'); }, () => ({ text: 'no message' }), () => 'text']) {
      const shown = withWebNotice(alert(), new Map([['quota-low', render as unknown as WebNoticeRenderer]]), (line) => logged.push(line));
      expect(shown).toEqual({
        type: 'ops:alert', kind: 'quota-low', agentName: 'main', timestamp: 1,
        message: 'An alert of kind quota-low could not be shown here; see the host\'s log.',
      });
    }
    expect(logged[0]).toBe('[webui] the web notice for ops alert kind "quota-low" failed: boom');
    expect(logged).toHaveLength(3);
  });
});

describe("the Web UI's operator connection", () => {
  let host: ObservedHost | undefined;
  afterEach(async () => { await host?.stop(); host = undefined; });

  test('gets a registered kind as rendered, and other alerts as sent', async () => {
    host = await startObservedHost({ grants: {}, config: { webNotices: new Map([['quota-low', quota]]) } });
    const operator = await host.operator();
    host.emitTrace(alert());
    host.emitTrace(alert('other'));
    const rendered = await operator.until('trace', (f) => (f.event as { kind?: string }).kind === 'quota-low');
    const other = await operator.until('trace', (f) => (f.event as { kind?: string }).kind === 'other');
    expect(rendered.event).toMatchObject({ message: '12 requests left this hour.', data: { left: 12 }, display: { tone: 'error' } });
    expect(JSON.stringify(rendered)).not.toContain('diagnosis');
    expect(other.event).toMatchObject({ message: alert().message, data: alert().data });
  });
});
