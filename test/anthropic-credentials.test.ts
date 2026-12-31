import { describe, expect, test, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
const realOpenSync = fs.openSync;
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AnthropicOAuthCredentials, ProbeError, CLAUDE_CODE_OAUTH_CLIENT_ID } from '../src/anthropic-credentials.js';

type Call = { url: string; init: RequestInit };

function fakeFetch(handler: (call: Call) => Response | Promise<Response>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function tmpFile(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'anthropic-creds-'));
  const path = join(dir, 'creds.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

describe('bare token', () => {
  test('is not rotatable, has no expiry, and can be replaced', async () => {
    const creds = new AnthropicOAuthCredentials({ token: ' sk-ant-oat01-abc ' });
    expect(creds.currentToken()).toBe('sk-ant-oat01-abc');
    expect(creds.canRefresh()).toBe(false);
    expect(creds.expiresAt()).toBeUndefined();
    expect(creds.fileBacked).toBe(false);
    await expect(creds.refresh()).rejects.toThrow(/no refresh token/);
    creds.setToken('sk-ant-oat01-def');
    expect(creds.currentToken()).toBe('sk-ant-oat01-def');
    expect(await creds.resolver()({ forceRefresh: true })).toEqual({ token: 'sk-ant-oat01-def' });
  });

  test('an empty token is refused', () => {
    expect(() => new AnthropicOAuthCredentials({ token: '  ' })).toThrow(/need a token/);
  });
});

describe('credentials file', () => {
  test('loads Claude Code\'s nested shape, refreshes with a JSON grant, and writes the new pair back (mode 0600)', async () => {
    const path = tmpFile({ claudeAiOauth: { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1_000, scopes: ['user:inference'] } });
    const { fetchImpl, calls } = fakeFetch(() => Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }));
    const creds = new AnthropicOAuthCredentials({ credentialsFile: path, fetchImpl, now: () => 50_000 });
    expect(creds.currentToken()).toBe('old-access');
    expect(creds.canRefresh()).toBe(true);
    expect(creds.expiresAt()).toBe(1_000);
    await creds.refresh();
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe('https://platform.claude.com/v1/oauth/token');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      grant_type: 'refresh_token', refresh_token: 'old-refresh', client_id: CLAUDE_CODE_OAUTH_CLIENT_ID,
    });
    expect(creds.currentToken()).toBe('new-access');
    expect(creds.expiresAt()).toBe(50_000 + 3_600_000);
    const written = JSON.parse(readFileSync(path, 'utf8'));
    expect(written.claudeAiOauth).toMatchObject({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: 50_000 + 3_600_000, scopes: ['user:inference'] });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test('loads the flat shape and keeps it flat on write; a pasted token drops the refresh token', () => {
    const path = tmpFile({ accessToken: 'a', refreshToken: 'r', expiresAt: 5 });
    const creds = new AnthropicOAuthCredentials({ credentialsFile: path });
    expect(creds.canRefresh()).toBe(true);
    creds.setToken('pasted');
    expect(creds.canRefresh()).toBe(false);
    const written = JSON.parse(readFileSync(path, 'utf8'));
    expect(written).toEqual({ accessToken: 'pasted' });
  });

  test('a refresh that lands after the operator pasted a replacement is discarded, in memory and on disk', async () => {
    const path = tmpFile({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1_000 });
    let release!: () => void;
    const { fetchImpl } = fakeFetch(async () => {
      await new Promise<void>((r) => { release = r; });
      return Response.json({ access_token: 'refreshed-old', refresh_token: 'refreshed-old-r', expires_in: 3600 });
    });
    const creds = new AnthropicOAuthCredentials({ credentialsFile: path, fetchImpl, now: () => 50_000 });
    const refresh = creds.refresh();
    await new Promise((r) => setTimeout(r, 0));
    creds.setToken('pasted-new');
    release();
    await expect(refresh).rejects.toThrow(/replaced while the refresh was in flight/);
    expect((await creds.resolver()({} as never)).token).toBe('pasted-new');
    expect(creds.canRefresh()).toBe(false);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ accessToken: 'pasted-new' });
    expect(readFileSync(path, 'utf8')).not.toContain('refreshed-old');
  });

  test('a token endpoint failure surfaces its error text and leaves the credential untouched', async () => {
    const path = tmpFile({ accessToken: 'a', refreshToken: 'r' });
    const { fetchImpl } = fakeFetch(() => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'refresh token revoked' }), { status: 400 }));
    const creds = new AnthropicOAuthCredentials({ credentialsFile: path, fetchImpl });
    await expect(creds.refresh()).rejects.toThrow(/HTTP 400 \(invalid_grant\)/);
    expect(creds.currentToken()).toBe('a');
    expect(creds.canRefresh()).toBe(true);
  });

  test('a write that fails leaves the refreshed credential in use, and reports the file and the error', async () => {
    const path = tmpFile({ accessToken: 'a', refreshToken: 'r' });
    const { fetchImpl } = fakeFetch(() => Response.json({ access_token: 'b', refresh_token: 'r2', expires_in: 60 }));
    const writes: Array<[string, string | undefined]> = [];
    const creds = new AnthropicOAuthCredentials({ credentialsFile: path, fetchImpl, onWriteBack: (file, error) => writes.push([file, error]) });
    const unreachable = join(path, 'nope', 'creds.json'); // path is a file ⇒ ENOTDIR on open
    (creds as unknown as { file: string }).file = unreachable;
    await creds.refresh();
    expect(creds.currentToken()).toBe('b');
    expect(creds.canRefresh()).toBe(true);
    expect(writes).toEqual([[unreachable, expect.stringContaining('ENOTDIR')]]);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ accessToken: 'a', refreshToken: 'r' });
  });

  test('writing back again after a failed write puts the credential in use into the file, and says it succeeded', async () => {
    const path = tmpFile({ accessToken: 'a', refreshToken: 'r' });
    const { fetchImpl } = fakeFetch(() => Response.json({ access_token: 'b', refresh_token: 'r2', expires_in: 60 }));
    const writes: Array<[string, string | undefined]> = [];
    const creds = new AnthropicOAuthCredentials({ credentialsFile: path, fetchImpl, onWriteBack: (file, error) => writes.push([file, error]) });
    (creds as unknown as { file: string }).file = join(path, 'nope', 'creds.json');
    await creds.refresh();
    (creds as unknown as { file: string }).file = path;
    creds.writeBack();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual([path, undefined]);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ accessToken: 'b', refreshToken: 'r2' });
  });

  test('the temp file is created exclusively (no following a pre-planted path)', async () => {
    const path = tmpFile({ accessToken: 'a' });
    const creds = new AnthropicOAuthCredentials({ credentialsFile: path });
    const opened: string[] = [];
    const spy = spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => {
      opened.push(`${String(flags)}:${typeof mode === 'number' ? mode.toString(8) : '-'}`);
      return realOpenSync(p, flags, mode);
    });
    try {
      creds.setToken('z');
    } finally {
      spy.mockRestore();
    }
    expect(opened).toEqual(['wx:600']);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ accessToken: 'z' });
  });

  test('a file without an accessToken is refused at load', () => {
    const path = tmpFile({ claudeAiOauth: { refreshToken: 'r' } });
    expect(() => new AnthropicOAuthCredentials({ credentialsFile: path })).toThrow(/no accessToken/);
  });
});

