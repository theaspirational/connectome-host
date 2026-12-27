/**
 * The Host's own ChatGPT sign-in: reads CODEX_HOME/auth.json, renews the token, signs in with a device code and keeps
 * what OpenAI gives back.
 *
 * A refresh token is good for one renewal, so three things must hold. Two renewals never run at once: one here
 * (`authPromise`), one across processes (a lock on the directory, and the file is read again under it). A new pair is
 * written before it is used, to a file beside that takes the old one's place whole. And when the write fails, the pair
 * stays in memory, serves on and is written at the next chance.
 */

import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { MembraneError } from '@animalabs/membrane';
import { ChatGptLoginError, expiryOf, finishDeviceLogin, renewTokens, requestDeviceCode, revokeSignIn, signInDocument, type ChatGptTokens } from './chatgpt-login.js';
import type { CodexAuthProvider } from './codex-subscription-adapter.js';
import { currentPrivateProviderAttempt, markPrivateSafe } from './private-provider-attempt.js';

type Json = Record<string, unknown>;
const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined;

/** Renewed this long before it ends, so that a request under way doesn't meet the end. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** For a token that doesn't say when it ends: the age at which the Codex CLI renews one. */
const RENEW_AFTER_MS = 8 * 24 * 60 * 60_000;
const LOCK_WAIT_MS = 60_000;
const DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api/codex';

interface SignIn { document: Json; token: string; refresh?: string; accountId?: string }

export interface ChatGptAuthConfig {
  codexHome?: string;
  /** Where the subscription's requests go; its models and limits are read beside it. */
  baseURL?: string;
  loginTimeoutMs?: number;
  /** Require an existing ChatGPT sign-in; never start a device-code login (default: false). */
  requireExistingLogin?: boolean;
  onLoginRequired?: (details: { verificationUrl: string; userCode: string }) => void;
  /** After each write of a new pair: the file, and why it failed if it did. */
  onWriteBack?: (file: string, error?: string) => void;
}

