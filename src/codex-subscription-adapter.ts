/**
 * The ChatGPT subscription route. The Host signs in, renews the token and
 * reads the account's models and limits itself; it runs no Codex CLI. The
 * sign-in lives in CODEX_HOME/auth.json, in the Codex CLI's own format.
 */

import { isMakersOwn } from './claude-gate.js';
import { MembraneError, OpenAIResponsesAPIAdapter, type CredentialResolver } from '@animalabs/membrane';
import { ChatGptAuth, type ChatGptAuthConfig } from './chatgpt-auth.js';
export { ChatGptAuth, resolveCodexHome, type ChatGptAuthConfig } from './chatgpt-auth.js';
import type { CredentialSource } from './credential-state.js';
import { currentPrivateProviderAttempt, declinePrivateRefresh } from './private-provider-attempt.js';
import { fetchModels } from './provider-models.js';

export interface CodexAuthProvider {
  /** Custom providers own login policy inside this callback. */
  getAccessToken(forceRefresh?: boolean): Promise<string>;
  getAccountId?(): string | undefined;
  /** The provider's model catalog (the shape /models reads: provider-models.ts). */
  readModels?(): Promise<unknown>;
  readRateLimits?(): Promise<unknown>;
  logout?(): Promise<void>;
  cancelLogin?(): Promise<boolean>;
  gateway?: { baseURL: string };
  dispose?(): void;
  /**
   * True when the token is fixed: `getAccessToken` returns it without
   * starting any work (no login or refresh), whatever `forceRefresh` says.
   * Other injected providers cannot be called from private attempts. The
   * Host's own sign-in has a separate read-only path.
   */
  readonly staticToken?: boolean;
}

/**
 * `CODEX_GATE_TOKEN`: the ChatGPT logins live in an inference gate (the
 * gate's `/codex` leg holds, refreshes and picks them), so this host has
 * no sign-in of its own — it authenticates to the gate with a
 * static gate token. `CODEX_BASE_URL` must name that gate: a gate token
 * must never travel to the ChatGPT backend.
 */
export function codexGateAuth(env: NodeJS.ProcessEnv = process.env): CodexAuthProvider | undefined {
  const token = env.CODEX_GATE_TOKEN?.trim();
  if (!token) return undefined;
  if (!env.CODEX_BASE_URL?.trim()) {
    throw new Error(
      'CODEX_GATE_TOKEN is set but CODEX_BASE_URL is not: refusing to send a gate token to the ChatGPT backend. ' +
      'Point CODEX_BASE_URL at the gate\'s codex leg (e.g. https://gate.animalabs.ai/codex).',
    );
  }
  const baseURL = env.CODEX_BASE_URL.trim();
  if (isMakersOwn(baseURL)) throw new Error(`CODEX_GATE_TOKEN is set, but CODEX_BASE_URL names ${new URL(baseURL).hostname}, which is no gate: refusing to send a gate token there.`);
  return { getAccessToken: async () => token, gateway: { baseURL }, staticToken: true,
    readModels: () => fetchModels(baseURL, token, false) };
}

export interface CodexSubscriptionAdapterConfig extends ChatGptAuthConfig {
  /** Supplied ChatGptAuth inherits the restriction. Other providers own
   *  their getAccessToken policy; the adapter only disables host login actions. */
  authProvider?: CodexAuthProvider;
  baseURL?: string;
  fastMode?: boolean;
}

export class CodexSubscriptionAdapter extends OpenAIResponsesAPIAdapter {
  override readonly name = 'openai-codex';
  private readonly auth: CodexAuthProvider;
  private readonly requestedExistingLogin: boolean;

  constructor(config: CodexSubscriptionAdapterConfig = {}) {
    const auth = config.authProvider ?? new ChatGptAuth(config);
    if (config.requireExistingLogin && auth instanceof ChatGptAuth) auth.enforceExistingLogin();
    const credentials: CredentialResolver = async ({ forceRefresh }) => {
      // A private attempt never asks for a refresh (declinePrivateRefresh).
      declinePrivateRefresh({ forceRefresh });
      const { token, accountId } = auth instanceof ChatGptAuth
        ? currentPrivateProviderAttempt() ? auth.credentialForReview() : await auth.getCredential(forceRefresh)
        : { token: await auth.getAccessToken(forceRefresh), accountId: auth.getAccountId?.() };
      return { token, headers: accountId ? { 'ChatGPT-Account-Id': accountId } : undefined };
    };
    super({
      mode: 'subscription',
      credentials,
      baseURL: config.baseURL ?? process.env.CODEX_BASE_URL,
      fastMode: config.fastMode,
      onFastModeFallback: (tier) => console.warn(
        `[openai-codex] Fast mode requested, but the service returned tier "${tier}". ` +
        'The current account or backend did not apply Fast mode.',
      ),
    });
    this.auth = auth;
    this.requestedExistingLogin = config.requireExistingLogin ?? false;
  }

