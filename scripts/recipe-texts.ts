#!/usr/bin/env bun
/**
 * Writes into a recipe every text that this Host says to the agent by itself, so that a person reads them in one place, in the order
 * in which the agent meets them, and can word any of them in another way there. The Host needs none of them in a recipe: a text that
 * a recipe leaves out is the Host's own.
 *
 *   bun scripts/recipe-texts.ts recipe.json...            writes the texts of this Host into each, over what was there
 *   bun scripts/recipe-texts.ts --check recipe.json...    changes nothing, and says where one has other texts than this Host
 *
 * For a recipe that ships with a release. In the recipe of an agent it would write over the person's own words.
 *
 * Exit status: 0 done, or all the same; 1 other texts; 2 usage, or a file that is no recipe.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { readerVoice, SUMMARIES_ASSISTANT_PROMPT } from '../src/agent-words.js';
import { instructionsHeader } from '../src/modules/instructions-module.js';
import { IDLE_REVIEW_INSTRUCTIONS, REVIEW_INSTRUCTIONS, TIMELINE_RECORD_INSTRUCTIONS } from '../extensions/bundle-memory/memory-words.js';
import { isBundleMemoryExtensionEntry, WITH_SUMMARIES } from '../extensions/bundle-memory/recipe-checks.js';
import { hostTexts, nestedReviewPrompts } from '../extensions/bundle-memory/review-prompts.js';

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : undefined;

/** `after`: the key that a text not in the recipe yet is put behind. */
function put(into: Obj, key: string, text: unknown, after?: string): void {
  if (key in into || after === undefined || !(after in into)) { into[key] = text; return; }
  const rest = Object.entries(into);
  for (const [name] of rest) delete into[name];
  for (const [name, value] of rest) { into[name] = value; if (name === after) into[key] = text; }
}

/** The recipe with the Host's texts, each where the recipe turns on what it is for. */
export function withHostTexts(recipe: Obj): Obj {
  const made = structuredClone(recipe);
  const agent = object(made.agent) ?? {}, strategy = object(agent.strategy)?.type as string | undefined;
  const entry = Object.entries(object(made.extensions) ?? {}).find(([name, value]) => object(value) && isBundleMemoryExtensionEntry(name, object(value)!));
  const config = object(object(entry?.[1])?.config);
  if (config) {
    const review = object(config.nativeReview), idle = object(review?.v1IdleReview), summaries = strategy === WITH_SUMMARIES;
    const way = summaries ? 'summaries' : review?.v1Timeline === true ? 'timeline' : undefined; // as coordinator.ts has it
    delete config.prompts; // to stand in the order of the context: what every request opens with, then the rest
    if (way) delete config.reviewInstructions;
    put(config, 'prompts', nestedReviewPrompts(hostTexts(summaries)), 'readBeforeWrite');
    if (way) put(config, 'reviewInstructions', REVIEW_INSTRUCTIONS[way], 'prompts');
    if (review && way === 'timeline' && review.v1Handoff === true) put(review, 'v1TimelineHandoffInstructions', TIMELINE_RECORD_INSTRUCTIONS, 'v1Timeline');
    if (idle && way) put(idle, 'instructions', IDLE_REVIEW_INSTRUCTIONS[way]);
  } else if (agent.systemPrompt !== undefined && agent.systemPrompt !== null && agent.systemPrompt !== '') agent.systemPrompt = SUMMARIES_ASSISTANT_PROMPT;
  const reader = object(made.subconscious), file = object(object(made.modules)?.instructions);
  if (reader?.reader === 'forks') reader.voice = readerVoice(strategy);
  if (file && typeof file.path === 'string') file.header = instructionsHeader(file.path);
  return made;
}

/** Where two recipes differ, as JSON pointers. */
function differences(one: unknown, other: unknown, at = ''): string[] {
  const a = object(one), b = object(other);
  if (!a || !b) return JSON.stringify(one) === JSON.stringify(other) ? [] : [at || '/'];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(key => differences(a[key], b[key], `${at}/${key}`));
}

if (import.meta.main) {
  const args = process.argv.slice(2), check = args[0] === '--check', files = check ? args.slice(1) : args;
  if (files.length === 0 || files.some(file => file.startsWith('-'))) {
    console.error('usage: bun scripts/recipe-texts.ts [--check] recipe.json...');
    process.exit(2);
  }
  let other = false;
  for (const file of files) {
    const text = readFileSync(file, 'utf8'), recipe = object(JSON.parse(text));
    if (!recipe) { console.error(`${file} is no recipe`); process.exit(2); }
    const made = withHostTexts(recipe), written = `${JSON.stringify(made, null, 2)}\n`;
    if (!check) { if (written !== text) writeFileSync(file, written); continue; }
    if (written === text) continue;
    other = true;
    const where = differences(recipe, made);
    console.error(`${file} has other texts than this Host: ${where.length > 0 ? where.slice(0, 8).join(', ') + (where.length > 8 ? ` and ${where.length - 8} more` : '') : 'their order, or how the file is written'}`);
  }
  if (other) process.exit(1);
}
