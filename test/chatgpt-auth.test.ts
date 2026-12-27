// The Host's own ChatGPT sign-in, against a stand-in for OpenAI. Invented accounts and tokens; no network.
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from 'bun:test';
import { mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { MembraneError, type ProviderRequest } from '@animalabs/membrane';
import { ChatGptAuth, CodexSubscriptionAdapter, type ChatGptAuthConfig } from '../src/codex-subscription-adapter.js';
import { CredentialMonitor } from '../src/credential-state.js';
import { LoggingProviderAdapter } from '../src/logging-provider-wrapper.js';
import { hostMembraneRetry } from '../src/membrane-retry.js';
import { modelRows } from '../src/provider-models.js';
import { parseCodexRateLimits } from '../src/quota-meter.js';
import { codexLoginFixture } from './fixtures/codex-login.js';

const request: ProviderRequest = { model: 'gpt-5.4', messages: [], maxTokens: 100 };
const completed = () => new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n');
let login: ReturnType<typeof codexLoginFixture>, printed: Mock<typeof console.error>;
const auths: ChatGptAuth[] = [];
beforeEach(() => { login = codexLoginFixture(); printed = spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { for (const auth of auths.splice(0)) auth.dispose(); printed.mockRestore(); login.remove(); });
const make = (config: ChatGptAuthConfig = {}) => { const auth = new ChatGptAuth({ onLoginRequired() {}, ...login.config, ...config }); auths.push(auth); return auth; };
const EXPIRED = -1000, SOON = 60_000;

describe('the token', () => {
  test('is used as it stands while it lasts, and the account with it', async () => {
    const { access_token } = login.signedIn('account-two'), auth = make();
    expect(await auth.getAccessToken()).toBe(access_token);
    expect(auth.getAccountId()).toBe('account-two');
    expect(login.openai.asked).toEqual([]);
  });

  test('is renewed shortly before it ends, and what comes back is kept in the same format', async () => {
    login.signedIn('account-one', SOON, document => { (document.tokens as Record<string, unknown>).oauth_provenance = { issuer: 'x' }; document.other = 1; });
    const token = await make().getAccessToken(), kept = login.read()!;
    expect(kept.tokens.access_token).toBe(token);
    expect(kept.tokens).toMatchObject({ refresh_token: 'refresh-2', account_id: 'account-one', oauth_provenance: { issuer: 'x' } } as never);
    expect([kept.auth_mode, kept.other, kept.OPENAI_API_KEY]).toEqual(['chatgpt', 1, null]);
    expect(Date.now() - Date.parse(kept.last_refresh!)).toBeLessThan(5000);
    expect(statSync(login.file).mode & 0o777).toBe(0o600);
    expect(readdirSync(login.config.codexHome).sort()).toEqual(['auth.json', 'auth.lock']);
  });

  test('that says nothing about its end is renewed after eight days', async () => {
    const plain = (days: number) => login.signedIn('a', undefined, document => {
      (document.tokens as Record<string, unknown>).access_token = 'opaque';
      document.last_refresh = new Date(Date.now() - days * 24 * 3600_000).toISOString();
    });
    plain(7); expect(await make().getAccessToken()).toBe('opaque');
    plain(9); expect(await make().getAccessToken()).not.toBe('opaque');
  });

  test('is renewed once for everyone who asks at the same time', async () => {
    login.signedIn('account-one', EXPIRED);
    const auth = make(), tokens = await Promise.all([auth.getAccessToken(), auth.getAccessToken(), auth.getAccessToken(true), auth.getAccessToken(true)]);
    expect(new Set(tokens.slice(0, 2)).size).toBe(1);
    expect(tokens[2]).toBe(tokens[3]!);
    expect(login.read()!.tokens.access_token).toBe(tokens[3]!);
  });

  test('is renewed once over two Hosts that share a directory', async () => {
    login.signedIn('account-one', EXPIRED);
    login.openai.answer = path => { if (path === '/oauth/token') { login.openai.answer = undefined; return Bun.sleep(300).then(() => fetch('https://auth.openai.com/oauth/token', { method: 'POST', body: 'grant_type=refresh_token&refresh_token=refresh-1' })); } return undefined; };
    const [one, two] = await Promise.all([make().getAccessToken(), Bun.sleep(50).then(() => make().getAccessToken())]);
    expect(two).toBe(one);
    expect(login.openai.asked).toEqual(['token/refresh', 'token/refresh']); // the held one and its answer
  });

  test('that somebody else has renewed is taken from the file after a 401', async () => {
    login.signedIn();
    const auth = make();
    await auth.getAccessToken();
    const { access_token } = login.signedIn('account-one');
    expect(await auth.getAccessToken(true)).toBe(access_token);
    expect(login.openai.asked).toEqual([]);
    await auth.getAccessToken(true);
    expect(login.openai.asked).toEqual(['token/refresh']);
  });

  test('a Codex CLI that renews in the same moment wins, and its pair is used', async () => {
    login.signedIn('account-one', EXPIRED);
    let theirs = '';
    login.openai.answer = path => {
      if (path !== '/oauth/token') return undefined;
      login.openai.answer = undefined;
      theirs = login.signedIn().access_token;
      return Response.json({ error: 'refresh_token_reused' }, { status: 401 });
    };
    expect(await make().getAccessToken()).toBe(theirs);
    expect(login.openai.asked).toEqual(['token/refresh']);
  });

  test('that is still good is used when it can\'t be renewed just now; one that has ended is an error to try again', async () => {
    const { access_token } = login.signedIn('account-one', SOON);
    login.openai.answer = path => path === '/oauth/token' ? new Response('<html>private</html>', { status: 503 }) : undefined;
    expect(await make().getAccessToken()).toBe(access_token);
    login.signedIn('account-one', EXPIRED);
    const failure = await make().getAccessToken().catch(error => error);
    expect(failure).toBeInstanceOf(MembraneError);
    expect(failure).toMatchObject({ type: 'network', retryable: true, message: expect.stringContaining('HTTP 503') });
    // A page on the way is no word about the sign-in.
    login.openai.answer = path => path === '/oauth/token' ? new Response('blocked', { status: 403 }) : undefined;
    expect(await make().getAccessToken().catch(error => error)).toMatchObject({ type: 'network', retryable: true });
    login.openai.answer = undefined;
    expect(login.read()!.tokens.refresh_token).toBe('refresh-2');
    expect(await make().getAccessToken()).toBe(login.read()!.tokens.access_token!);
  });

  test('refused for good asks for a new sign-in, and is not tried again', async () => {
    login.signedIn('account-one', EXPIRED);
    login.openai.answer = path => path === '/oauth/token' ? Response.json({ error: { code: 'refresh_token_invalidated' } }, { status: 401 }) : undefined;
    const auth = make({ requireExistingLogin: true });
    for (let i = 0; i < 2; i++) await expect(auth.getAccessToken()).rejects.toMatchObject({ type: 'auth', retryable: false });
    expect(login.openai.asked).toEqual(['token/refresh']);
    expect(auth.canRefresh()).toBe(false);
    login.openai.answer = undefined;
    const { access_token } = login.signedIn(); // signed in elsewhere: no restart
    expect(await auth.getAccessToken()).toBe(access_token);
    expect(auth.canRefresh()).toBe(true);
  });

  test('a sign-in or a sign-out made while OpenAI answers has the last word', async () => {
    for (const out of [false, true]) {
      login.signedIn('account-old', EXPIRED);
      let theirs: string | undefined;
      login.openai.answer = path => {
        if (path !== '/oauth/token') return undefined;
        login.openai.answer = undefined;
        if (out) rmSync(login.file); else theirs = login.signedIn('account-new').access_token;
        return Response.json({ access_token: 'late', refresh_token: 'late' });
      };
      const auth = make({ requireExistingLogin: true });
      if (out) await expect(auth.getAccessToken()).rejects.toMatchObject({ type: 'auth' });
      else expect([await auth.getAccessToken(), auth.getAccountId()]).toEqual([theirs!, 'account-new']);
      expect(login.read()?.tokens.access_token).toBe(theirs!);
    }
  });

  test('refused for another reason than the token itself is asked for again later', async () => {
    login.signedIn('account-one', EXPIRED);
    login.openai.answer = path => path === '/oauth/token' ? Response.json({ error: { code: 'unsupported_country_region_territory' } }, { status: 403 }) : undefined;
    const auth = make({ requireExistingLogin: true });
    await expect(auth.getAccessToken()).rejects.toMatchObject({ type: 'network', retryable: true, message: expect.stringContaining('unsupported_country') });
    login.openai.answer = undefined;
    expect(await auth.getAccessToken()).toBeString();
  });

  test('is renewed once over two homes that link to one file', async () => {
    login.signedIn('account-one', EXPIRED);
    const homes = ['a', 'b'].map(name => { const home = join(login.config.codexHome, name); mkdirSync(home); symlinkSync(login.file, join(home, 'auth.json')); return home; });
    const [one, two] = await Promise.all(homes.map(codexHome => make({ codexHome }).getAccessToken()));
    expect(one).toBe(two!);
    expect(login.openai.asked).toEqual(['token/refresh']);
  });

  test('that waits to be written outlives a file that can\'t be read for a moment', async () => {
    login.signedIn('account-one', EXPIRED);
    const auth = make({ requireExistingLogin: true }), fs = await import('node:fs');
    const write = spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    const token = await auth.getAccessToken();
    const read = spyOn(fs, 'readFileSync').mockImplementation(() => { throw Object.assign(new Error('io'), { code: 'EIO' }); });
    expect(await auth.getAccessToken()).toBe(token);
    read.mockRestore(); write.mockRestore();
    auth.dispose();
    await auth.settled();
    expect(login.read()!.tokens.access_token).toBe(token);
  });

  test('is not lost to a file that another program has cut off for a moment', async () => {
    login.signedIn('account-one', EXPIRED);
    const auth = make(), whole = JSON.stringify(login.read());
    login.openai.answer = path => { if (path === '/oauth/token') writeFileSync(login.file, ''); return undefined; };
    const token = await auth.getAccessToken();
    expect(whole).not.toContain(token);
    expect(login.read()!.tokens).toMatchObject({ access_token: token, refresh_token: 'refresh-2' } as never);
  });

  test('goes out with its own account while the next renewal waits', async () => {
    login.signedIn('account-one', EXPIRED);
    const real = globalThis.fetch, seen: (string | null)[] = [];
    globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).endsWith('/responses')) { await Bun.sleep(20); return real(url, init); }
      seen.push(new Headers(init?.headers).get('chatgpt-account-id'));
      return completed();
    }, { preconnect() {} }) as typeof fetch;
    try {
      const auth = make(), adapter = new CodexSubscriptionAdapter({ authProvider: auth });
      await Promise.all([adapter.complete(request), adapter.complete(request), auth.getAccessToken(true)]);
    } finally { globalThis.fetch = real; }
    expect(seen).toEqual(['account-one', 'account-one']);
  });

  test('that can\'t be written stays in use and is written later', async () => {
    login.signedIn('account-one', EXPIRED);
    const seen: Array<string | undefined> = [], auth = make({ onWriteBack: (_file, error) => seen.push(error) }), home = login.config.codexHome;
    // Root writes past permissions, so the place itself is taken: a directory can't be replaced by a file.
    const write = spyOn(await import('node:fs'), 'renameSync').mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    const first = await auth.getAccessToken();
    expect(await auth.getAccessToken()).toBe(first);
    write.mockRestore();
    expect(login.read()!.tokens.refresh_token).toBe('refresh-1');
    expect(readdirSync(home).sort()).toEqual(['auth.json', 'auth.lock']);
    auth.writeBack();
    expect(login.read()!.tokens.access_token).toBe(first);
    expect(seen).toEqual(['ENOSPC', 'ENOSPC', undefined]);
    expect(login.openai.asked).toEqual(['token/refresh']);
  });

  test('a linked auth.json stays a link', async () => {
    login.signedIn('account-one', EXPIRED);
    const elsewhere = join(login.config.codexHome, 'elsewhere');
    mkdirSync(elsewhere); writeFileSync(join(elsewhere, 'mine.json'), JSON.stringify(login.read())); rmSync(login.file);
    symlinkSync(join(elsewhere, 'mine.json'), login.file);
    const token = await make().getAccessToken();
    expect(JSON.parse(await Bun.file(join(elsewhere, 'mine.json')).text()).tokens.access_token).toBe(token);
  });

  test('a renewal under way is finished and written after dispose', async () => {
    login.signedIn('account-one', EXPIRED);
    const auth = make();
    const calls = [auth.getAccessToken().catch(() => {}), auth.getAccessToken(true).catch(error => error.message)];
    auth.dispose();
    await auth.settled();
    expect(login.read()!.tokens.refresh_token).toBe('refresh-2');
    expect(await calls[1]!).toBe('The Host is stopping');
    expect(login.openai.asked).toEqual(['token/refresh']);
  });
});