  /** Startup owns the non-interactive check for already authenticated users. */
  async prepareForReview(): Promise<void> {
    if (this.auth instanceof ChatGptAuth) await this.auth.prepareForReview();
  }

  /** Neither route enters a shared login or refresh from a private call. */
  get privateCredentialsBounded(): boolean {
    return this.auth instanceof ChatGptAuth || this.auth.staticToken === true;
  }

  /** The model catalog of the account's route, or undefined where the auth provider has none. */
  async readModels(): Promise<unknown> {
    return this.auth.readModels?.();
  }

  async readRateLimits(): Promise<unknown> {
    return this.auth.readRateLimits ? this.auth.readRateLimits() : null;
  }

  async refreshCredentials(): Promise<void> {
    await this.auth.getAccessToken(true);
  }

  async login(): Promise<void> {
    if (this.requireExistingLogin) {
      throw new Error(this.loginDisabledReason());
    }
    if (this.auth instanceof ChatGptAuth) return this.auth.login();
    if (this.auth.logout) {
      try {
        await this.auth.logout();
      } catch (err) {
        console.error('[openai-codex] logout before re-login failed; continuing:', err instanceof Error ? err.message : err);
      }
    }
    await this.auth.getAccessToken(true);
  }

  credentialSource(): CredentialSource {
    if (this.auth.gateway) {
      return {
        provider: `${this.name} via ${this.auth.gateway.baseURL}`,
        canRefresh: () => false,
      };
    }
    const adapter = this;
    return {
      provider: this.name,
      canRefresh: () => this.auth instanceof ChatGptAuth ? this.auth.canRefresh() : true,
      refresh: () => this.refreshCredentials(),
      get refreshDisabledReason() {
        return adapter.auth instanceof ChatGptAuth ? adapter.auth.refreshDisabledReason() : undefined;
      },
      get login() { return adapter.requireExistingLogin ? undefined : () => adapter.login(); },
      get loginDisabledReason() { return adapter.requireExistingLogin ? adapter.loginDisabledReason() : undefined; },
      ...(this.auth.cancelLogin ? { cancelLogin: () => this.auth.cancelLogin!() } : {}),
      ...(this.auth instanceof ChatGptAuth ? { writeBack: () => (this.auth as ChatGptAuth).writeBack() } : {}),
    };
  }

  dispose(): void {
    this.auth.dispose?.();
  }

  /** For the end of the process: a renewed token that OpenAI has already given out is written first. A request to OpenAI ends within 30 s. */
  async close(limitMs = 35_000): Promise<void> {
    this.dispose();
    if (!(this.auth instanceof ChatGptAuth)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.auth.settled(), new Promise<void>(resolve => { timer = setTimeout(resolve, limitMs); })]);
    clearTimeout(timer);
  }

  private get requireExistingLogin(): boolean {
    return this.requestedExistingLogin || (this.auth instanceof ChatGptAuth && this.auth.existingLoginRequired);
  }

  private loginDisabledReason(): string {
    return this.auth instanceof ChatGptAuth
      ? this.auth.existingLoginMessage()
      : 'OpenAI Codex requires an existing ChatGPT login; host login actions are disabled. ' +
        'Provision an existing credential through the configured auth provider, then retry.';
  }
}

/** Preserve the opt-in values; warn about other non-empty values without echoing them. */
export function parseCodexRequireExistingLogin(
  value: string | undefined,
  warn: (message: string) => void = message => console.warn(message),
): boolean {
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (normalized !== '' && normalized !== '0' && normalized !== 'false') {
    warn('CODEX_REQUIRE_EXISTING_LOGIN is unrecognized; restriction is off. Use 1/true to enable or 0/false to disable.');
  }
  return false;
}
