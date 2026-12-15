// Code-only preflight of the actual Cook launch recipe. Never import Host
// index.ts, instantiate AF, open the rc file, or start either connector.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [buildArg, candidateArg] = process.argv.slice(2);
if (!buildArg || !candidateArg) throw new Error('Usage: check-generated.ts BUILD CANDIDATE');
const build = resolve(buildArg);
const candidate = resolve(candidateArg);
const app = join(build, 'app');
const lock = JSON.parse(readFileSync(join(build, 'connectome.lock'), 'utf8'));
assert.equal(lock.build.dir, build);
assert.equal(lock.layout.state, join(candidate, 'data'));
assert.deepEqual(lock.requirements, []);
assert.deepEqual(lock.external.map((entry: { name: string }) => entry.name).sort(), ['memory', 'zulip']);

const { loadRecipeDetailed } = await import(join(app, 'src/recipe.ts'));
const { composeMcplChildEnv, mergeRecipeServers } = await import(join(app, 'src/mcpl-config.ts'));
const { PILOT_GATE_BASE_URL } = await import(join(app, 'src/pilot-messages-wire.ts'));
const { validatePilotReviewItinerary } = await import(join(app, 'src/pilot-review-itinerary.ts'));
const { resolveBundleMemoryConfig } = await import(join(app, 'extensions/bundle-memory/types.ts'));
const { isolateMemoryTools } = await import(join(app, 'extensions/bundle-memory/dispatch.ts'));
const { recipe } = await loadRecipeDetailed(join(lock.layout.config, 'recipes/cook-recipe.json'),
  { fetchSystemPrompt: false, requirePilotItinerary: true });

assert.equal(PILOT_GATE_BASE_URL, 'http://127.0.0.1:8484/anthropic');
assert.equal(recipe.agent.maxTokens, 1024);
assert.deepEqual(validatePilotReviewItinerary(recipe, true, recipe.agent.provider, recipe.agent.model),
  { channelId: 'zulip:Pilot', topic: 'Pilot Review capture' });
const memory = resolveBundleMemoryConfig(recipe.extensions['bundle-memory'].config);
assert.deepEqual(memory.ordinaryConnectors, { zulip: { kind: 'zulip' } });
assert.equal(memory.bundlePath, join(candidate, 'state/pack'));
assert.deepEqual(Object.keys(recipe.mcpServers).sort(), ['memory', 'zulip']);
const zulip = recipe.mcpServers.zulip;
assert.equal(zulip.command, '/opt/node-v22.23.3-linux-x64/bin/node');
assert.deepEqual(zulip.args, ['/opt/connectome-connectors/zulip-04d78976de17/build/index.js']);
assert.equal(zulip.transport, 'stdio');
assert.equal(zulip.protocol, 'legacy');
assert.equal(zulip.reconnect, false);
const state = join(candidate, 'zulip-state');
assert.equal(lstatSync(state).mode & 0o777, 0o700);
assert.deepEqual(readdirSync(state), []);
assert.equal(zulip.env.ZULIP_STATE_DIR, state);
assert.equal(zulip.env.ZULIP_SESSION_ID, candidate.split('/').at(-1)!.slice(1));
assert.equal(zulip.env.ZULIP_CATCHUP_LIMIT, '0');
assert.equal(zulip.env.ZULIP_BACKSCROLL_DEFAULT, '0');
assert.equal(zulip.env.ZULIP_STREAMS, 'Pilot');
assert.equal(zulip.env.ZULIP_DM_USERS, '0');
assert.equal(zulip.env.ZULIP_RC_PATH.startsWith('/'), true);
for (const dir of [lock.layout.config, lock.layout.state]) {
  for (const name of ['.env', 'mcpl-servers.json', 'mcpl-servers.agent.json']) {
    assert.equal(lstatSync(join(dir, name), { throwIfNoEntry: false }), undefined);
  }
}
console.log('Generated profile, detached paths, external input names and local Gate constant checked.');
const servers = mergeRecipeServers(recipe.mcpServers, []).map((server: { env?: Record<string, string> }) =>
  ({ ...server, env: composeMcplChildEnv(server.env, 'UTC') }));
const store = join(lock.layout.state, 'preflight-unused.chronicle');
assert(!existsSync(store));
// Check exactly what Host would admit with no files/overlays; don't strip
// build metadata here, even if Kitchen verify passed.
const isolated = isolateMemoryTools(recipe, servers, memory.bundlePath, store, memory.ordinaryConnectors);
assert.deepEqual(isolated.servers.find((server: { id: string }) => server.id === 'zulip')?.disabledCapabilities,
  ['contextHooks', 'inferenceRequest']);
console.log('Generated connector configuration admitted by Host isolation.');
