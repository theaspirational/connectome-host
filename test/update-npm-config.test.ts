import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_REGISTRY, registryOf } from '../src/update/npm-config.js';

let dir: string;
let home: string;
let project: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'npm-config-')));
  home = join(dir, 'home');
  project = join(dir, 'project');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function write(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

const read = (env: Record<string, string> = {}, manager: 'npm' | 'bun' = 'npm') =>
  registryOf({ HOME: home, ...env }, { project, manager });
const urlOf = (env: Record<string, string> = {}) => read(env).url;

describe('the registry', () => {
  test("is npm's own unless one is configured, and the environment comes before the project's, the user's and the global .npmrc", () => {
    expect(read()).toEqual({ url: DEFAULT_REGISTRY, authorization: null });
    const global = { npm_config_globalconfig: write(join(dir, 'global'), 'registry=https://global.example\n') };
    expect(urlOf(global)).toBe('https://global.example/');
    write(join(home, '.npmrc'), 'registry = https://user.example/repo ; the mirror\n');
    expect(urlOf(global)).toBe('https://user.example/repo/');
    write(join(project, '.npmrc'), 'registry="https://project.example/"\n');
    expect(urlOf(global)).toBe('https://project.example/');
    expect(urlOf({ ...global, npm_config_registry: 'https://env.example' })).toBe('https://env.example/');
    expect(urlOf({ ...global, NPM_CONFIG_REGISTRY: 'https://upper.example' })).toBe('https://upper.example/');
  });

  test("is the scope's before any other, wherever each is set", () => {
    write(join(home, '.npmrc'), '@animalabs:registry=https://scoped.example/\n@other:registry=https://other.example/\n');
    write(join(project, '.npmrc'), 'registry=https://project.example/\n');
    expect(urlOf({ npm_config_registry: 'https://env.example/' })).toBe('https://scoped.example/');
  });

  test("passes over what npm does: comments, a section's keys and an empty variable", () => {
    write(join(home, '.npmrc'), '# registry=https://comment.example/\nregistry=https://user.example/\n[section]\nregistry=https://section.example/\n');
    expect(urlOf({ npm_config_registry: '' })).toBe('https://user.example/');
    write(join(home, '.npmrc'), '@animalabs:registry=https://scoped.example/\n');
    expect(urlOf({ 'npm_config_@animalabs:registry': '' })).toBe('https://scoped.example/');
  });

  test("is the next one where the scope's is null, as is a token", () => {
    write(join(home, '.npmrc'), '@animalabs:registry=https://scoped.example/\nregistry=https://user.example/npm/\n' +
      '//user.example/npm/:_authToken=null\n//user.example/:_authToken=host\n');
    const next = { url: 'https://user.example/npm/', authorization: 'Bearer host' };
    expect(read({ 'npm_config_@animalabs:registry': 'null' })).toEqual(next);
    write(join(project, '.npmrc'), '@animalabs:registry=null\n');
    expect(read()).toEqual(next);
  });

  test("that isn't a URL is refused, as npm refuses it, without being named", () => {
    write(join(home, '.npmrc'), 'registry=https://user.example/\n');
    for (const key of ['registry', '@animalabs:registry']) {
      write(join(project, '.npmrc'), `${key}=me:s3cret@r.example\n`);
      expect(() => read()).toThrow("The registry that npm's configuration sets for @animalabs isn't a URL.");
    }
  });

  test("finds the user's .npmrc where userconfig says, and the global one under npm's prefix or its node's", () => {
    write(join(home, 'elsewhere'), 'registry=https://elsewhere.example/\n');
    expect(urlOf({ npm_config_userconfig: '~/elsewhere' })).toBe('https://elsewhere.example/');
    write(join(dir, 'node', 'etc', 'npmrc'), 'registry=https://node.example/\n');
    const node = write(join(dir, 'node', 'bin', 'node'), '#!/bin/sh\n');
    chmodSync(node, 0o755);
    mkdirSync(join(dir, 'bin'));
    symlinkSync(node, join(dir, 'bin', 'node'));
    const PATH = join(dir, 'bin');
    expect(urlOf({ PATH })).toBe('https://node.example/');
    expect(read({ PATH }, 'bun').url).toBe(DEFAULT_REGISTRY);
    write(join(dir, 'prefix', 'etc', 'npmrc'), 'registry=https://prefix.example/\n');
    expect(urlOf({ PATH, PREFIX: join(dir, 'prefix') })).toBe('https://prefix.example/');
    const npm = join(dir, 'node', 'lib', 'node_modules', 'npm');
    chmodSync(write(join(npm, 'bin', 'npm-cli.js'), '#!/bin/sh\n'), 0o755);
    write(join(npm, 'npmrc'), `prefix=${join(dir, 'prefix')}\n`);
    symlinkSync(join(npm, 'bin', 'npm-cli.js'), join(dir, 'bin', 'npm'));
    expect(urlOf({ PATH })).toBe('https://prefix.example/');
  });
});

describe("where npm is set to connect in a way the host doesn't", () => {
  const mirror = 'registry=https://r.example/npm/\n//r.example/:_authToken=user\n';

  test.each([
    'ca=PEM', 'ca[]=PEM', 'cafile=/ca.pem', 'strict-ssl=false', 'cert=PEM', 'key=PEM', 'proxy=http://proxy.example/',
    'https-proxy=http://proxy.example/', 'noproxy=r.example', 'noproxy[]=r.example', 'local-address=127.0.0.1',
    '//r.example/npm/:certfile=/cert.pem', '//r.example:certfile=/cert.pem',
  ])('%s: what the environment names is read, with its own token, else npm\'s own, without one', (setting) => {
    write(join(home, '.npmrc'), `${mirror}//registry.npmjs.org/:_authToken=npmjs\n${setting}\n`);
    expect(read()).toEqual({ url: DEFAULT_REGISTRY, authorization: null });
    expect(read({ npm_config_registry: 'https://r.example/npm' })).toEqual({ url: 'https://r.example/npm/', authorization: 'Bearer user' });
    expect(read({ npm_config_registry: 'https://env.example' })).toEqual({ url: 'https://env.example/', authorization: null });
  });

  test("the registry the environment names gets its own host's token, not the one of the scope's registry", () => {
    write(join(home, '.npmrc'), '@animalabs:registry=https://scoped.example/\n//scoped.example/:_authToken=scoped\n' +
      '//env.example/:_authToken=env\ncafile=/ca.pem\n');
    expect(read({ npm_config_registry: 'https://env.example/npm/' })).toEqual({ url: 'https://env.example/npm/', authorization: 'Bearer env' });
    for (const other of ['https://env.example:8443/', 'https://env.example.org/', 'https://sub.env.example/', 'not a url/']) {
      expect(read({ npm_config_registry: other })).toEqual({ url: other, authorization: null });
    }
  });

  test("a client certificate set for a path of the named registry stands in for the host's token, as in npm", () => {
    const certificate = '//r.example/npm/:certfile=/cert.pem\n//r.example/npm/:keyfile=/key.pem\n';
    const named = { npm_config_registry: 'https://r.example/npm/' };
    write(join(home, '.npmrc'), `${mirror}${certificate}`);
    expect(read(named).authorization).toBeNull();
    write(join(home, '.npmrc'), `${mirror}${certificate}//r.example/npm/:_authToken=path\n`);
    expect(read(named).authorization).toBe('Bearer path');
  });

  test.each(['npm_config_strict_ssl', 'NPM_CONFIG_STRICT_SSL', 'npm_config_https_proxy'])('%s in the environment counts too', (name) => {
    write(join(home, '.npmrc'), mirror);
    expect(read({ [name]: name.endsWith('proxy') ? 'http://proxy.example/' : 'false' })).toEqual({ url: DEFAULT_REGISTRY, authorization: null });
  });

  test('a setting that changes nothing for this registry counts for nothing', () => {
    write(join(home, '.npmrc'), `${mirror}strict-ssl=true\nproxy=null\nhttps-proxy=false\nca=\n//other.example/:certfile=/cert.pem\n` +
      '//r.example.org/:certfile=/cert.pem\n//r.example:8443/:certfile=/cert.pem\n');
    expect(read()).toEqual({ url: 'https://r.example/npm/', authorization: 'Bearer user' });
  });
});

describe('the credentials', () => {
  const authorization = (npmrc: string, env: Record<string, string> = {}) => {
    write(join(home, '.npmrc'), npmrc);
    return read(env).authorization;
  };

  test('are those of the registry read, by its host, port and path, and of no other', () => {
    const registry = '@animalabs:registry=https://r.example:8443/npm/private/\n';
    expect(authorization(`${registry}//r.example:8443/npm/private/:_authToken=exact\n//r.example:8443/:_authToken=host\n`)).toBe('Bearer exact');
    expect(authorization(`${registry}//r.example:8443/:_authToken=host\n`)).toBe('Bearer host');
    expect(authorization(`${registry}//r.example/:_authToken=port\n//r.example:8443/npm/other/:_authToken=path\n` +
      '//registry.npmjs.org/:_authToken=npmjs\n_authToken=bare\n')).toBeNull();
  });

  test("don't follow a registry that the environment names instead", () => {
    const npmrc = 'registry=https://user.example/\n//user.example/:_authToken=user\n';
    expect(authorization(npmrc)).toBe('Bearer user');
    expect(authorization(npmrc, { npm_config_registry: 'https://env.example/' })).toBeNull();
  });

  test("are read with npm's quotes, escapes and variables, and from the environment", () => {
    const registry = 'registry=https://r.example/\n';
    expect(authorization(`${registry}//\${HOST}/:_authToken=a\\;b\\#c ; a note\n`, { HOST: 'r.example' })).toBe('Bearer a;b#c');
    expect(authorization(`${registry}"//r.example/:_authToken"="a\\"b"\n`)).toBe('Bearer a"b');
    expect(authorization(`${registry}//r.example/:_authToken=\\\${TOKEN}\n`, { TOKEN: 'from-env' })).toBe('Bearer ${TOKEN}');
    expect(authorization(registry, { 'npm_config_//r.example/:_authToken': 'named-in-env' })).toBe('Bearer named-in-env');
  });

  test('take a variable of the environment, and can be a user and password', () => {
    const registry = 'registry=https://r.example/\n';
    expect(authorization(`${registry}//r.example/:_authToken=\${NPM_TOKEN}\n`, { NPM_TOKEN: 'from-env' })).toBe('Bearer from-env');
    expect(authorization(`${registry}//r.example/:_auth=bWU6cHc=\n`)).toBe('Basic bWU6cHc=');
    expect(authorization(`${registry}//r.example/:username=me\n//r.example/:_password=cHc=\n`)).toBe('Basic bWU6cHc=');
    expect(authorization(`${registry}//r.example/:username=me\n`)).toBeNull();
    expect(authorization(`${registry}//r.example/:_auth=bWU6cHc=\n//r.example/:_authToken=token\n`)).toBe('Bearer token');
  });
});