describe('signing in', () => {
  test('shows the page and the code, waits, and keeps the tokens', async () => {
    const shown: unknown[] = [], auth = make({ onLoginRequired: details => { shown.push(details); login.openai.approve(); } });
    const token = await auth.getAccessToken();
    expect(shown).toEqual([{ verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'TEST-CODE1' }]);
    expect(login.read()).toMatchObject({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: token, refresh_token: 'refresh-1', account_id: 'account-one' } });
    expect(statSync(login.file).mode & 0o777).toBe(0o600);
    expect(inspect(auth, { depth: 5, showHidden: true })).not.toContain(token);
  });

  test('waits on through a network that is away for a moment and a request to slow down', async () => {
    let asked = 0;
    login.openai.answer = path => {
      if (!path.endsWith('/deviceauth/token')) return undefined;
      if (++asked === 1) return Promise.reject(new Error('private https://auth.openai.com/?token=x'));
      return asked === 2 ? new Response('', { status: 502 }) : undefined;
    };
    login.openai.approve();
    expect(await make().getAccessToken()).toBeString();
    expect(asked).toBe(3);
  }, 10_000);

  test('an earlier sign-in serves until the new code is typed, for calls and for what is read', async () => {
    const { access_token } = login.signedIn(), codes: string[] = [];
    let started!: () => void;
    const prompt = new Promise<void>(resolve => { started = resolve; }), auth = make({ onLoginRequired: ({ userCode }) => { codes.push(userCode); started(); } });
    const again = auth.login();
    await prompt;
    expect(await auth.getAccessToken()).toBe(access_token);
    await auth.readModels();
    login.openai.approve();
    await again;
    expect(login.read()!.tokens.refresh_token).toBe('refresh-2');
    expect(await auth.getAccessToken()).toBe(login.read()!.tokens.access_token!);
    expect([codes.length, login.openai.asked.includes('revoke')]).toEqual([1, false]);
  });

  test('a sign-in that fails after the code was typed leaves the earlier one good', async () => {
    login.signedIn(); login.openai.approve();
    let exchange = true;
    login.openai.answer = (path, body) => exchange && path === '/oauth/token' && body.includes('authorization_code') ? new Response('', { status: 503 }) : undefined;
    const auth = make();
    await expect(auth.login()).rejects.toThrow('ChatGPT login failed: auth.openai.com answered HTTP 503');
    exchange = false;
    await auth.getAccessToken(true);
    expect(login.read()!.tokens.refresh_token).toBe('refresh-2');
  }, 10_000);

  test('a restarted login shows a new code, and the call that waited goes on with it', async () => {
    let codes = 0;
    const auth = make({ onLoginRequired: () => { if (++codes === 2) login.openai.approve(); } }), waiting = auth.getAccessToken();
    while (codes === 0) await Bun.sleep(5);
    await expect(auth.readRateLimits()).rejects.toThrow('not signed in to ChatGPT'); // and doesn't wait for the person
    await auth.login();
    expect(await waiting).toBe(login.read()!.tokens.access_token!);
    expect(codes).toBe(2);
  });

  test('a cancelled second sign-in leaves the first', async () => {
    const { access_token } = login.signedIn();
    let started!: () => void;
    const prompt = new Promise<void>(resolve => { started = resolve; }), auth = make({ onLoginRequired: () => started() });
    const second = auth.login().catch(error => error.message);
    await prompt;
    expect(await auth.cancelLogin()).toBe(true);
    expect(await second).toBe('ChatGPT login cancelled (restart requested)');
    expect(await auth.cancelLogin()).toBe(false);
    expect(await auth.getAccessToken()).toBe(access_token);
  });

  test('ends when nobody types the code, or when OpenAI refuses', async () => {
    await expect(make({ loginTimeoutMs: 1200 }).getAccessToken()).rejects.toThrow('ChatGPT login failed: the code was not typed in time');
    login.openai.answer = path => path.endsWith('/usercode') ? Response.json({ error: { code: 'device_code_disabled', message: 'private words' } }, { status: 400 }) : undefined;
    await expect(make().getAccessToken()).rejects.toThrow('ChatGPT login failed: auth.openai.com answered HTTP 400 (device_code_disabled)');
    login.openai.answer = path => path.endsWith('/usercode') ? Response.json({ device_auth_id: 'x', user_code: '\u001b[2J evil' }) : undefined;
    await expect(make().getAccessToken()).rejects.toThrow('without a code');
    expect(login.read()).toBeUndefined();
  });

  test('a call that joins a read without a sign-in goes on to sign in', async () => {
    login.openai.approve();
    const auth = make(), models = auth.readModels().catch(error => error.message);
    expect(await auth.getAccessToken()).toBeString();
    expect(await models).toBe('not signed in to ChatGPT');
  });

  test('logout ends the sign-in at OpenAI and here', async () => {
    login.signedIn();
    const auth = make();
    await auth.getAccessToken();
    await auth.logout();
    expect([login.read(), auth.getAccountId(), auth.canRefresh(), login.openai.asked]).toEqual([undefined, undefined, false, ['revoke']]);
  });

  test('a sign-in with an API key, an unreadable file and a broken one are no ChatGPT sign-in, and the file is not quoted', async () => {
    const auth = make({ requireExistingLogin: true });
    const states: Array<() => void> = [
      () => {},
      () => login.signedIn('a', undefined, document => { document.auth_mode = 'apikey'; document.OPENAI_API_KEY = 'sk-private'; }),
      () => writeFileSync(login.file, '{"tokens":{"access_token":s3cret'),
      () => writeFileSync(login.file, JSON.stringify({ tokens: { refresh_token: 's3cret' } })),
      () => { rmSync(login.file); mkdirSync(login.file); },
    ];
    for (const state of states) for (const force of [false, true]) {
      state();
      const error = await auth.getAccessToken(force).catch(error => error);
      expect(error).toMatchObject({ type: 'auth', retryable: false, message: expect.stringContaining('existing ChatGPT sign-in') });
      expect(inspect(error) + JSON.stringify(printed.mock.calls)).not.toMatch(/s3cret|sk-private/u);
      if (state === states.at(-1)) break;
    }
    expect(login.openai.asked).toEqual([]);
  });
});

