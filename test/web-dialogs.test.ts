/**
 * The Web UI's dialogs: the page's own components, mounted by Solid on stand-in
 * elements. The stand-in `<dialog>` does the browser's part: it starts on the
 * `autofocus` button, Escape asks with `cancel`, then closes, and closing gives
 * focus back. A control that is taken off the page loses focus, one that is
 * disabled still has it, as in a browser until it next draws the page, and one
 * beneath the dialog can be given it, as in Safari.
 */
import { createRequire } from 'node:module';
import { plugin } from 'bun';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { UpdateStatus } from '../src/web/update-text.js';

const WEB = new URL('../web/', import.meta.url).pathname;
const SOLID = `${WEB}node_modules/solid-js`;
const webRequire = createRequire(`${WEB}package.json`);

/** Bun resolves `solid-js` to its server build, where nothing mounts. */
const inPage = (code: string): string => code
  .replaceAll(/from (['"])solid-js\1/g, `from '${SOLID}/dist/solid.js'`)
  .replaceAll(/from (['"])solid-js\/store\1/g, `from '${SOLID}/store/dist/store.js'`);

class Node extends EventTarget {
  props: Record<string, any> = {};
  children: Node[] = [];
  parent: Node | undefined;
  open = false;
  private before: Node | null = null;
  constructor(readonly tag: string, public text = '') { super(); }

  all(tag: string): Node[] { return this.children.flatMap((c) => [...(c.tag === tag ? [c] : []), ...c.all(tag)]); }
  get words(): string { return (this.text + this.children.map((c) => c.words).join('')).trim(); }
  contains(node: Node): boolean { return node === this || this.children.some((c) => c.contains(node)); }
  matches(selector: string): boolean {
    expect(selector).toBe(':disabled');
    return this.props.disabled === true;
  }
  querySelector(selector: string): Node | undefined {
    expect(selector).toBe('[autofocus]:enabled');
    return this.all('button').find((b) => b.props.autofocus && !b.props.disabled);
  }
  get onPage(): boolean { return this.tag === 'root' || this.parent?.onPage === true; }
  focus(): void {
    if (this.onPage && !this.props.disabled) page.document.activeElement = this;
  }
  click(target: Node = this): void { this.props.onClick?.({ target, currentTarget: this }); }

  showModal(): void {
    this.open = true;
    this.before = page.document.activeElement;
    this.querySelector('[autofocus]:enabled')?.focus();
  }
  close(): void {
    if (!this.open) return;
    this.open = false;
    this.before?.focus();
    this.dispatchEvent(new Event('close'));
  }
  escape(asks: (typeof ESCAPES)[number] = 'refusable'): void {
    if (asks === 'no cancel' || this.dispatchEvent(new Event('cancel', { cancelable: asks === 'refusable' }))) this.close();
  }
}
/** On a second Escape in a row Chrome's `cancel` can't be refused, or there is none. */
const ESCAPES = ['refusable', 'final', 'no cancel'] as const;

const page = globalThis as unknown as { document: { activeElement: Node | null }; standIns: object };
const pageBefore = page.document;
page.standIns = {
  createElement: (tag: string) => new Node(tag),
  createTextNode: (text: string) => new Node('#text', text),
  replaceText: (node: Node, text: string) => { node.text = text; },
  isTextNode: (node: Node) => node.tag === '#text',
  setProperty: (node: Node, name: string, value: unknown) => { node.props[name] = value; },
  insertNode(parent: Node, node: Node, before?: Node) {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    parent.children.splice(before ? parent.children.indexOf(before) : parent.children.length, 0, node);
    node.parent = parent;
  },
  removeNode(parent: Node, node: Node) {
    parent.children.splice(parent.children.indexOf(node), 1);
    node.parent = undefined;
    if (page.document.activeElement && node.contains(page.document.activeElement)) page.document.activeElement = null;
  },
  getParentNode: (node: Node) => node.parent,
  getFirstChild: (node: Node) => node.children[0],
  getNextSibling: (node: Node) => node.parent?.children[node.parent.children.indexOf(node) + 1],
};

plugin({
  name: 'solid-on-stand-ins',
  setup(build) {
    const babel = webRequire('@babel/core');
    const solid = webRequire.resolve('babel-preset-solid');
    build.onLoad({ filter: /\/solid-js\/universal\/dist\/universal\.js$/ }, async ({ path }) => ({
      contents: `${inPage(await Bun.file(path).text())}
        export { memo, createComponent, mergeProps };
        export const { render, effect, createElement, createTextNode, insertNode, insert, spread, setProp, use } =
          createRenderer(globalThis.standIns);`,
      loader: 'js',
    }));
    build.onLoad({ filter: /\/solid-js\/store\/dist\/store\.js$/ }, async ({ path }) => ({
      contents: inPage(await Bun.file(path).text()), loader: 'js',
    }));
    // This output of the compiler's breaks on a class written over two lines.
    const oneLine = (source: string): string => source.replaceAll(/class="[^"]*"/g, (c) => c.replaceAll(/\s+/g, ' '));
    build.onLoad({ filter: /\/web\/src\/\w+\.tsx$/ }, async ({ path }) => ({
      contents: inPage((await babel.transformAsync(oneLine(await Bun.file(path).text()), {
        filename: path,
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        presets: [[solid, { generate: 'universal', moduleName: `${SOLID}/universal/dist/universal.js` }]],
      })).code),
      loader: 'ts',
    }));
  },
});

const { createComponent, render } = await import(`${SOLID}/universal/dist/universal.js`);
const { createStore } = await import(`${SOLID}/store/dist/store.js`);

const unmounts: Array<() => void> = [];
afterEach(() => {
  while (unmounts.length > 0) unmounts.pop()!();
  page.document = pageBefore;
});

beforeEach(() => { page.document = { activeElement: null }; });

async function mount(file: string, component: string, given: object) {
  const module = await import(`${WEB}src/${file}.tsx`);
  const [props, setProps] = createStore({ ...given });
  const root = new Node('root');
  const unmount = render(() => createComponent(module[component], props), root) as () => void;
  unmounts.push(unmount);
  takeOff = unmount;
  const dialog = root.all('dialog')[0]!;
  return {
    root, dialog, setProps, unmount,
    button: (words: string) => dialog.all('button').find((b) => b.words.startsWith(words))!,
  };
}

let did: string[] = [];
let takeOff = (): void => {};
/** As the page does, take the dialog off once it's answered or cancelled. */
const does = (what: string) => (arg?: unknown): void => {
  did.push(typeof arg === 'string' && arg ? `${what} ${arg}` : what);
  takeOff();
};
afterEach(() => { did = []; });

const status: UpdateStatus = {
  running: '1.0.0', install: true, checks: false, check: null, installing: null, lastInstall: null,
  installed: '1.1.0', goBack: { to: '0.9.0', since: '2026-01-01T00:00:00Z' }, restart: null, armed: null,
  armedDropped: null, operatorQuiesced: null, switchQuiesceLeft: false, lastSwitch: null, problems: [],
};
const rollback = {
  request: { op: 'rollback', sessionId: 's', messageIds: ['m'], previews: ['user: hi'], affected: 1 },
  pending: false, result: null, canQuiesce: true, hostMode: null,
  onConfirm: does('confirm'), onQuiesceAndRetry: does('retry'), onClose: does('close'),
};
const refused = { ok: false, code: 'agent-busy', error: 'busy' };

interface Case { file: string; component: string; props: object; name: string; start: string; cancel: string; beside: string[] }
const DIALOGS: Record<string, Case> = {
  quit: { file: 'App', component: 'QuitConfirmModal', props: { childNames: ['a'], onAction: does('quit') }, name: 'Quit requested', start: 'Cancel', cancel: 'quit cancel', beside: [] },
  rollback: { file: 'Surgery', component: 'SurgeryDialog', props: rollback, name: 'Roll back the live branch', start: 'Cancel', cancel: 'close', beside: ['close'] },
  suppress: { file: 'Surgery', component: 'SurgeryDialog', props: { ...rollback, request: { ...rollback.request, op: 'suppress' } }, name: 'Suppress 1 message', start: 'Cancel', cancel: 'close', beside: ['close'] },
  image: { file: 'Surgery', component: 'ImageDialog', props: { src: '/media/1', label: 'image/png', onClose: does('close') }, name: 'image/png', start: 'image/png', cancel: 'close', beside: ['close'] },
  update: { file: 'Update', component: 'UpdateDialog', props: { kind: 'back', status, onWay: does('way'), onClose: does('close') }, name: 'Go back', start: 'Cancel', cancel: 'close', beside: ['close'] },
  file: { file: 'Files', component: 'FileViewerModal', props: { file: null, loading: true, onClose: does('close') }, name: 'loading…', start: 'close', cancel: 'close', beside: ['close'] },
};

describe.each(Object.entries(DIALOGS))('the %s dialog', (_what, { file, component, props, name, start, cancel, beside }) => {
  test('is a modal with a name, and starts on the button that changes nothing', async () => {
    const { dialog } = await mount(file, component, props);
    expect(dialog.open).toBe(true);
    const named = [...dialog.all('h2'), ...dialog.all('img')].find((n) => n.props.id === dialog.props['aria-labelledby'])!;
    expect(named.props.alt ?? named.words).toBe(name);
    expect(page.document.activeElement!.words).toStartWith(start);
    page.document.activeElement!.click();
    expect(did).toEqual([cancel]);
  });

  test.each(ESCAPES)('is cancelled by Escape, once (%s)', async (asks) => {
    const { dialog } = await mount(file, component, props);
    dialog.escape(asks);
    expect(did).toEqual([cancel]);
  });

  test('a click beside it cancels, but for the quit dialog, and one in it does nothing', async () => {
    const { dialog } = await mount(file, component, props);
    dialog.click(dialog.all('button')[0]);
    expect(did).toEqual([]);
    dialog.click();
    expect(did).toEqual(beside);
  });

  test('is closed when it goes, so that the browser gives focus back', async () => {
    const { dialog, unmount } = await mount(file, component, props);
    unmount();
    expect(dialog.open).toBe(false);
    expect(did).toEqual([]);
  });
});

test('a click on a picture opens it, and one on the open image closes it', async () => {
  const { root } = await mount('Surgery', 'Lightbox', {});
  const picture = await mount('Surgery', 'MediaView', { mediaType: 'image/png', mediaRef: 'm/0' });
  picture.root.all('button')[0]!.click();
  root.all('dialog')[0]!.all('img')[0]!.click();
  expect(root.all('dialog')).toEqual([]);
});

describe('while a rollback runs', () => {
  test.each(ESCAPES)('Escape does nothing (%s)', async (asks) => {
    const { dialog, setProps } = await mount('Surgery', 'SurgeryDialog', rollback);
    expect(dialog.props.closedby).toBe('closerequest');
    setProps({ pending: true });
    expect(dialog.props.closedby).toBe('none');
    let closes = 0;
    dialog.addEventListener('close', () => { closes++; });
    dialog.escape(asks);
    expect(closes).toBe(asks === 'refusable' ? 0 : 1);
    dialog.click();
    expect(dialog.open).toBe(true);
    expect(did).toEqual([]);
    setProps({ pending: false });
    dialog.escape();
    expect(did).toEqual(['close']);
  });

  test('focus stays in the dialog, on Close once there is a result', async () => {
    const { dialog, setProps, button } = await mount('Surgery', 'SurgeryDialog', rollback);
    button('Roll back').focus();
    setProps({ pending: true });
    expect(page.document.activeElement).toBe(dialog);
    setProps({ pending: false });
    setProps({ result: refused });
    expect(page.document.activeElement!.words).toBe('Close');
  });

  test('a control that has focus keeps it', async () => {
    const { dialog, setProps } = await mount('Surgery', 'SurgeryDialog', rollback);
    const note = dialog.all('input')[0]!;
    note.focus();
    setProps({ pending: true });
    setProps({ pending: false });
    expect(page.document.activeElement).toBe(note);
  });
});

test('focus is in the dialog beneath when the one over it closes, also if what had it is gone', async () => {
  const { dialog, setProps, button } = await mount('Surgery', 'SurgeryDialog', rollback);
  dialog.all('input')[0]!.focus();
  const quit = await mount('App', 'QuitConfirmModal', DIALOGS.quit!.props);
  setProps({ result: refused });
  expect(page.document.activeElement).toBe(quit.button('Cancel'));
  quit.unmount();
  expect(page.document.activeElement).toBe(button('Close'));
});

test('focus stays in the dialog on top when the one beneath it goes', async () => {
  const { unmount } = await mount('Surgery', 'SurgeryDialog', rollback);
  const { button, dialog } = await mount('App', 'QuitConfirmModal', DIALOGS.quit!.props);
  unmount();
  expect(page.document.activeElement).toBe(button('Cancel'));
  const over = await mount('Update', 'UpdateDialog', DIALOGS.update!.props);
  page.document.activeElement = null;
  over.unmount();
  expect(dialog.contains(page.document.activeElement!)).toBe(true);
});

test('a held Enter presses nothing in a dialog', async () => {
  const { dialog } = await mount('Surgery', 'SurgeryDialog', rollback);
  const pressed = (repeat: boolean): boolean => {
    const key = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat });
    dialog.props.onKeyDown(key);
    return !key.defaultPrevented;
  };
  expect([pressed(false), pressed(true)]).toEqual([true, false]);
});

describe('the file viewer on the page', () => {
  class Socket extends EventTarget {
    static OPEN = 1;
    static last: Socket;
    readyState = 1;
    constructor() { super(); Socket.last = this; }
    send(): void {}
    close(): void {}
  }
  const stubs: Record<string, unknown> = {
    WebSocket: Socket,
    ResizeObserver: class { observe(): void {} disconnect(): void {} },
    fetch: async () => new Response('{}'),
    window: Object.assign(new EventTarget(), { setInterval, clearInterval, location: { protocol: 'http:', host: 'page' } }),
  };
  const all = globalThis as unknown as Record<string, unknown>;
  const before = Object.keys(stubs).map((name) => [name, Object.getOwnPropertyDescriptor(all, name)] as const);
  afterAll(() => {
    for (const [name, was] of before) if (was) Object.defineProperty(all, name, was); else delete all[name];
  });

  async function filesPanel() {
    Object.assign(all, stubs);
    page.document = Object.assign(new EventTarget(), { activeElement: null, visibilityState: 'hidden', hasFocus: () => false });
    const { root } = await mount('App', 'App', {});
    const says = (message: object): void => {
      Socket.last.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    };
    const press = (words: string): void => {
      const button = root.all('button').find((b) => b.words.includes(words))!;
      button.focus();
      button.click();
    };
    press('Files');
    says({ type: 'workspace-mounts', loaded: true, mounts: [{ name: 'work', path: '/work', mode: 'read-only' }] });
    press('work');
    says({ type: 'workspace-tree', mount: 'work', entries: [{ path: 'a.txt', size: 1 }, { path: 'b.txt', size: 1 }] });
    return {
      press,
      viewer: () => root.all('dialog')[0],
      comes: (name: string) => says({ type: 'workspace-file', path: `work/${name}`, totalLines: 1, fromLine: 1, toLine: 1, content: name, truncated: false }),
    };
  }

  test('stays closed when its file comes after Escape', async () => {
    const { press, viewer, comes } = await filesPanel();
    press('a.txt');
    expect(page.document.activeElement!.words).toBe('close');
    viewer()!.escape();
    expect(page.document.activeElement!.words).toStartWith('a.txt');
    comes('a.txt');
    expect(viewer()).toBeUndefined();
  });

  test('shows the file opened next, also when the one given up on comes first', async () => {
    const { press, viewer, comes } = await filesPanel();
    press('a.txt');
    viewer()!.escape();
    press('b.txt');
    comes('a.txt');
    comes('b.txt');
    expect(viewer()!.all('h2')[0]!.words).toBe('work/b.txt');
  });
});

test("the update notice's dismiss button has a name", async () => {
  const { root } = await mount('Update', 'UpdateBanner', { status, dismissed: null, onDismiss: does('dismiss') });
  expect(root.all('button').find((b) => b.words === '✕')!.props['aria-label']).toBe('Dismiss the update notice');
});
