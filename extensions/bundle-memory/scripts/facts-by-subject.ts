#!/usr/bin/env bun
/**
 * Prepares a bundle for the `facts` option, with the agent stopped: declares the type `facts` in meta/extraction-plan.md (with --rules also
 * the type `rules`, for the option of that name, and adds the two pages that say how facts and rules are used, guides.ts), and brings the
 * tables of earlier trial builds (notes/facts/main, page-2, ..., of the type Memory, many subjects on each) to a page for each subject.
 *
 *   bun scripts/facts-by-subject.ts BUNDLE [--rules] [--write]
 *
 * The Host declares the types and adds the pages on their use itself when it first starts with the option on (facts-turn-on.ts); this is for whoever wants to look
 * first, and for tables of an earlier trial build, which the Host lets be.
 *
 * Without --write it only says what it would do. It changes files and commits nothing: look at `git diff` and commit. A page on which a
 * person changed more than rows stays where it is and only gets the type, as the page of names does; rows that cannot be read go to
 * notes/facts/unread, under the head they had. Run again, it finds nothing to do.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseDeclaredConceptTypes } from '../bundle-store.js';
import { cellOf, factRow, FACT_COLUMNS, FACTS_NAMES_PAGE, FACTS_PREFIX, FACTS_TYPE, frontmatterOf, isFactHead, tableRows } from '../facts.js';
import { MAX_NAME_CHARS, writeFacts, type GivenFact } from '../facts-write.js';
import { guidePages, hostPageType } from '../guides.js';
import { RULES_TYPE } from '../rules-language.js';
import { declaresType } from '../timeline-file.js';

type Page = { id: string; text: string };
const OLD = new RegExp(`^${FACTS_PREFIX}/(?:main|page-\\d+)$`);
/** The lines that the Host and OKFy put on such a page themselves. */
const FIELD = /^(?:type: Memory|title: Facts(?: \d+)?|description: Values that change, a dated row for each change|okf_id: .*|(?:generated|evidence|verified):(?: .*)?|[ \t]+.*)$/;
const LINE = /^(?:Of one subject and property, the row with the latest .*older rows are history\.|\s*|\s*\|[\s:|-]+)$/;
const standard = (columns: readonly string[]): boolean => columns.length === FACT_COLUMNS.length && FACT_COLUMNS.every((name, i) => columns[i] === name);

/** Whether a page holds anything but the Host's own lines and rows. */
function changedByHand(text: string): boolean {
  const front = frontmatterOf(text);
  if (!front || text.includes('\r')) return true;
  const rows = new Set(tableRows(text, isFactHead).filter(({ columns }) => standard(columns)).map(({ at }) => at));
  return !front.every(line => FIELD.test(line)) || text.split('\n').some((line, i) => i > front.length + 1 && !LINE.test(line) && !rows.has(i) && line.trim() !== `| ${FACT_COLUMNS.join(' | ')} |`);
}

/** The page with the type, or null where its frontmatter has no plain line for it. */
function retyped(text: string): string | null {
  const front = frontmatterOf(text);
  const at = front?.findIndex(line => /^type:/.test(line)) ?? -1;
  if (at < 0) return null;
  const next = text.split('\n').map((line, i) => i === at + 1 ? `type: ${FACTS_TYPE}${line.endsWith('\r') ? '\r' : ''}` : line).join('\n');
  return declaresType(next, FACTS_TYPE) ? next : null;
}

export interface Carried {
  writes: Page[];
  /** Old pages whose every row is on another page now. */
  gone: string[];
  /** Pages that only get the type. */
  kept: string[];
  /** Pages that would only get the type, and have no plain line for it: to be done by hand. */
  byHand: string[];
  rows: number;
  /** Rows that stood twice, word for word. */
  double: number;
  unread: number;
}