describe('what is read from the account', () => {
  test('models, hidden ones left out, with the efforts they take', async () => {
    const { access_token } = login.signedIn();
    login.openai.models = [{ slug: 'gpt-a', visibility: 'list', supported_reasoning_levels: [{ effort: 'low', description: '' }, { effort: 'high', description: '' }] }, { slug: 'gpt-b', visibility: 'hide' }, { slug: 'gpt-c' }];
    expect(modelRows(await make().readModels())).toEqual(['gpt-a  (low, high)', 'gpt-c']);
    expect(login.openai.bearer).toBe('Bearer ' + access_token);
  });

  test('an idle agent goes on reading its limits when the token that a read has renewed ends too', async () => {
    login.signedIn();
    const auth = make(), ended = new Set<string>();
    login.openai.answer = (path, _body, headers) => path.endsWith('/usage') && ended.has(headers.get('authorization')!) ? new Response('', { status: 401 }) : undefined;
    const token = () => login.read()!.tokens.access_token as string;
    await auth.readRateLimits(); ended.add('Bearer ' + token());
    await auth.readRateLimits();
    ended.add('Bearer ' + token());
    const now = spyOn(Date, 'now').mockReturnValue(Date.now() + 400 * 24 * 3600_000);
    try { await auth.readRateLimits(); } finally { now.mockRestore(); }
  });

  test('limits, as the quota meter takes them, after one renewal when the token is refused', async () => {
    login.signedIn();
    login.openai.usage = { plan_type: 'plus', rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18_000, reset_at: 10 }, secondary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_at: 20 } } };
    let refused = false;
    login.openai.answer = path => { if (path.endsWith('/usage') && !refused) { refused = true; return new Response('', { status: 401 }); } return undefined; };
    expect(parseCodexRateLimits(await make().readRateLimits())).toEqual([
      { key: '10080m', label: 'weekly', utilization: 40, resetsAt: 20_000 }, { key: '300m', label: '5h', utilization: 5, resetsAt: 10_000 }]);
    expect(login.openai.asked).toEqual(['usage', 'token/refresh', 'usage']);
    login.openai.answer = path => path.endsWith('/usage') ? new Response('', { status: 401 }) : undefined;
    const auth = make();
    for (let i = 0; i < 3; i++) await expect(auth.readRateLimits()).rejects.toThrow('ChatGPT answered HTTP 401');
    expect(login.openai.asked.slice(3).filter(path => path === 'token/refresh')).toHaveLength(1);
    login.openai.answer = path => path.endsWith('/usage') ? new Response('private', { status: 429 }) : undefined;
    await expect(make().readRateLimits()).rejects.toThrow('ChatGPT answered HTTP 429');
  });
});

