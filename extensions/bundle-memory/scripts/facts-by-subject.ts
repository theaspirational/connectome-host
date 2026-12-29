#!/usr/bin/env bun
/**
 * Prepares a bundle for the `facts` option, with the agent stopped: declares the type `facts` in meta/extraction-plan.md, and brings the
 * tables of builds before rc.8 (notes/facts/main, page-2, ..., of the type Memory, many subjects on each) to a page for each subject.
 *
 *   bun scripts/facts-by-subject.ts BUNDLE [--write]
 *
 * Without --write it only says what it would do. It changes files and commits nothing: look at `git diff` and commit. A page on which a
 * person wrote something of their own stays where it is and only gets the type; rows that cannot be read go to notes/facts/unread.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDeclaredConceptTypes } from '../bundle-store.js';
import { bareName, cellOf, factRow, FACT_COLUMNS, FACTS_NAMES_PAGE, FACTS_PREFIX, FACTS_TYPE, frontmatterOf, isFactHead, tableRows } from '../facts.js';
import { writeFacts, type GivenFact, type GivenName } from '../facts-write.js';
import { declaresType } from '../timeline-file.js';

type Page = { id: string; text: string };
const OLD = new RegExp(`^${FACTS_PREFIX}/(?:main|page-\\d+)$`);
/** The words that the Host put on such a page itself. */
const HOSTS = /^(?:Of one subject and property, the row with the latest|\s*$|\s*\|[\s:|-]+$)/;

const retyped = (text: string): string => text.replace(/^type:.*$/m, `type: ${FACTS_TYPE}`);

/** The pages under notes/facts/ as this build has them: those to write, and the IDs of those that go. `rows`: how many rows were carried, `double` said twice. */
export function bySubject(pages: readonly Page[]): { writes: Page[]; gone: string[]; kept: string[]; rows: number; double: number; unread: number } {
  const old = pages.filter(({ id, text }) => (OLD.test(id) || id === FACTS_NAMES_PAGE) && !declaresType(text, FACTS_TYPE));
  const own = (text: string): boolean => {
    const rows = new Map(tableRows(text, isFactHead).map(row => [row.at, row]));
    const start = (frontmatterOf(text)?.length ?? -2) + 2;
    return text.split('\n').some((line, i) => i >= start && !HOSTS.test(line) && !/^\s*\|\s*subject\s*\|/.test(line) &&
      !(rows.has(i) && rows.get(i)!.columns.every(name => (FACT_COLUMNS as readonly string[]).includes(name))));
  };
  const kept = old.filter(({ id, text }) => id !== FACTS_NAMES_PAGE && own(text));
  const carried = old.filter(page => !kept.includes(page));
  const facts: GivenFact[] = [];
  const unread: string[] = [];
  const names: GivenName[] = [];
  for (const { id, text } of carried) {
    if (id === FACTS_NAMES_PAGE) {
      for (const line of text.split('\n')) {
        const m = /^\s*[-*]\s+(.+?)\s*:\s+(.+)$/.exec(line);
        if (m) names.push({ name: bareName(m[1]!), also: m[2]!.split(/[,;]/).map(bareName).filter(Boolean) });
      }
      continue;
    }
    for (const row of tableRows(text, isFactHead)) {
      const cell = cellOf(row);
      if (typeof factRow(cell, row.tooLong, id, 'UTC') === 'string') unread.push(row.line);
      else facts.push(Object.fromEntries(FACT_COLUMNS.map(name => [name, cell(name)])) as unknown as GivenFact);
    }
  }
  const stay = pages.filter(page => !carried.includes(page)).map(page => kept.includes(page) ? { id: page.id, text: retyped(page.text) } : page);
  const at = new Map(stay.map(({ id, text }) => [id, text]));
  const done = writeFacts({ facts, names }, stay.filter(({ text }) => declaresType(text, FACTS_TYPE)), 'UTC', id => at.has(id));
  const writes = [...stay.filter(({ id }) => kept.some(page => page.id === id)), ...done.writes.map(({ id, content }) => ({ id, text: content }))];
  if (unread.length) {
    writes.push({ id: `${FACTS_PREFIX}/unread`, text: `---\ntype: ${FACTS_TYPE}\ntitle: Rows that cannot be read\ndescription: Rows of facts with a slip, to be put right\n---\n` +
      `| ${FACT_COLUMNS.join(' | ')} |\n|${' --- |'.repeat(FACT_COLUMNS.length)}\n${unread.join('\n')}\n` });
  }
  return { writes, gone: carried.map(({ id }) => id).filter(id => !writes.some(page => page.id === id)), kept: kept.map(({ id }) => id), rows: done.added, double: done.known, unread: unread.length };
}

/** The text of meta/extraction-plan.md with the type declared, or null where its declaration cannot be read or there is none. */
export function withFactsType(plan: string): string | null {
  const types = parseDeclaredConceptTypes(plan);
  if (!types) return null;
  if (types.includes(FACTS_TYPE)) return plan;
  const next = /^types:[ \t]*\[.*\][ \t]*$/m.test(plan) ? plan.replace(/^(types:[ \t]*\[.*?)[ \t]*\][ \t]*$/m, `$1, ${FACTS_TYPE}]`)
    : plan.replace(/^types:[ \t]*\n([ \t]*-[ \t]+)/m, (all, dash: string) => `${all.slice(0, all.length - dash.length)}${dash}${FACTS_TYPE}\n${dash}`);
  return parseDeclaredConceptTypes(next)?.length === types.length + 1 && parseDeclaredConceptTypes(next)!.includes(FACTS_TYPE) ? next : null;
}

if (import.meta.main) {
  const [root, flag] = process.argv.slice(2);
  if (!root || (flag !== undefined && flag !== '--write')) {
    console.error('usage: facts-by-subject.ts BUNDLE [--write]');
    process.exit(2);
  }
  const file = (id: string): string => join(root, `${id}.md`);
  const planned = existsSync(file('meta/extraction-plan')) ? readFileSync(file('meta/extraction-plan'), 'utf8') : '';
  const plan = withFactsType(planned);
  if (plan === null) {
    console.error('meta/extraction-plan.md declares no "types" that can be read here: add "facts" to them by hand');
    process.exit(1);
  }
  const folder = join(root, FACTS_PREFIX);
  const pages = !existsSync(folder) ? [] : readdirSync(folder).filter(name => name.endsWith('.md') && lstatSync(join(folder, name)).isFile())
    .map(name => ({ id: `${FACTS_PREFIX}/${name.slice(0, -3)}`, text: readFileSync(join(folder, name), 'utf8') }));
  const { writes, gone, kept, rows, double, unread } = bySubject(pages);
  console.log(`type facts: ${plan === planned ? 'declared already' : 'to be declared'}; ${rows} rows to ${writes.length} pages, ${double} said twice, ${unread} not readable; ` +
    `${gone.length} old pages go${kept.length ? `; with a person's own text, only the type changes: ${kept.join(', ')}` : ''}`);
  if (flag === '--write') {
    mkdirSync(folder, { recursive: true });
    // Every row is on its new page before the old one goes.
    for (const { id, text } of writes) writeFileSync(file(id), text);
    for (const id of gone) unlinkSync(file(id));
    if (plan !== planned) writeFileSync(file('meta/extraction-plan'), plan);
    console.log('written; look at it with git diff and commit it before the agent starts');
  } else console.log('nothing was changed: --write does it');
}
