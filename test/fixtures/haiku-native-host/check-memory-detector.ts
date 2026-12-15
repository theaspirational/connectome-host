import { strict as assert } from 'node:assert';
import { readFileSync, unlinkSync } from 'node:fs';
import { isolateMemoryTools } from '../../../extensions/bundle-memory/dispatch.ts';
import { openReviewMemory } from '../../../extensions/bundle-memory/okfy.ts';
import { composeMcplChildEnv } from '../../../src/mcpl-config.ts';
import { loadRecipe } from '../../../src/recipe.ts';

// Use the generated recipe and the same private stdio route as Host Review,
// not a direct fake-memory invocation or an ordinary read-only connector.
const recipe = await loadRecipe(process.argv[2]!);
const server = recipe.mcpServers!.memory!;
const { reviewServer } = isolateMemoryTools(recipe, [{
  ...server,
  id: 'memory',
  env: composeMcplChildEnv(server.env, 'UTC'),
}], process.env.MEMORY_BUNDLE_PATH!, process.env.DATA_DIR!);
const client = await openReviewMemory(reviewServer);
try {
  await assert.rejects(client.query!('synthetic detector control', { maxTokens: 200 }),
    { message: 'Review OKFy MCP call failed' });
} finally {
  await client.close();
}
const marker = process.env.FIXTURE + '/unexpected-memory-effect';
assert.equal(readFileSync(marker, 'utf8'), 'okfy_query\n');
unlinkSync(marker); // The Host specimens must start with no effect recorded.
console.log('Memory detector control: private query reached the fake stdio child');