describe('through the adapter', () => {
  const models = (answers: Response[]) => {
    const stub = globalThis.fetch, seen: Headers[] = [];
    globalThis.fetch = Object.assign(async (url: URL | RequestInfo, init?: RequestInit) => {
      if (!String(url).endsWith('/responses')) return stub(url, init);
      seen.push(new Headers(init?.headers));
      return answers.shift() ?? completed();
    }, { preconnect: stub.preconnect }) as typeof fetch;
    return seen;
  };

  test('a 401 renews the token once and the request goes again', async () => {
    login.signedIn();
    const seen = models([new Response('expired', { status: 401 })]);
    const adapter = new CodexSubscriptionAdapter({ authProvider: make() });
    await adapter.complete(request);
    expect(seen.map(headers => headers.get('chatgpt-account-id'))).toEqual(['account-one', 'account-one']);
    expect(seen[1]!.get('authorization')).toBe('Bearer ' + login.read()!.tokens.access_token);
    expect(login.openai.asked).toEqual(['token/refresh']);
  });

  for (const phase of ['acquisition', '401 refresh'] as const) for (const lane of ['complete', 'stream'] as const) {
    test(`without a sign-in the refusal is local, not retried, and one alert says where to sign in (${phase}/${lane})`, async () => {
      const { Membrane, OpenAIResponsesFormatter } = await import('@animalabs/membrane');
      if (phase === '401 refresh') login.signedIn();
      const seen = models([new Response('expired', { status: 401 })]);
      login.openai.answer = path => path === '/oauth/token' ? Response.json({ error: 'invalid_grant' }, { status: 400 }) : undefined;
      const adapter = new CodexSubscriptionAdapter({ ...login.config, requireExistingLogin: true }), alerts: string[] = [];
      const monitor = new CredentialMonitor({ source: adapter.credentialSource(), alert: kind => alerts.push(kind) });
      const wrapped = new LoggingProviderAdapter(adapter, '/dev/null');
      wrapped.onProviderError = error => monitor.observeError(error);
      const membrane = new Membrane(wrapped, { formatter: new OpenAIResponsesFormatter(), retry: hostMembraneRetry({ maxRetries: 3, retryDelayMs: 0 }) });
      const turn = { messages: [{ participant: 'user', content: [{ type: 'text' as const, text: 'hello' }] }], config: { model: 'gpt-5.4', maxTokens: 100 } };
      try {
        await expect(lane === 'complete' ? membrane.complete(turn) : membrane.stream(turn, { onChunk() {} })).rejects.toMatchObject({ type: 'auth', retryable: false });
        expect(seen).toHaveLength(phase === 'acquisition' ? 0 : 1);
        expect(alerts).toEqual(['auth-rejected']);
        const state = monitor.snapshot();
        expect(state.message).toContain('authentication unavailable');
        expect(state.message).toContain(login.file);
        expect(state.actions.map(action => action.id)).toEqual(['recheck']);
        await expect(adapter.login()).rejects.toThrow('Host login actions are disabled');
        expect(login.openai.asked).not.toContain('usercode');
      } finally { monitor.dispose(); adapter.dispose(); }
    });
  }

  test('a write that fails is an alert, and Re-check writes it', async () => {
    login.signedIn('account-one', EXPIRED);
    let monitor!: CredentialMonitor;
    const adapter = new CodexSubscriptionAdapter({ ...login.config, onWriteBack: (file, error) => monitor.observeWriteBack(file, error) }), alerts: string[] = [];
    monitor = new CredentialMonitor({ source: adapter.credentialSource(), alert: kind => alerts.push(kind) });
    models([]);
    const rename = spyOn(await import('node:fs'), 'renameSync').mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    try {
      await adapter.complete(request);
      rename.mockRestore();
      await monitor.runAction('recheck');
      expect(alerts).toEqual(['credential-unsaved', 'credential-unsaved-clear']);
      expect(login.read()!.tokens.refresh_token).toBe('refresh-2');
    } finally { rename.mockRestore(); monitor.dispose(); adapter.dispose(); }
  });

  test('signing in again keeps the code in view while calls succeed', async () => {
    login.signedIn();
    models([]);
    let monitor!: CredentialMonitor;
    const adapter = new CodexSubscriptionAdapter({ ...login.config, onLoginRequired: details => monitor.loginRequired(details) }), wrapped = new LoggingProviderAdapter(adapter, '/dev/null');
    monitor = new CredentialMonitor({ source: adapter.credentialSource(), alert() {} });
    wrapped.onProviderSuccess = () => monitor.observeSuccess();
    try {
      const again = monitor.runAction('login');
      while (monitor.snapshot().kind !== 'auth-login-required') await Bun.sleep(5);
      await adapter.complete(request);
      expect(monitor.snapshot().message).toContain('TEST-CODE1');
      login.openai.approve();
      expect(await again).toMatchObject({ kind: 'ok', lastAction: { ok: true } });
    } finally { monitor.dispose(); await adapter.close(); }
  });

  test('a new sign-in that nobody finishes is no alarm while the old one is good', async () => {
    login.signedIn();
    let monitor!: CredentialMonitor;
    const adapter = new CodexSubscriptionAdapter({ ...login.config, loginTimeoutMs: 1100, onLoginRequired: details => monitor.loginRequired(details) });
    monitor = new CredentialMonitor({ source: adapter.credentialSource(), alert() {} });
    const state = await monitor.runAction('login');
    expect([state.kind, state.lastAction?.ok]).toEqual(['ok', false]);
    monitor.dispose(); await adapter.close();
  });

  test('the existing-login policy can be tightened, not loosened, and not while something is under way', async () => {
    login.signedIn();
    const auth = make(), open = new CodexSubscriptionAdapter({ authProvider: auth }), saved = open.credentialSource().login!;
    let started!: () => void;
    const prompt = new Promise<void>(resolve => { started = resolve; });
    const busy = make({ onLoginRequired: () => started() }), pending = busy.login().catch(() => {});
    await prompt;
    expect(() => new CodexSubscriptionAdapter({ authProvider: busy, requireExistingLogin: true })).toThrow(/in progress/);
    expect(busy.existingLoginRequired).toBe(false);
    await busy.cancelLogin(); await pending;
    const strict = new CodexSubscriptionAdapter({ authProvider: auth, requireExistingLogin: true });
    expect([strict.credentialSource().login, open.credentialSource().login]).toEqual([undefined, undefined]);
    await expect(saved()).rejects.toThrow('Host login actions are disabled');
    expect(new CodexSubscriptionAdapter({ authProvider: auth }).credentialSource().login).toBeUndefined();
  });
});

test('no token, code or answer of OpenAI reaches an error or the log', async () => {
  const secrets = new Set<string>();
  const run = async (answer: NonNullable<typeof login.openai.answer>) => {
    const { access_token, refresh_token } = login.signedIn('account-one', EXPIRED);
    secrets.add(access_token); secrets.add(refresh_token); secrets.add('PRIVATE');
    login.openai.answer = answer;
    const auth = make({ loginTimeoutMs: 1100 });
    const errors = [await auth.getAccessToken(true).catch(error => error), await auth.login().catch(error => error), await auth.readModels().catch(error => error)];
    const all = inspect(errors, { depth: 9, showHidden: true }) + inspect(printed.mock.calls, { depth: 9 });
    for (const secret of secrets) expect(all).not.toContain(secret);
  };
  await run((_path, body) => Response.json({ error: { code: 'invalid_grant', message: 'PRIVATE ' + body } }, { status: 400 }));
  await run((_path, body) => Promise.reject(new Error('PRIVATE ' + body)));
  await run((path, body) => path.endsWith('usercode') ? undefined : new Response('PRIVATE ' + body, { status: 500 }));
}, 20_000);
