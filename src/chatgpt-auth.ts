/**
 * The Host's own ChatGPT sign-in: reads CODEX_HOME/auth.json, renews the token, signs in with a device code and keeps
 * what OpenAI gives back.
 *
 * A refresh token is good for one renewal, so four things must hold. Two renewals never run at once: one here
 * (`authPromise`), one across processes (the Codex CLI's own lock file, and auth.json is read again under it). A new pair
 * is written before it is used, to a file beside that takes the old one's place whole. It only ever takes the place of the
 * pair that it was made from: a sign-in made meanwhile, or its removal, has the last word. And when the write fails, the
 * pair stays in memory, serves on and is written at the next chance.
 *
 * A sign-in with a code waits for a person, so it is kept apart (`loginPromise`): what is stored serves on beside it.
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
/** How long a refused renewal looks whether somebody else has just made it. */
const SECOND_LOOK_MS = 2_000;
const DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api/codex';

interface SignIn { document: Json; token: string; refresh?: string; accountId?: string }
type Credential = Readonly<{ token: string; accountId?: string }>;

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
  private readonly onLoginRequired: (details: { verificationUrl: string; userCode: string }) => void;
  private readonly onWriteBack?: (file: string, error?: string) => void;
  /** What is stored, renewed if need be; undefined when that is no sign-in. Never waits for a person. */
  private authPromise: Promise<Credential | undefined> | null = null;
  private authIsRefresh = false;
  private loginPromise: Promise<Credential> | null = null;
  /** Aborts the login while it waits for the person. */
  private pendingLogin: AbortController | null = null;
  private disposed = false;
  // The pair that ordinary calls use now. Kept out of object dumps.
  #current?: Credential;
  /** The token handed out last: after a 401, another one in the file means that somebody has renewed it. */
  #used?: string;
  /** A refresh token that OpenAI refused: asking again with it changes nothing. */
  #refused?: string;
  /** A new pair that could not be written, and the refresh token in the file that it takes the place of. */
  #unsaved?: { document: Json; replaces?: string };
  /** The token that a refused read of models or limits has been renewed to: refused as well, it isn't the token's fault. */
  #renewedForRead?: string;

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

  async getAccessToken(forceRefresh = false): Promise<string> {
    return (await this.getCredential(forceRefresh)).token;
  }

  /** The token with the account that it belongs to: by the time a caller goes on, another renewal may be under way. */
  async getCredential(forceRefresh = false): Promise<Credential> {
    return await this.stored(forceRefresh) ?? await this.signedIn();
  }

  /** One look at the store at a time; whoever asks meanwhile gets its outcome. */
  private stored(refresh: boolean): Promise<Credential | undefined> {
    if (this.authPromise) {
      if (!refresh || this.authIsRefresh) return this.authPromise;
      const again = () => this.stored(true);
      return this.authPromise.then(again, again);
    }
    this.#current = undefined;
    this.authIsRefresh = refresh;
    const promise: Promise<Credential | undefined> = this.acquire(refresh).finally(() => { if (this.authPromise === promise) this.authPromise = null; });
    this.authPromise = promise;
    return promise;
  }

  /** Nobody is signed in: the login that is under way, or a new one, unless this Host may not ask for one. */
  private async signedIn(): Promise<Credential> {
    if (this.requireExistingLogin) throw new MembraneError({ type: 'auth', retryable: false, rawError: undefined, message: this.existingLoginMessage() });
    for (;;) {
      const login = this.loginPromise ?? this.startLogin();
      try { return await login; }
      // Restarted by the operator: the call that waits goes on with the new code.
      catch (error) { if (!this.loginPromise || this.loginPromise === login) throw error; }
    }
  }

  getAccountId(): string | undefined {
    return this.#current?.accountId;
  }

  /** A resumed agent may owe Review before its first ordinary turn. Called
   * once during startup, before the framework starts. Never begins a login. */
  async prepareForReview(): Promise<void> {
    if (this.#current || this.authPromise || currentPrivateProviderAttempt()) return;
    // The first ordinary call owns the device login and reports any auth error.
    await this.stored(false).catch(() => {});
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
    if (!this.requireExistingLogin && (this.authPromise || this.loginPromise)) {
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
    return `The Host reads ${this.file}, in the Codex CLI's format. Sign in there (connectome login for an agent of connectome-kitchen, or ` +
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
      // A look at the store would keep a private Review waiting, so what is in use serves while it is good.
      const current = !renewed && this.#current && (expiryOf(this.#current.token) ?? Infinity) > Date.now() ? this.#current : await this.stored(renewed);
      if (!current) throw new Error('not signed in to ChatGPT');
      const { token, accountId } = current;
      if (renewed) this.#renewedForRead = token;
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}) } });
      if (response.ok) return response.json();
      void response.body?.cancel().catch(() => {});
      if (response.status !== 401 || token === this.#renewedForRead) throw new Error(`ChatGPT answered HTTP ${response.status}`);
    }
  }

  async logout(): Promise<void> {
    this.pendingLogin?.abort();
    await this.idle();
    const release = await this.lock();
    let before: SignIn | undefined;
    try {
      try { before = this.load(); } catch { /* it goes all the same */ }
      this.#current = this.#unsaved = undefined;
      this.refreshAvailable = false;
      try { unlinkSync(this.file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    } finally { release(); }
    if (before?.refresh) await revokeSignIn(before.refresh).catch(error =>
      console.error('[openai-codex] the ChatGPT sign-in is gone here, but could not be ended at OpenAI:', error instanceof Error ? error.message : 'unknown'));
  }

  /** Signs in again, with a new code if one is waiting. The sign-in that is there serves until the person has typed it. */
  async login(): Promise<void> {
    if (this.requireExistingLogin) throw new Error(this.existingLoginMessage());
    this.pendingLogin?.abort();
    // One that the person has just approved is what was asked for.
    await (this.pendingLogin || !this.loginPromise ? this.startLogin() : this.loginPromise);
  }

  async cancelLogin(): Promise<boolean> {
    if (!this.pendingLogin) return false;
    const login = this.loginPromise;
    this.pendingLogin.abort();
    await login?.catch(() => {});
    return true;
  }

  private async idle(): Promise<void> {
    for (let work: Promise<unknown> | null; (work = this.authPromise ?? this.loginPromise);) await work.catch(() => {});
  }

  /** Ends what waits for a person and starts nothing more. A renewal or sign-in that OpenAI has answered is still written. */
  dispose(): void {
    this.disposed = true;
    this.#current = undefined;
    this.pendingLogin?.abort();
  }

  /** For the end of the process: when nothing is under way any more, and a pair that waits has had its last try. */
  async settled(): Promise<void> {
    await this.idle();
    this.writeBack();
  }

  writeBack(): void {
    try { if (this.#unsaved) this.load(); } catch { /* told through onWriteBack */ }
  }

  private async acquire(force: boolean): Promise<Credential | undefined> {
    if (this.disposed) throw new Error('The Host is stopping');
    const stored = this.load();
    if (stored) {
      const renewedElsewhere = force && this.#used !== undefined && stored.token !== this.#used && !ending(stored);
      if (renewedElsewhere || (!force && !ending(stored))) return this.accept(stored);
      const end = expiryOf(stored.token), alive = !force && (end === undefined || end > Date.now());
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
    return undefined;
  }

  private accept(stored: SignIn): Credential {
    const credential = this.#current = Object.freeze({ token: stored.token, ...(stored.accountId ? { accountId: stored.accountId } : {}) });
    this.#used = stored.token;
    this.refreshAvailable = stored.refresh !== undefined && stored.refresh !== this.#refused;
    return credential;
  }

  private async renew(stored: SignIn): Promise<SignIn> {
    const release = await this.lock();
    try {
      const now = this.load();
      if (!now?.refresh) throw new ChatGptLoginError('refused', 'the sign-in was removed');
      if (now.token !== stored.token && !ending(now)) return now;
      let tokens: ChatGptTokens;
      try { tokens = await renewTokens(now.refresh); }
      catch (error) {
        if (!(error instanceof ChatGptLoginError) || error.problem !== 'refused') throw error;
        // A Codex CLI that shares this file renews without the lock: it may have used the token up a moment ago.
        for (const until = Date.now() + SECOND_LOOK_MS; ; await new Promise(resolve => setTimeout(resolve, 200))) {
          const then = this.load();
          if (then && then.refresh !== now.refresh) return then;
          if (!then || Date.now() > until) break;
        }
        this.#refused = now.refresh;
        throw error;
      }
      const then = this.fromDisk(), replaces = this.#unsaved ? this.#unsaved.replaces : now.refresh;
      if (typeof then !== 'string' && then?.refresh !== replaces) {
        // Signed in again, or out, while OpenAI answered.
        this.#unsaved = undefined;
        if (!then) throw new ChatGptLoginError('refused', 'the sign-in was removed');
        return then;
      }
      return this.save(signInDocument(tokens, now.document), replaces);
    } finally { release(); }
  }

  private startLogin(): Promise<Credential> {
    const attempt = this.pendingLogin = new AbortController();
    const promise: Promise<Credential> = this.signIn(attempt).finally(() => {
      if (this.pendingLogin === attempt) this.pendingLogin = null;
      if (this.loginPromise === promise) this.loginPromise = null;
    });
    this.loginPromise = promise;
    return promise;
  }

  private async signIn(attempt: AbortController): Promise<Credential> {
    try {
      if (this.disposed) throw new Error('The Host is stopping');
      const device = await requestDeviceCode(attempt.signal);
      this.onLoginRequired({ verificationUrl: device.page, userCode: device.userCode });
      const tokens = await finishDeviceLogin(device, { signal: attempt.signal, ...(this.loginTimeoutMs === undefined ? {} : { timeoutMs: this.loginTimeoutMs }),
        // From here on the new sign-in is made; a cancel would only lose it.
        approved: () => { if (this.pendingLogin === attempt) this.pendingLogin = null; } });
      const release = await this.lock().catch(() => () => {});
      try {
        const before = this.fromDisk();
        this.#unsaved = undefined;
        return this.accept(this.save(signInDocument(tokens), typeof before === 'string' ? undefined : before?.refresh));
      } finally { release(); }
    } catch (error) {
      if (!(error instanceof ChatGptLoginError)) throw error;
      throw new Error(error.problem === 'cancelled' ? 'ChatGPT login cancelled (restart requested)' : `ChatGPT login failed: ${error.message}`);
    }
  }

  /** A file that is no JSON was cut off, or is being written by another program: that is no sign-in, but no logout either. */
  private fromDisk(): SignIn | undefined | 'unreadable' | 'broken' {
    let content: string;
    try { content = readFileSync(this.file, 'utf8'); }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'unreadable'; }
    // The parser's message can quote the file, so it isn't passed on.
    try { return signInOf(JSON.parse(content)); } catch { return 'broken'; }
  }

  /** The sign-in as it stands: a pair that waits to be written, or the file. Undefined when nobody is signed in to ChatGPT. */
  private load(): SignIn | undefined {
    const onDisk = this.fromDisk();
    if (this.#unsaved) {
      // Whoever changed the file since has the last word; a file that can't be read, or is broken, says nothing.
      if (typeof onDisk === 'string' || onDisk?.refresh === this.#unsaved.replaces) return this.save(this.#unsaved.document, this.#unsaved.replaces);
      this.#unsaved = undefined;
    }
    if (onDisk === 'broken') console.error(`[openai-codex] ${this.file} isn't valid JSON, so it holds no sign-in`);
    if (onDisk !== 'unreadable') return onDisk === 'broken' ? undefined : onDisk;
    if (this.requireExistingLogin) return undefined;
    throw new Error(`The ChatGPT sign-in in ${this.file} could not be read`);
  }

  private save(document: Json, replaces: string | undefined): SignIn {
    this.#unsaved = { document, ...(replaces === undefined ? {} : { replaces }) };
    let problem: string | undefined;
    try { writeWhole(this.file, JSON.stringify(document, null, 2) + '\n'); this.#unsaved = undefined; }
    catch (error) { problem = (error as NodeJS.ErrnoException).code ?? 'write failed'; }
    this.onWriteBack?.(this.file, problem);
    return signInOf(document)!;
  }

  /**
   * One renewal at a time over every process that uses this auth.json. The file is the one that the Codex CLI locks while it
   * writes; it lies beside the real auth.json, where that is a link. The kernel lets go of it with the process.
   */
  private async lock(): Promise<() => void> {
    const fd = openLock(this.file);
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

function signInOf(document: unknown): SignIn | undefined {
  if (!isJson(document) || !isJson(document.tokens) || (document.auth_mode ?? 'chatgpt') !== 'chatgpt') return undefined;
  const token = text(document.tokens.access_token), refresh = text(document.tokens.refresh_token), accountId = text(document.tokens.account_id);
  return token ? { document, token, ...(refresh ? { refresh } : {}), ...(accountId ? { accountId } : {}) } : undefined;
}

/** Whether a token has to be renewed before it is used. */
function ending(stored: SignIn): boolean {
  const end = expiryOf(stored.token);
  if (end !== undefined) return end - Date.now() < RENEW_BEFORE_MS;
  const last = Date.parse(text(stored.document.last_refresh) ?? '');
  return Number.isFinite(last) && Date.now() - last > RENEW_AFTER_MS;
}

/** auth.json itself, behind a link too. */
function real(file: string): string {
  try { return realpathSync(file); } catch { return file; }
}

function openLock(file: string): number | undefined {
  try {
    const directory = dirname(real(file));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return openSync(join(directory, 'auth.lock'), constants.O_RDWR | constants.O_CREAT, 0o600);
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
  const target = real(file);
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
