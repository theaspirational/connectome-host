/**
 * The registry the package manager takes the package from, the credentials
 * it sends there and the certificates it trusts, read as npm 10 reads them
 * (@npmcli/config, npm-registry-fetch). `npm config get` can't be asked
 * instead: it refuses to say a token.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PACKAGE } from './install.js';

/** npm's registry, when its configuration doesn't name another. */
export const DEFAULT_REGISTRY = 'https://registry.npmjs.org/';

type Env = Record<string, string | undefined>;
type Config = Record<string, string>;

export interface Registry {
  /** Ends in a slash. */
  url: string;
  /** The `authorization` header configured for this registry. Never shown. */
  authorization: string | null;
  /** What `cafile` and `strict-ssl=false` set for the connection. */
  tls: { ca?: string; rejectUnauthorized?: false };
}

export interface InstallPlace {
  /** The directory whose `.npmrc` an install by hand reads. Update installs
   *  in a new directory of its own, which has none, so it's null there. */
  project: string | null;
  manager: 'npm' | 'bun';
}

/** A key or a value of an `.npmrc`, as npm's `ini` reads one. */
function unquoted(raw: string): string {
  const text = raw.trim();
  const quote = text[0];
  if (text.length > 1 && (quote === '"' || quote === "'") && text.endsWith(quote)) {
    const inner = quote === "'" ? text.slice(1, -1) : text;
    try {
      return String(JSON.parse(inner));
    } catch {
      return inner;
    }
  }
  return text.replace(/\\([\\;#])|[;#].*/g, (_all, escaped?: string) => escaped ?? '').trim();
}

function expanded(text: string, env: Env): string {
  return text.replace(/(?<!\\)(\\*)\$\{([^${}]+)\}/g, (all, slashes: string, name: string) =>
    slashes.length % 2 === 1 ? all.slice((slashes.length + 1) / 2)
      : slashes.slice(slashes.length / 2) + (env[name] ?? `\${${name}}`));
}

const hasHost = (url: string): boolean => URL.canParse(url) && new URL(url).host !== '';

/** npm drops a `registry` that isn't a URL, so the next file's counts. */
function kept(config: Config): Config {
  if (config.registry !== undefined && !hasHost(config.registry)) delete config.registry;
  return config;
}

/** npm goes on without a file it can't read, and so does this. */
function readNpmrc(path: string, env: Env): Config {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return {};
  }
  const config: Config = {};
  for (const line of text.split(/[\r\n]+/)) {
    if (/^\s*([;#]|$)/.test(line)) continue;
    if (/^\[[^\]]*\]\s*$/.test(line)) break; // A section's keys aren't npm's settings.
    const at = line.indexOf('=');
    if (at > 0) config[expanded(unquoted(line.slice(0, at)), env)] = expanded(unquoted(line.slice(at + 1)), env).trim();
  }
  return kept(config);
}

function envConfig(env: Env): Config {
  const config: Config = {};
  for (const [name, value] of Object.entries(env)) {
    if (!/^npm_config_/i.test(name) || !value) continue;
    const key = name.slice('npm_config_'.length);
    config[key.startsWith('//') ? key : key.replace(/(?!^)_/g, '-').toLowerCase()] = expanded(value.trim(), env);
  }
  return kept(config);
}

function onPath(command: string, env: Env): string | null {
  const found = Bun.which(command, { PATH: env.PATH ?? '' });
  return found === null ? null : realpathSync(found);
}

function pathOf(text: string, env: Env): string {
  return text.startsWith('~/') ? join(env.HOME || homedir(), text.slice(2)) : resolve(text);
}

function npmConfig(env: Env, { project, manager }: InstallPlace): Config {
  const path = (text: string): string => pathOf(text, env);
  // bun reads the project's and the user's file, but neither of npm's own.
  const npm = manager === 'npm' ? onPath('npm', env) : null;
  let config: Config = npm === null ? {} : readNpmrc(join(dirname(dirname(npm)), 'npmrc'), env);
  const fromEnv = envConfig(env);
  const fromProject = project === null ? {} : readNpmrc(join(project, '.npmrc'), env);
  const userconfig = { ...config, ...fromProject, ...fromEnv }.userconfig;
  const above = { ...readNpmrc(userconfig ? path(userconfig) : path('~/.npmrc'), env), ...fromProject, ...fromEnv };
  config = { ...config, ...above };
  if (manager === 'npm') {
    const node = onPath('node', env);
    const prefix = config.prefix ? path(config.prefix) : env.PREFIX || (node === null ? null : dirname(dirname(node)));
    const globalconfig = config.globalconfig ? path(config.globalconfig) : prefix === null ? null : join(prefix, 'etc', 'npmrc');
    if (globalconfig !== null) config = { ...config, ...readNpmrc(globalconfig, env), ...above };
  }
  return config;
}

/** What `config` has for the registry at `url`: the longest path of it that
 *  has credentials, up to the host itself, as npm looks. */
function authorizationFor(url: string, config: Config): string | null {
  const { host, pathname } = new URL(url);
  for (let key = `//${host}${pathname}`; key.length > 2; key = key.replace(/([^/]+|\/)$/, '')) {
    const token = config[`${key}:_authToken`];
    if (token) return `Bearer ${token}`;
    const auth = config[`${key}:_auth`];
    if (auth) return `Basic ${auth}`;
    const username = config[`${key}:username`];
    const password = config[`${key}:_password`];
    if (username && password) {
      return `Basic ${Buffer.from(`${username}:${Buffer.from(password, 'base64').toString()}`).toString('base64')}`;
    }
  }
  return null;
}

function tlsOf(config: Config, env: Env): Registry['tls'] {
  const tls: Registry['tls'] = config['strict-ssl'] === 'false' ? { rejectUnauthorized: false } : {};
  if (config.cafile) {
    try {
      tls.ca = readFileSync(pathOf(config.cafile, env), 'utf-8');
    } catch (error) {
      // npm goes on without a cafile that isn't there, and stops at one it can't read.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return tls;
}

/** The scope's registry comes before `registry`, wherever each is set, and
 *  the environment before the project's, the user's and the global
 *  `.npmrc`. */
export function registryOf(env: Env, place: InstallPlace): Registry {
  const config = npmConfig(env, place);
  const scope = PACKAGE.split('/')[0]!;
  const named = config[`${scope}:registry`] || config.registry || DEFAULT_REGISTRY;
  const url = named.endsWith('/') ? named : `${named}/`;
  if (!hasHost(url)) throw new Error(`What npm's configuration sets as ${scope}:registry isn't a URL.`);
  return { url, authorization: authorizationFor(url, config), tls: tlsOf(config, env) };
}
