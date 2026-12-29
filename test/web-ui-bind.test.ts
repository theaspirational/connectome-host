import { describe, test, expect, afterEach } from 'bun:test';
import type { ModuleContext } from '@animalabs/agent-framework';
import {
  WebUiModule,
  stopWebUiServer,
} from '../src/modules/web-ui-module.js';

afterEach(async () => {
  await stopWebUiServer();
});

describe('WebUiModule bind safety', () => {
  test('default bind (0.0.0.0) without basicAuth refuses to start', async () => {
    const mod = new WebUiModule({ port: 0 });
    await expect(mod.start({} as ModuleContext)).rejects.toThrow(/without auth/i);
  });

  test('explicit non-loopback host without basicAuth refuses to start', async () => {
    const mod = new WebUiModule({ port: 0, host: '0.0.0.0' });
    await expect(mod.start({} as ModuleContext)).rejects.toThrow(/without auth/i);
  });

  test('loopback bind without basicAuth is allowed (local dev)', async () => {
    for (const host of ['127.0.0.1', 'localhost', '::1']) {
      const mod = new WebUiModule({ port: 0, host });
      await mod.start({} as ModuleContext);
      await mod.stop();
      await stopWebUiServer();
    }
  });

  test('without basicAuth, allowedOrigins other than a non-empty list of http or https URLs on a loopback name refuses to start, naming what it refused and both ways out', async () => {
    for (const [allowedOrigins, named] of [
      [[], 'allowedOrigins: []'],
      [['null'], '"null"'],
      [['http://127.0.0.1:7340', 'https://admin.example.internal'], '"https://admin.example.internal"'],
      [['ws://127.0.0.1:7340'], '"ws://127.0.0.1:7340"'],
      [[undefined as unknown as string], 'the allowedOrigins entry undefined'],
      [[['http://localhost:5173']] as unknown as string[], 'the allowedOrigins entry ["http://localhost:5173"]'],
      [['http://localhost.rebind.example'], '"http://localhost.rebind.example"'],
      ['http://localhost:5173' as unknown as string[], 'allowedOrigins "http://localhost:5173", which isn\'t a list,'],
      [{ a: 1 } as unknown as string[], 'allowedOrigins {"a":1}, which isn\'t a list,'],
    ] as const) {
      const given = (Array.isArray(allowedOrigins) ? [...allowedOrigins] : allowedOrigins) as string[];
      const refused = new WebUiModule({ port: 0, host: '127.0.0.1', allowedOrigins: given }).start({} as ModuleContext);
      await expect(refused).rejects.toThrow(named);
      await expect(refused).rejects.toThrow('Set basicAuth and make allowedOrigins a non-empty list of http or https origins, or remove allowedOrigins');
    }
  });

  test('with basicAuth, allowedOrigins other than a non-empty list of http or https URLs refuses to start, naming what it refused', async () => {
    const basicAuth = { username: 'admin', password: 'open-sesame' };
    for (const [allowedOrigins, named] of [
      [[], 'allowedOrigins: []'],
      [['null'], '"null"'],
      [['https://admin.example.internal', 'ws://admin.example.internal'], '"ws://admin.example.internal"'],
      [[['https://admin.example.internal']] as unknown as string[], 'the allowedOrigins entry ["https://admin.example.internal"]'],
      ['https://admin.example.internal' as unknown as string[], 'allowedOrigins "https://admin.example.internal", which isn\'t a list,'],
    ] as const) {
      const given = (Array.isArray(allowedOrigins) ? [...allowedOrigins] : allowedOrigins) as string[];
      const refused = new WebUiModule({ port: 0, host: '127.0.0.1', allowedOrigins: given, basicAuth }).start({} as ModuleContext);
      await expect(refused).rejects.toThrow(named);
      await expect(refused).rejects.toThrow('List the origins to accept, or remove allowedOrigins');
    }
  });

  test('without basicAuth, a list of http or https URLs on a loopback name, any port, or a null list starts; with basicAuth, a list of http or https URLs does', async () => {
    const auth = { username: 'admin', password: 'open-sesame' };
    for (const config of [
      { allowedOrigins: ['http://localhost:5173', 'https://[::1]:7340', 'http://127.0.0.1', 'http://localhost:80', 'http://localhost:5173/', 'http://localhost:5173/app'] },
      { allowedOrigins: null as unknown as string[] },
      { allowedOrigins: ['https://admin.example.internal', 'http://127.0.0.1:5173'], basicAuth: auth },
      { allowedOrigins: null as unknown as string[], basicAuth: auth },
    ]) {
      const mod = new WebUiModule({ port: 0, host: '127.0.0.1', ...config });
      await mod.start({} as ModuleContext);
      await mod.stop();
      await stopWebUiServer();
    }
  });

  test('basicAuth whose username or password is empty, missing or not a string refuses to start, naming the .env route', async () => {
    for (const basicAuth of [
      { username: 'admin', password: '' },
      { username: '', password: 'open-sesame' },
      { username: 'admin' } as unknown as { username: string; password: string },
      { username: 'admin', password: 42 } as unknown as { username: string; password: string },
    ]) {
      const refused = new WebUiModule({ port: 0, host: '127.0.0.1', basicAuth }).start({} as ModuleContext);
      await expect(refused).rejects.toThrow('username or password is empty, missing or not a string');
      await expect(refused).rejects.toThrow('.env');
    }
  });

  test('non-loopback bind WITH basicAuth is allowed', async () => {
    const mod = new WebUiModule({
      port: 0,
      host: '0.0.0.0',
      basicAuth: { username: 'admin', password: 'open-sesame' },
    });
    await mod.start({} as ModuleContext);
    await mod.stop();
  });

  test('an address it cannot have leaves the host running without its Web UI, and says why and what to do', async () => {
    const taken = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('other') }), port = taken.port!;
    const said: string[] = [];
    const log = console.error;
    console.error = (...args: unknown[]) => { said.push(args.join(' ')); };
    try {
      const auth = { username: 'admin', password: 'open-sesame' };
      const module = new WebUiModule({ port: port, host: '127.0.0.1', basicAuth: auth });
      await module.start({} as ModuleContext);
      expect(module.listeningUrl()).toBeNull();
      expect(said).toEqual([`[webui] cannot listen on http://127.0.0.1:${port}: another program has that port. This host runs without its Web UI. ` +
        'It tries again until it can. Free the port, or set another modules.webui.port or host and restart.']);
      // What the host does with the module afterwards goes on without a server.
      module.setApp({} as never);
      await module.stop();
      // An address of no interface here (TEST-NET-1).
      const elsewhere = new WebUiModule({ port: 0, host: '192.0.2.1', basicAuth: auth });
      await elsewhere.start({} as ModuleContext);
      expect(elsewhere.listeningUrl()).toBeNull();
      expect(said[1]).toContain('this computer has no such address now');
      // The other program still has its port, and once it is free the next start takes it.
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('other');
      await taken.stop(true);
      await module.start({} as ModuleContext);
      expect(module.listeningUrl()).toBe(`http://127.0.0.1:${port}`);
    } finally {
      console.error = log;
      await taken.stop(true);
    }
  });

  test('a port freed later is taken without a restart, and the page then has the app it was given meanwhile', async () => {
    const taken = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('other') }), port = taken.port!;
    const log = console.error, later = globalThis.setTimeout;
    const tries: (() => void)[] = [];
    console.error = () => {};
    globalThis.setTimeout = ((run: () => void) => { tries.push(run); return { unref() {} }; }) as never;
    const module = new WebUiModule({ port, host: '127.0.0.1', basicAuth: { username: 'admin', password: 'open-sesame' } });
    const given: unknown[] = [];
    const setApp = module.setApp.bind(module);
    module.setApp = (app) => { given.push(app); if (given.length === 1) setApp(app); };
    try {
      await module.start({} as ModuleContext);
      const app = {} as never;
      module.setApp(app);
      tries.shift()!();
      await Promise.resolve();
      expect(module.listeningUrl()).toBeNull();
      expect(tries.length).toBe(1);
      await taken.stop(true);
      tries.shift()!();
      await Promise.resolve();
      expect(module.listeningUrl()).toBe(`http://127.0.0.1:${port}`);
      expect(given).toEqual([app, app]);
      expect(tries).toEqual([]);
    } finally {
      globalThis.setTimeout = later;
      console.error = log;
      await taken.stop(true);
    }
  });

  test('a stopped module does not listen any more, and a name that leads nowhere is asked about without Bun.serve', async () => {
    const log = console.error, later = globalThis.setTimeout, cancel = globalThis.clearTimeout, serve = Bun.serve;
    const tries: (() => void)[] = [], cancelled: unknown[] = [], said: unknown[] = [];
    let served = 0;
    console.error = (...args: unknown[]) => { said.push(args); };
    globalThis.setTimeout = ((run: () => void) => { tries.push(run); return { id: tries.length, unref() {} }; }) as never;
    globalThis.clearTimeout = ((timer?: { id: number }) => { if (timer) cancelled.push(timer.id); }) as never;
    Bun.serve = (() => { served += 1; throw Object.assign(new Error('no'), { code: 'EAI_AGAIN' }); }) as never;
    try {
      const module = new WebUiModule({ port: 0, host: 'leads-nowhere.invalid', basicAuth: { username: 'admin', password: 'open-sesame' } });
      await module.start({} as ModuleContext);
      tries.shift()!();
      for (let i = 0; i < 500 && tries.length === 0; i += 1) await Bun.sleep(10);
      expect([served, tries.length, said.length]).toEqual([1, 1, 1]);
      await module.stop();
      expect(cancelled).toContain(1);
    } finally {
      Bun.serve = serve;
      globalThis.setTimeout = later;
      globalThis.clearTimeout = cancel;
      console.error = log;
    }
  });

  test('a host with a port, a scheme or a space refuses to start', async () => {
    for (const host of ['127.0.0.1:7340', 'http://localhost', ' 0.0.0.0', '']) {
      const module = new WebUiModule({ port: 0, host, basicAuth: { username: 'admin', password: 'open-sesame' } });
      await expect(module.start({} as ModuleContext)).rejects.toThrow('an address or a host name alone');
    }
  });

  test('a port that is no port still refuses to start', async () => {
    const module = new WebUiModule({ port: 70000, host: '127.0.0.1' });
    await expect(module.start({} as ModuleContext)).rejects.toThrow('out of range');
  });
});
