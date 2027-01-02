// The Host's texts are in its code, and a recipe may hold them for a person to read there: an agent gets the same words from a recipe
// that says none of them and from one into which scripts/recipe-texts.ts wrote all. And a person's own word in a recipe takes the place of one.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { BundleMemoryCoordinator } from '../extensions/bundle-memory/coordinator.js';
import { resolveBundleMemoryConfig } from '../extensions/bundle-memory/types.js';
import { hostTexts } from '../extensions/bundle-memory/review-prompts.js';
import { withHostTexts } from '../scripts/recipe-texts.js';
import { dispose } from './fixtures/publication-pressure-host.js';
import { recipeFor, requestsOf } from './fixtures/recipe-texts-host.js';

let started = false;
const requests = (config: Record<string, unknown>, summaries: boolean) => { started = true; return requestsOf(config, summaries); };
afterEach(async () => { if (started) await dispose(); started = false; });

const settings = (recipe: ReturnType<typeof recipeFor>) => recipe.extensions['bundle-memory'].config as Record<string, any>;
const full = (recipe: ReturnType<typeof recipeFor>) => withHostTexts(recipe) as ReturnType<typeof recipeFor>;

test('every text of every kind of Review is the same from the recipe as from the Host, and none counts as a person\'s own', () => {
  for (const summaries of [false, true]) {
    const [host, own] = [recipeFor(summaries), full(recipeFor(summaries))].map(recipe => {
      const coordinator = new BundleMemoryCoordinator(resolveBundleMemoryConfig({ ...settings(recipe), bundlePath: '/nowhere' }));
      coordinator.foldsIntoSummaries = summaries; // as the extension sets it from the recipe's strategy
      return coordinator;
    }) as [BundleMemoryCoordinator, BundleMemoryCoordinator];
    const keys = Object.keys(hostTexts(summaries));
    expect(keys.length).toBeGreaterThan(200);
    expect(own.reviewPrompts.overridden()).toEqual([]);
    expect(keys.map(key => own.reviewPrompts.text(key))).toEqual(keys.map(key => host.reviewPrompts.text(key)));
    expect(own.guidance).toEqual(host.guidance);
    expect(Object.keys(own.guidance).sort()).toEqual(summaries ? ['idle', 'review'] : ['idle', 'record', 'review']);
  }
});

describe('the requests of an agent and of its Reviews', () => {
  for (const summaries of [false, true]) {
    test(`are the same with the texts in the recipe and without, ${summaries ? 'beside summaries' : 'with a timeline'}`, async () => {
      const bare = recipeFor(summaries), written = full(bare);
      expect(JSON.stringify(bare)).not.toContain('Keep going');
      expect(JSON.stringify(written)).toContain('Keep going');
      const one = await requests(settings(bare), summaries);
      await dispose();
      const other = await requests(settings(written), summaries);
      expect(other).toEqual(one);
      const all = one.join('\n');
      // What an agent reads, and the kinds of Review that the fixture's memory can have: its stand-in for OKFy has no list for step 2 of an Idle Review.
      for (const words of ['Keep going: the people you work with may be away', 'What must you know before you would think to search?',
        ...(summaries ? ['Use the time to keep your memory short'] : ['Three short parts:', 'your context window was renewed', 'Your latest timeline record', 'Gap Review source'])]) expect(all).toContain(words);
    }, 120_000);
  }
});

test('a text of a person\'s own takes the place of the Host\'s, and only that one', async () => {
  const recipe = full(recipeFor(false)), config = settings(recipe);
  config.prompts.dnaPreamble = '# The words of Ada';
  config.reviewInstructions = '- Look for birthdays.';
  const all = (await requests(config, false)).join('\n');
  expect(all).toContain('# The words of Ada');
  expect(all).toContain('- Look for birthdays.');
  expect(all).not.toContain('# DNA');
  expect(all).not.toContain('What must you know before you would think to search?');
  expect(all).toContain('Keep going: the people you work with may be away');
}, 120_000);

test('scripts/recipe-texts.ts writes them in the order of the Host, and says where a recipe has others', () => {
  const dir = mkdtempSync(join(tmpdir(), 'recipe-texts-')), file = join(dir, 'recipe.json');
  const run = (...args: string[]) => { const { status, stderr } = spawnSync('bun', [join(import.meta.dir, '../scripts/recipe-texts.ts'), ...args], { encoding: 'utf8' }); return [status, stderr]; };
  try {
    writeFileSync(file, JSON.stringify(recipeFor(false)));
    expect(run('--check', file)[0]).toBe(1);
    expect(run(file)).toEqual([0, '']);
    expect(run('--check', file)).toEqual([0, '']);
    const made = JSON.parse(readFileSync(file, 'utf8')), { prompts } = made.extensions['bundle-memory'].config;
    expect(Object.keys(prompts).slice(0, 2)).toEqual(['dnaPreamble', 'corePreamble']);
    expect(Object.keys(hostTexts()).filter(key => key.split('.').reduce((at, part) => at?.[part], prompts) === undefined)).toEqual([]);
    expect([made.subconscious.voice, made.modules.instructions.header]).toEqual([expect.stringContaining('change nothing in the memory'), '# Instructions from the file AGENTS.md in your folder of files']);
    prompts.dnaPreamble = 'Another.';
    writeFileSync(file, `${JSON.stringify(made, null, 2)}\n`);
    expect(run('--check', file)).toEqual([1, `${file} has other texts than this Host: /extensions/bundle-memory/config/prompts/dnaPreamble\n`]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const plain = withHostTexts({ agent: { systemPrompt: 'x', strategy: { type: 'autobiographical' } }, subconscious: { reader: 'forks' } }) as any;
  expect([plain.agent.systemPrompt.slice(0, 30), plain.subconscious.voice.slice(-31)]).toEqual(['You are an assistant. Use the ', ' You write nothing in the chat.']);
});
