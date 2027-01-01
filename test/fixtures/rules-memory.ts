/** A small memory of facts, events and rules for the tests of the `rules` option. Invented people and firms only. */
import { allFacts, factsPage, type Facts } from '../../extensions/bundle-memory/facts.js';
import { declaresType } from '../../extensions/bundle-memory/timeline-file.js';

export type Pages = Array<{ id: string; text: string }>;
const FACTS = '| subject | property | value | from | to | basis |\n| --- | --- | --- | --- | --- | --- |\n';
export const EVENTS = '| event | subject | object | amount | on | until | basis |\n| --- | --- | --- | --- | --- | --- | --- |\n';
const front = (type: string, title: string): string => `---\ntype: ${type}\ntitle: ${title}\ndescription: D.\n---\n`;
export const factsText = (facts: string[], events: string[]): string => `${front('facts', 'Main')}${FACTS}${facts.join('\n')}\n\n${EVENTS}${events.join('\n')}\n`;
export const rulesText = (title: string, rules: string): string => `${front('rules', title)}\`\`\`prolog\n${rules}\n\`\`\`\n`;
export const world = (events: string[], rules: string, facts: string[] = [], names = ''): Pages => [
  { id: 'notes/facts/main', text: factsText(facts, events) }, { id: 'notes/rules/main', text: rulesText('Main', rules) }, { id: 'notes/facts/names', text: `${front('facts', 'Names')}${names}` }];
export const memoryOf = (pages: Pages, zone = 'UTC'): Facts => allFacts(pages.filter(({ text }) => !declaresType(text, 'rules')).map(page => factsPage(page, zone)), zone, pages.filter(({ text }) => declaresType(text, 'rules')));