export function resolveCodexHome(configured?: string): string {
  const path = configured ?? process.env.CODEX_HOME ?? join(homedir(), '.codex');
  if (path === '~') return homedir();
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

export class ChatGptAuth implements CodexAuthProvider {
  private readonly codexHome: string;
  private readonly file: string;
  private readonly baseURL: string;
  private readonly loginTimeoutMs: number | undefined;
  private requireExistingLogin: boolean;
  private refreshAvailable: boolean | undefined;
  private activeAuthChanges = 0;
  private readonly onLoginRequired: (details: { verificationUrl: string; userCode: string }) => void;
  private readonly onWriteBack?: (file: string, error?: string) => void;
  private authPromise: Promise<string> | null = null;
  private authIsRefresh = false;
  private authMayLogin = false;
  private pendingLogin: AbortController | null = null;
  // The pair that ordinary calls use now. Kept out of object dumps.
  #current?: Readonly<{ token: string; accountId?: string }>;
  /** The token handed out last: after a 401, another one in the file means that somebody has renewed it. */
  #used?: string;
  /** A refresh token that OpenAI refused: asking again with it changes nothing. */
  #refused?: string;
  /** A new pair that could not be written, and the refresh token in the file that it takes the place of. */
  #unsaved?: { document: Json; replaces?: string };

  constructor(config: ChatGptAuthConfig = {}) {
    this.codexHome = resolveCodexHome(config.codexHome);
    this.file = join(this.codexHome, 'auth.json');
    this.baseURL = (config.baseURL?.trim() || process.env.CODEX_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.loginTimeoutMs = config.loginTimeoutMs;
    this.requireExistingLogin = config.requireExistingLogin ?? false;
    this.onWriteBack = config.onWriteBack;
    this.onLoginRequired = config.onLoginRequired ?? (({ verificationUrl, userCode }) => {
      console.error('\nChatGPT sign-in required.');
      console.error(`Open ${verificationUrl} and enter code: ${userCode}\n`);
    });
  }

  getAccessToken(forceRefresh = false): Promise<string> {
    if (this.authPromise) {
      const again = () => this.getAccessToken(forceRefresh), enough = !forceRefresh || this.authIsRefresh;
      // One that may not sign in (a read of the models, say) can fail where this one goes on to do it.
      if (enough) return this.authMayLogin ? this.authPromise : this.authPromise.catch(again);
      return this.authPromise.then(again, again);
    }
    return this.run(forceRefresh, true);
  }

  getAccountId(): string | undefined {
    return this.#current?.accountId;
  }

  /** One acquisition at a time; whoever asks meanwhile gets its outcome. */
  private run(refresh: boolean, mayLogin: boolean, work = () => this.acquire(refresh, mayLogin)): Promise<string> {
    this.#current = undefined;
    this.authIsRefresh = refresh;
    this.authMayLogin = mayLogin;
    const promise: Promise<string> = work().finally(() => { if (this.authPromise === promise) this.authPromise = null; });
    this.authPromise = promise;
    return promise;
  }

  /** A resumed agent may owe Review before its first ordinary turn. Called
   * once during startup, before the framework starts. Never begins a login. */
  async prepareForReview(): Promise<void> {
    if (this.#current || this.authPromise || currentPrivateProviderAttempt()) return;
    // The first ordinary call owns the device login and reports any auth error.
    await this.run(false, false).catch(() => {});
  }

  /** Synchronous, without file access, requests, or joining another caller's login. */
  credentialForReview() {
    if (!this.#current || this.authPromise) {
      throw markPrivateSafe(new MembraneError({
        type: 'auth', retryable: false, rawError: undefined,
        message: 'ChatGPT sign-in unavailable for private review; complete an ordinary login or refresh first',
      }));
    }
    return this.#current;
  }

  /** Tighten the policy of a shared provider before the adapter acquires tokens. */
  enforceExistingLogin(): void {
    if (!this.requireExistingLogin && (this.authPromise || this.activeAuthChanges > 0)) {
      throw new Error('ChatGPT authentication is in progress. Wait for the existing operation to finish, then retry configuring existing-login-only auth.');
    }
    this.requireExistingLogin = true;
  }

  get existingLoginRequired(): boolean {
    return this.requireExistingLogin;
  }

  canRefresh(): boolean {
    return this.refreshAvailable !== false;
  }

  existingLoginMessage(): string {
    return 'This Host needs an existing ChatGPT sign-in. Host login actions are disabled. ' + this.externalLoginMessage();
  }

  refreshDisabledReason(): string {
    return 'The ChatGPT sign-in has no usable refresh token. ' + this.externalLoginMessage();
  }

  private externalLoginMessage(): string {
    return `The Host reads ${this.file}, in the Codex CLI's format. Sign in there (kitchen login for an agent of connectome-kitchen, or ` +
      `CODEX_HOME=${shellQuote(this.codexHome)} codex -c 'cli_auth_credentials_store="file"' login), then retry; no restart is needed.`;
  }

  /** The account's models, in the shape /models reads (provider-models.ts). */
  async readModels(): Promise<Json> {
    // The catalog names the lowest Codex version that can run a model; the Host runs what the account has.
    const answer = await this.read(this.baseURL + '/models?client_version=1.0.0');
    const models = isJson(answer) && Array.isArray(answer.models) ? answer.models : [];
    return { data: models.filter(isJson).map(model => ({
      model: model.slug, hidden: model.visibility !== undefined && model.visibility !== 'list',
      supportedReasoningEfforts: Array.isArray(model.supported_reasoning_levels)
        ? model.supported_reasoning_levels.map(level => ({ reasoningEffort: isJson(level) ? level.effort : undefined })) : [],
    })) };
  }

  /** The account's limits, in the shape the quota meter reads (quota-meter.ts). No inference is spent. */
  async readRateLimits(): Promise<Json> {
    const answer = await this.read(this.baseURL.replace(/\/codex$/, '') + '/wham/usage');
    const limits = isJson(answer) && isJson(answer.rate_limit) ? answer.rate_limit : {};
    const window = (value: unknown) => isJson(value) && typeof value.used_percent === 'number' ? {
      usedPercent: value.used_percent,
      ...(typeof value.limit_window_seconds === 'number' && value.limit_window_seconds > 0 ? { windowDurationMins: Math.ceil(value.limit_window_seconds / 60) } : {}),
      ...(typeof value.reset_at === 'number' ? { resetsAt: value.reset_at } : {}),
    } : null;
    return { rateLimits: { limitId: 'codex', primary: window(limits.primary_window), secondary: window(limits.secondary_window) } };
  }

  private async read(url: string): Promise<unknown> {
    for (let renewed = false; ; renewed = true) {
      if (!this.#current || renewed) await (this.authPromise ?? this.run(renewed, false));
      const { token, accountId } = this.#current ?? {};
      if (!token) throw new Error('The ChatGPT account changed during the request');
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}) } });
      if (response.ok) return response.json();
      void response.body?.cancel().catch(() => {});
      if (response.status !== 401 || renewed) throw new Error(`ChatGPT answered HTTP ${response.status}`);
    }
  }

  async logout(): Promise<void> {
    this.activeAuthChanges++;
    try {
      this.pendingLogin?.abort();
      await this.settled();
      const release = await this.lock();
      try {
        const before = this.load();
        this.#current = this.#unsaved = undefined;
        this.refreshAvailable = false;
        try { unlinkSync(this.file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        await this.revoke(before);
      } finally { release(); }
    } finally {
      this.activeAuthChanges--;
    }
  }

  /** Signs in again. The sign-in that is there serves until the person has typed the new code. */
  async login(): Promise<void> {
    if (this.requireExistingLogin) throw new Error(this.existingLoginMessage());
    this.activeAuthChanges++;
    try {
      while (this.authPromise) await this.settled();
      await this.run(true, true, () => this.signIn());
    } finally {
      this.activeAuthChanges--;
    }
  }

  async cancelLogin(): Promise<boolean> {
    if (!this.pendingLogin) return false;
    this.pendingLogin.abort();
    await this.settled();
    return true;
  }

  /** When nothing is under way any more: a renewal that OpenAI has answered is written by then. */
  async settled(): Promise<void> {
    await this.authPromise?.catch(() => {});
  }

  dispose(): void {
    this.#current = undefined;
    this.pendingLogin?.abort();
  }

  writeBack(): void {
    if (this.#unsaved) this.load();
  }

  private async acquire(force: boolean, mayLogin: boolean): Promise<string> {
    const stored = this.load();
    if (stored) {
      const renewedElsewhere = force && this.#used !== undefined && stored.token !== this.#used && !ending(stored);
      if (renewedElsewhere || (!force && !ending(stored))) return this.accept(stored);
      const now = expiryOf(stored.token), alive = !force && (now === undefined || now > Date.now());
      if (!stored.refresh || stored.refresh === this.#refused) {
        if (alive) return this.accept(stored);
      } else {
        try {
          return this.accept(await this.renew(stored));
        } catch (error) {
          if (!(error instanceof ChatGptLoginError)) throw error;
          if (alive) return this.accept(stored);
          if (error.problem !== 'refused') throw new MembraneError({ type: 'network', retryable: true, rawError: undefined,
            message: `The ChatGPT sign-in could not be renewed just now: ${error.message}` });
          console.error(`[openai-codex] OpenAI no longer takes this ChatGPT sign-in: ${error.message}`);
        }
      }
    }
    this.refreshAvailable = false;
    if (this.requireExistingLogin) throw new MembraneError({ type: 'auth', retryable: false, rawError: undefined, message: this.existingLoginMessage() });
    if (!mayLogin) throw new Error('not signed in to ChatGPT');
    return this.signIn();
  }

  private accept(stored: SignIn): string {
    this.#current = Object.freeze({ token: stored.token, ...(stored.accountId ? { accountId: stored.accountId } : {}) });
    this.#used = stored.token;
    this.refreshAvailable = stored.refresh !== undefined && stored.refresh !== this.#refused;
    return stored.token;
  }

  private async renew(stored: SignIn): Promise<SignIn> {
    const release = await this.lock();
    try {
      for (let again = false; ; again = true) {
        const now = this.load();
        if (!now?.refresh) throw new ChatGptLoginError('refused', 'the sign-in was removed');
        if (now.token !== stored.token && !ending(now)) return now;
        let tokens: ChatGptTokens;
        try { tokens = await renewTokens(now.refresh); }
        catch (error) {
          if (!(error instanceof ChatGptLoginError) || error.problem !== 'refused') throw error;
          // A Codex CLI that shares this file takes no lock: it may have renewed the pair in the meantime.
          if (!again && this.load()?.refresh !== now.refresh) continue;
          this.#refused = now.refresh;
          throw error;
        }
        return this.save(signInDocument(tokens, now.document), now.refresh);
      }
    } finally { release(); }
  }

  private async signIn(): Promise<string> {
    const attempt = this.pendingLogin = new AbortController();
    try {
      const device = await requestDeviceCode(attempt.signal);
      this.onLoginRequired({ verificationUrl: device.page, userCode: device.userCode });
      const tokens = await finishDeviceLogin(device, { signal: attempt.signal, ...(this.loginTimeoutMs === undefined ? {} : { timeoutMs: this.loginTimeoutMs }),
        approved: async () => {
          // From here on the new sign-in is made; a cancel would only lose it.
          this.pendingLogin = null;
          await this.revoke(this.load());
        } });
      const release = await this.lock().catch(() => () => {});
      try { return this.accept(this.save(signInDocument(tokens), this.load()?.refresh)); }
      finally { release(); }
    } catch (error) {
      if (!(error instanceof ChatGptLoginError)) throw error;
      throw new Error(error.problem === 'cancelled' ? 'ChatGPT login cancelled (restart requested)' : `ChatGPT login failed: ${error.message}`);
    } finally {
      if (this.pendingLogin === attempt) this.pendingLogin = null;
    }
  }

  private async revoke(before: SignIn | undefined): Promise<void> {
    if (!before?.refresh) return;
    try { await revokeSignIn(before.refresh); }
    catch (error) { console.error('[openai-codex] the earlier ChatGPT sign-in could not be ended at OpenAI; going on:', error instanceof Error ? error.message : 'unknown'); }
  }

  /** The sign-in as it stands: a pair that waits to be written, or the file. Undefined when nobody is signed in to ChatGPT. */
  private load(): SignIn | undefined {
    let onDisk: SignIn | undefined;
    try { onDisk = this.parse(readFileSync(this.file, 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !this.#unsaved) {
        this.refreshAvailable = false;
        if (this.requireExistingLogin) return undefined;
        throw new Error(`The ChatGPT sign-in in ${this.file} could not be read`, { cause: error });
      }
    }
    if (!this.#unsaved) return onDisk;
    // Whoever changed the file since has the last word.
    if (onDisk?.refresh !== this.#unsaved.replaces) { this.#unsaved = undefined; return onDisk; }
    return this.save(this.#unsaved.document, this.#unsaved.replaces);
  }

  private parse(content: string): SignIn | undefined {
    let document: unknown;
    try { document = JSON.parse(content); }
    // The parser's message can quote the file, so it isn't passed on.
    catch { console.error(`[openai-codex] ${this.file} isn't valid JSON, so it holds no sign-in`); return undefined; }
    if (!isJson(document) || !isJson(document.tokens) || (document.auth_mode ?? 'chatgpt') !== 'chatgpt') return undefined;
    const token = text(document.tokens.access_token), refresh = text(document.tokens.refresh_token), accountId = text(document.tokens.account_id);
    return token ? { document, token, ...(refresh ? { refresh } : {}), ...(accountId ? { accountId } : {}) } : undefined;
  }

  private save(document: Json, replaces: string | undefined): SignIn {
    this.#unsaved = { document, ...(replaces === undefined ? {} : { replaces }) };
    let problem: string | undefined;
    try { writeWhole(this.file, JSON.stringify(document, null, 2) + '\n'); this.#unsaved = undefined; }
    catch (error) { problem = (error as NodeJS.ErrnoException).code ?? 'write failed'; }
    this.onWriteBack?.(this.file, problem);
    return this.parse(JSON.stringify(document))!;
  }

  /** One renewal at a time over every process that reads this directory. The kernel lets go of it with the process. */
  private async lock(): Promise<() => void> {
    const fd = openDirectory(this.codexHome);
    if (fd === undefined) return () => {};
    const until = Date.now() + LOCK_WAIT_MS;
    try {
      for (;;) {
        // Where it can't be locked (a network disk, another runtime) the second read of the file has to do.
        if (flock(fd) !== 'busy') return () => closeSync(fd);
        if (Date.now() > until) throw new ChatGptLoginError('unavailable', 'another process holds the sign-in');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch (error) { closeSync(fd); throw error; }
  }
}

/** Whether a token has to be renewed before it is used. */
function ending(stored: SignIn): boolean {
  const end = expiryOf(stored.token);
  if (end !== undefined) return end - Date.now() < RENEW_BEFORE_MS;
  const last = Date.parse(text(stored.document.last_refresh) ?? '');
  return Number.isFinite(last) && Date.now() - last > RENEW_AFTER_MS;
}

function openDirectory(directory: string): number | undefined {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  } catch { return undefined; }
}

function flock(fd: number): 'held' | 'busy' | 'unsupported' {
  const library = process.platform === 'linux' ? 'libc.so.6' : process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : undefined;
  if (!library) return 'unsupported';
  try {
    const { dlopen, read } = require('bun:ffi') as typeof import('bun:ffi');
    const where = process.platform === 'linux' ? '__errno_location' : '__error';
    const libc = dlopen(library, { flock: { args: ['i32', 'i32'], returns: 'i32' }, [where]: { args: [], returns: 'ptr' } });
    try {
      const errno = libc.symbols[where]!() as never;
      if (libc.symbols.flock!(fd, 2 | 4) === 0) return 'held'; // LOCK_EX | LOCK_NB
      return read.i32(errno) === (process.platform === 'linux' ? 11 : 35) ? 'busy' : 'unsupported'; // EWOULDBLOCK
    } finally { libc.close(); }
  } catch { return 'unsupported'; }
}

/** The new content takes the old file's place whole, and is on the disk when this returns. */
function writeWhole(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  let target = file;
  try { target = realpathSync(file); } catch { /* the first sign-in here */ }
  const beside = `${target}.${process.pid}.${Date.now().toString(36)}`;
  const fd = openSync(beside, 'wx', 0o600);
  try {
    try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(beside, target);
  } catch (error) {
    try { unlinkSync(beside); } catch { /* it may be gone */ }
    throw error;
  }
  try { const directory = openSync(dirname(target), constants.O_RDONLY); try { fsyncSync(directory); } finally { closeSync(directory); } } catch { /* not every disk can */ }
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}