/** The pages under notes/facts/ as this build has them. `taken`: whether anything else stands at an ID. */
export function bySubject(pages: readonly Page[], taken: (id: string) => boolean = () => false): Carried {
  const old = pages.filter(({ id, text }) => (OLD.test(id) || id === FACTS_NAMES_PAGE) && !declaresType(text, FACTS_TYPE));
  const carried = old.filter(({ id, text }) => id !== FACTS_NAMES_PAGE && !changedByHand(text));
  const typed = old.filter(page => !carried.includes(page)).map(({ id, text }) => ({ id, text: retyped(text) }));
  const facts: GivenFact[] = [];
  const unread: string[] = [];
  for (const { id, text } of carried) {
    for (const row of tableRows(text, isFactHead)) {
      const cell = cellOf(row);
      if (typeof factRow(cell, row.tooLong, id, 'UTC') === 'string' || ['subject', 'property', 'basis'].some(name => cell(name).length > MAX_NAME_CHARS)) unread.push(row.line);
      else facts.push(Object.fromEntries(FACT_COLUMNS.map(name => [name, cell(name)])) as unknown as GivenFact);
    }
  }
  const retypedPages = typed.flatMap(({ id, text }) => text === null ? [] : [{ id, text }]);
  const stay = [...pages.filter(page => !old.includes(page)), ...retypedPages];
  // The old pages are there until the end, so none of their names is free.
  const there = new Set(pages.map(({ id }) => id));
  const done = writeFacts({ facts, names: [] }, stay.filter(({ text }) => declaresType(text, FACTS_TYPE)), 'UTC', { taken: id => there.has(id) || taken(id), everyBasis: true });
  if (done.unusable || done.added + done.known !== facts.length) throw new Error(`${done.unusable} rows would be lost; nothing is changed`);
  const writes = new Map([...retypedPages, ...done.writes.map(({ id, content }) => ({ id, text: content }))].map(({ id, text }) => [id, text]));
  if (unread.length) {
    let id = `${FACTS_PREFIX}/unread`;
    for (let n = 2; there.has(id) || writes.has(id) || taken(id); n++) id = `${FACTS_PREFIX}/unread-${n}`;
    writes.set(id, `---\ntype: ${FACTS_TYPE}\ntitle: Rows that cannot be read\ndescription: Rows of facts with a slip, to be put right\n---\n| ${FACT_COLUMNS.join(' | ')} |\n|${' --- |'.repeat(FACT_COLUMNS.length)}\n${unread.join('\n')}\n`);
  }
  return { writes: [...writes].map(([id, text]) => ({ id, text })), gone: carried.map(({ id }) => id), kept: retypedPages.map(({ id }) => id),
    byHand: typed.filter(({ text }) => text === null).map(({ id }) => id), rows: done.added, double: done.known, unread: unread.length };
}