describe('a credentials file that stops being valid JSON while the host runs', () => {
  const BROKEN = '{ "claudeAiOauth": { "accessToken": "a", "scopes": ["user:inference"], }, "note": "keep" }';
  function running() {
    const path = tmpFile({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r' } });
    const writes: Array<{ error?: string; copy?: string }> = [];
    const { fetchImpl } = fakeFetch(() => Response.json({ access_token: 'b', refresh_token: 'r2', expires_in: 60 }));
    const creds = new AnthropicOAuthCredentials({
      credentialsFile: path, fetchImpl, now: () => 0,
      onWriteBack: (_file, error, copy) => writes.push({ ...(error !== undefined ? { error } : {}), ...(copy !== undefined ? { copy } : {}) }),
    });
    return { path, creds, writes, names: () => readdirSync(dirname(path)).sort() };
  }

  for (const [what, bytes] of [
    ['a trailing comma', Buffer.from(BROKEN)],
    ['UTF-16LE with its mark', Buffer.from('\uFEFF{"claudeAiOauth":{"accessToken":"a"},"note":"keep"}', 'utf16le')],
  ] as const) {
    test(`${what}: a refresh keeps its bytes in a 0600 copy, says where, and writes the new pair`, async () => {
      const { path, creds, writes, names } = running();
      writeFileSync(path, bytes);
      chmodSync(path, 0o644);
      await creds.refresh();
      const copy = `${path}.unparsed`;
      expect(readFileSync(copy).equals(bytes)).toBe(true);
      expect(statSync(copy).mode & 0o777).toBe(0o600);
      expect(writes).toEqual([{ copy }]);
      expect(names()).toEqual(['creds.json', 'creds.json.unparsed']);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ claudeAiOauth: { accessToken: 'b', refreshToken: 'r2', expiresAt: 60_000 } });
    });
  }

  test('a name that is taken is left alone, be it an earlier copy, the same bytes readable by others, or a link', () => {
    const { path, creds, writes } = running();
    writeFileSync(path, BROKEN);
    creds.setToken('one');
    creds.setToken('two');
    chmodSync(`${path}.unparsed`, 0o644);
    symlinkSync(path, `${path}.unparsed-2`);
    writeFileSync(path, BROKEN);
    creds.setToken('three');
    writeFileSync(path, '{ another');
    creds.setToken('four');
    expect(writes).toEqual([{ copy: `${path}.unparsed` }, {}, { copy: `${path}.unparsed-3` }, { copy: `${path}.unparsed-4` }]);
    expect(readFileSync(`${path}.unparsed`, 'utf8')).toBe(BROKEN);
    expect(readFileSync(`${path}.unparsed-3`, 'utf8')).toBe(BROKEN);
    expect(statSync(`${path}.unparsed-3`).mode & 0o777).toBe(0o600);
    expect(readFileSync(`${path}.unparsed-4`, 'utf8')).toBe('{ another');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ claudeAiOauth: { accessToken: 'four' } });
  });

  for (const [what, prepare] of [
    ['missing', (path: string) => unlinkSync(path)],
    ['empty', (path: string) => writeFileSync(path, '')],
  ] as const) {
    test(`a file that is ${what} is written with no copy`, () => {
      const { path, creds, writes, names } = running();
      prepare(path);
      creds.setToken('pasted');
      expect(writes).toEqual([{}]);
      expect(names()).toEqual(['creds.json']);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ claudeAiOauth: { accessToken: 'pasted' } });
    });
  }

  test('a file that can\'t be read is still replaced, so that a rotated pair outlives the process', async () => {
    const { path, creds, writes } = running();
    const real = fs.readFileSync as (...args: unknown[]) => unknown;
    const spy = spyOn(fs, 'readFileSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (p === path) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return real(p, ...rest);
    }) as never);
    try {
      await creds.refresh();
    } finally {
      spy.mockRestore();
    }
    expect(writes).toEqual([{}]);
    expect(new AnthropicOAuthCredentials({ credentialsFile: path }).currentToken()).toBe('b');
  });

  for (const [what, fn, fails] of [
    ['the copy can\'t be made', 'openSync', (args: unknown[], path: string) => args[0] === `${path}.unparsed`],
    ['the file can\'t be replaced', 'renameSync', (args: unknown[], path: string) => args[1] === path],
  ] as const) {
    test(`when ${what}, each write fails, leaving the file as it was and nothing beside it; a later one succeeds`, () => {
      const { path, creds, writes, names } = running();
      writeFileSync(path, BROKEN);
      const real = fs[fn] as (...args: unknown[]) => unknown;
      const spy = spyOn(fs, fn).mockImplementation(((...args: unknown[]) => {
        if (fails(args, path)) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
        return real(...args);
      }) as never);
      try {
        creds.setToken('pasted');
        creds.writeBack();
      } finally {
        spy.mockRestore();
      }
      expect(writes).toEqual([{ error: 'EIO: i/o error' }, { error: 'EIO: i/o error' }]);
      expect(names()).toEqual(['creds.json']);
      expect(readFileSync(path, 'utf8')).toBe(BROKEN);
      creds.writeBack();
      expect(writes[2]).toEqual({ copy: `${path}.unparsed` });
      expect(readFileSync(`${path}.unparsed`, 'utf8')).toBe(BROKEN);
      expect(new AnthropicOAuthCredentials({ credentialsFile: path }).currentToken()).toBe('pasted');
    });
  }
});

