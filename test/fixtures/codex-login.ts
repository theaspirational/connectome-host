import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** A token of the shape OpenAI gives, for an invented account. */
export const jwt = (name: string, account = 'account-one', endsInMs = 60 * 60_000) => [part({ alg: 'none' }),
  part({ name, exp: Math.floor((Date.now() + endsInMs) / 1000), 'https://api.openai.com/auth': { chatgpt_account_id: account } }), part('signature')].join('.');

type Answer = Response | Promise<Response>;

/**
 * A stand-in for auth.openai.com and chatgpt.com behind `fetch`, and a private CODEX_HOME. Every other address goes to the
 * fetch that was there. It keeps the one rule that matters: a refresh token is good once.
 */
export function codexLoginFixture() {
  const codexHome = mkdtempSync(join(tmpdir(), 'codex-login-')), file = join(codexHome, 'auth.json');
  const asked: string[] = [], through = globalThis.fetch;
  let approved = false, made = 0, valid = new Set<string>();
  const pair = (account = 'account-one', endsInMs?: number) => {
    const refresh_token = 'refresh-' + ++made;
    valid.add(refresh_token);
    return { access_token: jwt('access-' + made, account, endsInMs), refresh_token, id_token: jwt('id-' + made, account) };
  };
  const openai = {
    asked,
    /** Replaces the answer to one address, by the end of its path, until it returns undefined. */
    answer: undefined as ((path: string, body: string, request: Headers) => Answer | undefined) | undefined,
    approve() { approved = true; },
    models: [] as unknown[],
    usage: {} as unknown,
    bearer: undefined as string | undefined,
  };
  const serve = (path: string, body: string, headers: Headers): Answer => {
    const given = openai.answer?.(path, body, headers);
    if (given) return given;
    if (path.endsWith('/deviceauth/usercode')) return Response.json({ device_auth_id: 'device', user_code: 'TEST-CODE1', interval: '1' });
    if (path.endsWith('/deviceauth/token')) return approved ? Response.json({ authorization_code: 'grant', code_verifier: 'verifier' }) : Response.json({}, { status: 403 });
    if (path === '/oauth/token') {
      const form = new URLSearchParams(body);
      if (form.get('grant_type') === 'authorization_code') return Response.json(pair());
      const token = form.get('refresh_token')!;
      if (!valid.delete(token)) return Response.json({ error: { code: 'refresh_token_reused', message: 'private ' + token } }, { status: 401 });
      return Response.json(pair());
    }
    if (path === '/oauth/revoke') { valid.delete((JSON.parse(body) as { token: string }).token); return Response.json({}); }
    openai.bearer = headers.get('authorization') ?? undefined;
    if (path.endsWith('/models')) return Response.json({ models: openai.models });
    if (path.endsWith('/wham/usage')) return Response.json(openai.usage);
    return new Response('', { status: 404 });
  };
  globalThis.fetch = Object.assign(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== 'auth.openai.com' && url.host !== 'chatgpt.com') return through(input, init);
    const body = String(init?.body ?? '');
    asked.push(url.pathname.split('/').at(-1)! + (/grant_type=refresh/u.test(body) ? '/refresh' : ''));
    const signal = init?.signal;
    return await Promise.race([Promise.resolve(serve(url.pathname, body, new Headers(init?.headers))),
      new Promise<never>((_, reject) => {
        if (signal?.aborted) reject(signal.reason); else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      })]);
  }, { preconnect: through.preconnect }) as typeof fetch;
  return {
    config: { codexHome },
    file,
    openai,
    read: () => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as { auth_mode?: string; tokens: Record<string, string>; last_refresh?: string } & Record<string, unknown> : undefined,
    /** Writes a sign-in as the Codex CLI would and returns its tokens. */
    signedIn(account = 'account-one', endsInMs?: number, change: (document: Record<string, unknown>) => void = () => {}) {
      const tokens = { ...pair(account, endsInMs), account_id: account };
      const document: Record<string, unknown> = { auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens, last_refresh: new Date().toISOString() };
      change(document);
      writeFileSync(file, JSON.stringify(document), { mode: 0o600 });
      return tokens;
    },
    remove: () => { globalThis.fetch = through; rmSync(codexHome, { recursive: true, force: true }); },
  };
}