/** The text of meta/extraction-plan.md with the type declared, or null where its declaration cannot be read or there is none. */
export const withFactsType = (plan: string): string | null => withType(plan, FACTS_TYPE);
export function withType(plan: string, type: string): string | null {
  const types = parseDeclaredConceptTypes(plan);
  if (!types) return null;
  if (types.includes(type)) return plan;
  const next = /^types:[ \t]*\[/m.test(plan) ? plan.replace(/^(types:[ \t]*\[.*?)[ \t]*,?[ \t]*\]([ \t]*(?:#.*)?\r?)$/m, (_all, list: string, end: string) => `${list}, ${type}]${end}`)
    : plan.replace(/^types:[ \t]*(?:#.*)?(\r?\n)([ \t]*-[ \t]+)/m, (all, end: string, dash: string) => `${all.slice(0, all.length - dash.length)}${dash}${type}${end}${dash}`);
  const now = parseDeclaredConceptTypes(next);
  return now?.length === types.length + 1 && now.includes(type) ? next : null;
}

export interface Prepared {
  /** Every path that differs from what stands there: its whole text, or null where the page goes. */
  files: Map<string, string | null>;
  /** What is done with them, in lines for a person. */
  told: string[];
}

/** What the options need in the bundle, over its working tree. It only reads. Throws where the declaration cannot be read. */
export function prepareBundle(root: string, rules = false): Prepared {
  const file = (id: string): string => join(root, `${id}.md`);
  const planned = existsSync(file('meta/extraction-plan')) ? readFileSync(file('meta/extraction-plan'), 'utf8') : '';
  const withFacts = withFactsType(planned);
  const plan = rules && withFacts !== null ? withType(withFacts, RULES_TYPE) : withFacts;
  if (plan === null) throw new Error(`meta/extraction-plan.md declares no "types" that can be read here: add "facts"${rules ? ' and "rules"' : ''} to them by hand`);
  const folder = join(root, FACTS_PREFIX);
  const pages = !existsSync(folder) ? [] : readdirSync(folder).filter(name => name.endsWith('.md') && lstatSync(join(folder, name)).isFile())
    .map(name => ({ id: `${FACTS_PREFIX}/${name.slice(0, -3)}`, text: readFileSync(join(folder, name), 'utf8') }));
  const { writes, gone, kept, byHand, rows, double, unread } = bySubject(pages, id => lstatSync(file(id), { throwIfNoEntry: false }) !== undefined);
  const told = [`${rules ? 'types facts and rules' : 'type facts'}: ${plan === planned ? 'declared already' : 'to be declared'}; ${rows} rows to pages of their subjects (${writes.length} pages to write), ${double} stood twice, ` +
    `${unread} not readable; ${gone.length} old pages go${kept.length ? `; only the type changes: ${kept.join(', ')}` : ''}${byHand.length ? `; give these the type facts by hand: ${byHand.join(', ')}` : ''}`];
  const guides = rules ? missingGuides(root, parseDeclaredConceptTypes(plan)) : [];
  if (guides.length) told.push(`pages on how facts and rules are used, to be added: ${guides.map(({ id }) => id).join(', ')}`);
  return { told, files: new Map<string, string | null>([
    ...[...guides, ...writes].map(({ id, text }) => [`${id}.md`, text] as const),
    ...gone.map(id => [`${id}.md`, null] as const),
    ...(plan !== planned ? [['meta/extraction-plan.md', plan] as const] : []),
  ]) };
}

/** The pages on facts and rules that this branch of the memory never had: once, so one that was there and was taken out stays out. */
export function missingGuides(root: string, declared: readonly string[] | null): Array<{ id: string; text: string }> {
  return guidePages(hostPageType(declared)).filter(({ id }) => {
    if (existsSync(join(root, `${id}.md`))) return false;
    const { status, stdout } = spawnSync('git', ['-C', root, 'log', '-1', '--format=%H', 'HEAD', '--', `${id}.md`], { encoding: 'utf8', windowsHide: true });
    if (status !== 0) console.warn(`${id} is not added: git does not say whether it was there before`);
    return status === 0 && stdout.trim() === '';
  });
}

/** Writes them: every row is on its new page before the old one goes. */
export function writePrepared(root: string, files: Prepared['files']): void {
  for (const [path, text] of files) {
    if (text === null) { unlinkSync(join(root, path)); continue; }
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

if (import.meta.main) {
  const [root, ...flags] = process.argv.slice(2);
  if (!root || root.startsWith('--') || flags.some(flag => flag !== '--write' && flag !== '--rules')) {
    console.error('usage: facts-by-subject.ts BUNDLE [--rules] [--write]');
    process.exit(2);
  }
  const write = flags.includes('--write');
  try {
    const { files, told } = prepareBundle(root, flags.includes('--rules'));
    for (const line of told) console.log(line);
    if (write) {
      writePrepared(root, files);
      // So that "git commit -am" takes the new files as it takes the changed ones.
      for (const [path, text] of files) if (text !== null) spawnSync('git', ['-C', root, 'add', '--', path], { windowsHide: true });
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
  console.log(write ? 'written; look at it with git diff HEAD, and have the owner of the memory commit it before the agent starts (where the memory takes only proposals, its commit hook refuses anybody else)'
    : 'nothing was changed: --write does it');
}
