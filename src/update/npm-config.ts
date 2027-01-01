/**
 * The registry the package manager takes the package from and the
 * credentials it sends there, read as npm 10 reads them (@npmcli/config,
 * npm-registry-fetch). `npm config get` can't be asked instead: it refuses
 * to say a token.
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
}

export interface InstallPlace {
  /** The directory whose `.npmrc` an install by hand reads. Update installs
   *  in a new directory of its own, which has none, so it's null there. */
  project: string | null;
  manager: 'npm' | 'bun';
}

/** A key or a value of an `.npmrc`, without its comment, as npm's `ini` reads one. */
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

/** npm has no type for a scope's or a host's setting, and there `null` unsets it. */
function valueFor(key: string, text: string, env: Env): string {
  return key.includes(':') && /^(null|false|undefined)$/.test(text.trim()) ? '' : expanded(text.trim(), env);
}

const slashed = (url: string): string => url.endsWith('/') ? url : `${url}/`;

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
    if (/^\[[^\]]*\]\s*$/.test(line)) break; // A section's keys aren't npm's settings.
    const at = line.indexOf('=');
    if (at <= 0) continue;
    const key = expanded(unquoted(line.slice(0, at)), env);
    config[key] = valueFor(key, unquoted(line.slice(at + 1)), env).trim();
  }
  return config;
}

function envConfig(env: Env): Config {
  const config: Config = {};
  for (const [name, value] of Object.entries(env)) {
    if (!/^npm_config_/i.test(name) || !value) continue;
    const named = name.slice('npm_config_'.length);
    const key = named.startsWith('//') ? named : named.replace(/(?!^)_/g, '-').toLowerCase();
    config[key] = valueFor(key, value, env);
  }
  return config;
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
 *  has credentials, up to the host itself, as npm looks. Null where that
 *  path has only a client certificate. */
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
    if (config[`${key}:certfile`] && config[`${key}:keyfile`]) return null;
  }
  return null;
}

/** npm's settings for how it connects, which the host's fetch doesn't follow. */
const CONNECTION = /^(ca(\[\])?|cafile|cert|key|(https-)?proxy|noproxy(\[\])?|local-address)$/;

function connectsItsOwnWay(host: string, config: Config): boolean {
  return Object.entries(config).some(([key, value]) => {
    if (key === 'strict-ssl') return value === 'false';
    const sets = CONNECTION.test(key) || key === `//${host}:certfile` ||
      (key.startsWith(`//${host}/`) && key.endsWith(':certfile'));
    return sets && !['', 'null', 'false'].includes(value);
  });
}

/** The scope's registry comes before `registry`, wherever each is set, and
 *  the environment before the project's, the user's and the global
 *  `.npmrc`. Where npm is set to connect with a CA, a client certificate
 *  or a proxy, the host might not reach that registry, and Update would
 *  refuse an install that npm can make. So the host then reads the one
 *  `npm_config_registry` names, with what npm is configured to send to
 *  that one, else npm's own, without credentials. */
export function registryOf(env: Env, place: InstallPlace): Registry {
  const config = npmConfig(env, place);
  const scope = PACKAGE.split('/')[0]!;
  const url = slashed(config[`${scope}:registry`] || config.registry || DEFAULT_REGISTRY);
  if (!URL.canParse(url) || new URL(url).host === '') throw new Error(`The registry that npm's configuration sets for ${scope} isn't a URL.`);
  if (connectsItsOwnWay(new URL(url).host, config)) {
    if (!env.npm_config_registry) return { url: DEFAULT_REGISTRY, authorization: null };
    const named = slashed(env.npm_config_registry);
    return { url: named, authorization: URL.canParse(named) ? authorizationFor(named, config) : null };
  }
  return { url, authorization: authorizationFor(url, config) };
}