describe('resolver', () => {
  test('forceRefresh does NOT rotate by default (operator-driven), and does with autoRefresh', async () => {
    const path = tmpFile({ accessToken: 'a', refreshToken: 'r' });
    const { fetchImpl, calls } = fakeFetch(() => Response.json({ access_token: 'b', expires_in: 10 }));
    const manual = new AnthropicOAuthCredentials({ credentialsFile: path, fetchImpl });
    expect(await manual.resolver()({ forceRefresh: true })).toEqual({ token: 'a' });
    expect(calls.length).toBe(0);
    const auto = new AnthropicOAuthCredentials({ credentialsFile: path, fetchImpl, autoRefresh: true });
    expect(await auto.tokenResolver()({ forceRefresh: false })).toBe('a');
    expect(await auto.tokenResolver()({ forceRefresh: true })).toBe('b');
    expect(calls.length).toBe(1);
  });
});

describe('probe', () => {
  test('reads the usage endpoint with the current bearer; 401 is a ProbeError with status', async () => {
    let status = 200;
    const { fetchImpl, calls } = fakeFetch(() => new Response('{}', { status }));
    const creds = new AnthropicOAuthCredentials({ token: 'tok', fetchImpl, baseURL: 'https://gw.example/' });
    await creds.probe();
    expect(calls[0]!.url).toBe('https://gw.example/api/oauth/usage');
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe('Bearer tok');
    status = 401;
    const err = await creds.probe().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProbeError);
    expect((err as ProbeError).status).toBe(401);
  });
});
