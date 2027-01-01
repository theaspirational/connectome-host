/**
 * `CLAUDE_GATE_TOKEN` and `CLAUDE_GATE_URL`: the Claude accounts live in an
 * inference gate, and this host has only the gate's own token (the Claude side
 * of `CODEX_GATE_TOKEN`). A gate token must never travel to Anthropic, as an
 * `ANTHROPIC_API_KEY` without an `ANTHROPIC_BASE_URL` would. The address has a
 * name of its own, so that a host that doesn't know the pair, as an earlier
 * release that reads the same .env, doesn't send its own key to the gate.
 */

type Env = Record<string, string | undefined>;

/** The makers' own addresses: no gate is there. */
const MAKERS = /(?:^|\.)(?:anthropic\.com|claude\.com|claude\.ai|openai\.com|chatgpt\.com)\.?$/i;

export const isMakersOwn = (address: string): boolean => {
  try { return MAKERS.test(new URL(address).hostname); } catch { return false; }
};

/** Why a gate token can't be used with this address, or null. */
export function gateAddressFault(token: string, setting: string, address: string | undefined, example: string): string | null {
  const point = `Point ${setting} at the gate (e.g. ${example}).`;
  const named = address?.trim();
  if (!named) return `${token} is set but ${setting} is not: refusing to send a gate token past the gate. ${point}`;
  let url: URL;
  try { url = new URL(named); } catch { return `${token} is set, but ${setting} is not an absolute URL. ${point}`; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return `${token} is set, but ${setting} is not an http(s) URL. ${point}`;
  if (isMakersOwn(named)) return `${token} is set, but ${setting} names ${url.hostname}, which is no gate: refusing to send a gate token there. ${point}`;
  return null;
}

/** What `agent.credential` can name: an environment variable, or `login`, the host's own ChatGPT sign-in. */
export const CREDENTIALS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_CREDENTIALS_FILE', 'CLAUDE_GATE_TOKEN', 'CODEX_GATE_TOKEN', 'login'] as const;
export type Credential = (typeof CREDENTIALS)[number];

/**
 * Leaves this process the one credential that its recipe names. Several can be
 * set: two releases of an agent share its .env, and the one before may have
 * had another way to its model.
 */
export function onlyCredential(chosen: Credential | undefined, env: Env = process.env): void {
  if (chosen === undefined) return;
  if (chosen === 'login') {
    delete env.CODEX_GATE_TOKEN;
    delete env.CODEX_BASE_URL;
  } else if (chosen !== 'CODEX_GATE_TOKEN')
    for (const name of CREDENTIALS) if (name !== chosen && name !== 'login' && name !== 'CODEX_GATE_TOKEN') delete env[name];
}

/**
 * Makes the gate's token the key of this process, in place of every other
 * Anthropic credential. The whole host then reads one key and one address.
 * Returns whether there was one; throws where the token has no gate to go to.
 */
export function useClaudeGate(env: Env = process.env): boolean {
  const token = env.CLAUDE_GATE_TOKEN?.trim();
  if (!token) return false;
  const fault = gateAddressFault('CLAUDE_GATE_TOKEN', 'CLAUDE_GATE_URL', env.CLAUDE_GATE_URL, 'https://gate.example.com/anthropic');
  if (fault) throw new Error(fault);
  env.ANTHROPIC_BASE_URL = env.CLAUDE_GATE_URL!.trim();
  env.ANTHROPIC_API_KEY = token;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_OAUTH_CREDENTIALS_FILE;
  return true;
}

/**
 * A gate that answered with a redirect would have its token carried on to
 * wherever that leads: `x-api-key` goes along to another host too. So no
 * request to a gate follows one; it fails instead.
 */
export function keepTokensAtGate(env: Env = process.env, scope: { fetch: typeof fetch } = globalThis): void {
  const bases = [env.CLAUDE_GATE_TOKEN?.trim() && env.CLAUDE_GATE_URL, env.CODEX_GATE_TOKEN?.trim() && env.CODEX_BASE_URL]
    .flatMap((base) => base?.trim() ? [base.trim().replace(/\/+$/, '')] : []);
  if (!bases.length) return;
  const plain = scope.fetch;
  const kept = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    return plain(input, bases.some((base) => url === base || url.startsWith(base + '/')) ? { ...init, redirect: 'error' } : init);
  };
  scope.fetch = Object.assign(kept, plain) as typeof fetch;
}
