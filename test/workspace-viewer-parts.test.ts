/**
 * The Web UI's file viewer reads a long file part by part (#321): the real
 * socket and the framework's own workspace, for the host's files and, through
 * a headless child process, for a fleet child's.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceModule } from '@animalabs/agent-framework';
import { JsStore } from '@animalabs/chronicle';
import { FleetModule } from '../src/modules/fleet-module.js';
import { isClientMessage, type WorkspaceFileMessage } from '../src/web/protocol.js';
import { nextPartStart, partAnswer, partRange } from '../web/src/file-parts.js';
import { connectWhenAccepting } from './ipc-connect.js';
import { startObservedHost, type Connection, type ObservedHost } from './web-ui-observed-host.js';

const BYTE_LIMIT = 256 * 1024;
const LONG = Array.from({ length: 12_001 }, (_, i) => `row ${i + 1}`);
// Two-byte characters, so that a part is cut by its bytes and not by its length.
const WIDE = Array.from({ length: 900 }, (_, i) => `${i + 1} ${'é'.repeat(500)}`);
// Its first line fills the byte limit exactly, with its number and tab.
const EXACT = ['z'.repeat(BYTE_LIMIT - 7), 'after'];
const HUGE = ['before', 'x'.repeat(BYTE_LIMIT + 1000), 'after', 'y'.repeat(BYTE_LIMIT + 1000)];

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${label}`);
    await Bun.sleep(10);
  }
}

describe('a long file in the viewer', () => {
  let dir: string;
  let host: ObservedHost;
  let page: Connection;
  let child: ChildProcess;
  let socket: Socket;
  let store: JsStore;
  let childEvent: (name: string, event: Record<string, unknown>) => void = () => {};

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'viewer-parts-'));
    const files = join(dir, 'files');
    const data = join(dir, 'child');
    mkdirSync(files);
    mkdirSync(data);
    for (const [name, lines] of Object.entries({ long: LONG, wide: WIDE, huge: HUGE, exact: EXACT, empty: [] })) {
      writeFileSync(join(files, `${name}.txt`), lines.join('\n'));
    }
    child = spawn(process.execPath, [new URL('./mock-headless-workspace-child.ts', import.meta.url).pathname], {
      env: { ...process.env, DATA_DIR: data, FILES_DIR: files }, stdio: 'ignore',
    });
    await until(() => existsSync(join(data, 'ipc.sock')), 'the child\'s socket');
    socket = await connectWhenAccepting(join(data, 'ipc.sock'));
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) if (line.trim()) childEvent('kid', JSON.parse(line));
    });

    store = JsStore.openOrCreate({ path: join(dir, 'store') });
    const workspace = new WorkspaceModule({ mounts: [{ name: 'm', path: files, mode: 'read-only', watch: 'never' }] });
    workspace.initStore(store);
    const fleet = new FleetModule({});
    (fleet as unknown as { children: Map<string, unknown> }).children.set('kid', { name: 'kid', socket });
    const stub = {
      name: 'fleet',
      getChildren: () => new Map(),
      autoStartLaunching: () => new Set(),
      onChildEvent: (name: string, listener: typeof childEvent) => { if (name === '*') childEvent = listener; return () => {}; },
      childStates: () => [],
      onChildrenChange: () => () => {},
      notesMessagesTo: () => false,
      requestWorkspaceFile: fleet.requestWorkspaceFile.bind(fleet),
    };
    host = await startObservedHost({
      grants: {},
      framework: { getAllModules: () => [workspace, stub], getHostModeStatus: () => ({ quiesced: false }) },
    });
    page = await host.operator();
  }, 30_000);

  afterAll(async () => {
    page?.ws.close();
    await host?.stop();
    socket?.destroy();
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
    store?.close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  const ask = async (scope: string, path: string, offset?: number): Promise<WorkspaceFileMessage> => {
    const seen = page.framesOf('workspace-file').length;
    page.ws.send(JSON.stringify({ type: 'request-workspace-file', scope, path, offset }));
    await until(() => page.framesOf('workspace-file').length > seen, `${path} from ${offset}`);
    return page.framesOf('workspace-file')[seen] as unknown as WorkspaceFileMessage;
  };
  /** Every part, as the viewer's button asks for them. */
  const readOn = async (scope: string, path: string): Promise<WorkspaceFileMessage[]> => {
    const parts = [await ask(scope, path)];
    for (let next = nextPartStart(parts[0]!); next !== null; next = nextPartStart(parts.at(-1)!)) {
      if (parts.length >= 20) throw new Error(`no end: asked for line ${next}`);
      const part = await ask(scope, path, next);
      expect(partAnswer(parts.at(-1)!, next, part)).toBe('show');
      parts.push(part);
    }
    return parts;
  };
  const shown = (parts: WorkspaceFileMessage[]) =>
    parts.flatMap((part) => part.content.split('\n').map((line) => line.replace(/^\s*\d+\t/, '')));

  for (const scope of ['local', 'kid']) {
    test(`is read to its end, past the line limit (${scope})`, async () => {
      const parts = await readOn(scope, 'm/long.txt');
      expect(parts.map((p) => [p.fromLine, p.toLine, p.truncated]))
        .toEqual([[1, 5000, true], [5001, 10_000, true], [10_001, 12_001, false]]);
      expect(shown(parts)).toEqual(LONG);
    });

    test(`says where it ends when asked past its last line, and an empty file is empty (${scope})`, async () => {
      const past = await ask(scope, 'm/long.txt', 20_000);
      expect(past).toMatchObject({ fromLine: 20_000, toLine: 19_999, totalLines: 12_001, content: '', truncated: false });
      expect(nextPartStart(past)).toBeNull();
      expect(partRange(past)).toBe('no line 20000: the file now has 12001 lines');
      const empty = await ask(scope, 'm/empty.txt');
      expect(empty).toMatchObject({ fromLine: 1, toLine: 0, totalLines: 0, content: '', truncated: false });
    });
  }

  test('loses no line where the byte limit cuts a part short', async () => {
    const parts = await readOn('local', 'm/wide.txt');
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) expect(Buffer.byteLength(part.content)).toBeLessThanOrEqual(BYTE_LIMIT);
    expect(shown(parts)).toEqual(WIDE);
    expect(parts.some((part) => part.lineCut)).toBe(false);
  });

  test('goes on past a line longer than the byte limit, and says that line is cut', async () => {
    const parts = await readOn('local', 'm/huge.txt');
    expect(parts.map((p) => [p.fromLine, p.toLine, p.truncated, p.lineCut ?? false]))
      .toEqual([[1, 1, true, false], [2, 2, true, true], [3, 3, true, false], [4, 4, true, true]]);
    const exact = await readOn('local', 'm/exact.txt');
    expect(exact.map((p) => p.lineCut ?? false)).toEqual([false, false]);
    expect(shown(exact)).toEqual(EXACT);
  });
});

test('a part starts at a whole line from 1', () => {
  const from = (offset: unknown) => isClientMessage({ type: 'request-workspace-file', path: 'm/a', offset });
  expect([undefined, 1, 5001].map(from)).toEqual([true, true, true]);
  expect([0, -1, 1.5, '2', null].map(from)).toEqual([false, false, false, false, false]);
});

test('the viewer shows only the part it asked for', () => {
  const part = (fromLine: number, toLine: number, path = 'm/a') => ({ path, fromLine, toLine, totalLines: 12_000 });
  const first = part(1, 5000);
  expect(partAnswer(null, null, first)).toBe('show');
  expect(partAnswer(first, 5001, part(5001, 10_000))).toBe('show');
  // A process of an older release ignores the offset.
  expect(partAnswer(first, 5001, first)).toBe('offset-ignored');
  // A second click's answer, one that came after the viewer closed, and another file's.
  expect(partAnswer(part(5001, 10_000), 10_001, part(5001, 10_000))).toBe('late');
  expect(partAnswer(null, null, part(5001, 10_000))).toBe('late');
  expect(partAnswer(first, 5001, part(1, 5000, 'm/b'))).toBe('late');
});
