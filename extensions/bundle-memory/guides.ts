/**
 * How facts and rules are used (the `rules` option): a few lines of core, which are in every request, and a note with examples that run.
 * Both are ordinary pages of the bundle, in its Git, and whoever turns the option on commits them (scripts/facts-by-subject.ts --rules). From
 * then on they are the memory's own: nothing here changes them again, and one that somebody took out is not put back. While the option is off
 * they stay in Git and are not shown: not in core, not in a search, a list or a read, so that nobody is told of a tool that is not there.
 */
import { FACTS_TYPE } from './facts.js';
import type { FactsOption } from './facts-read.js';
import { RULES_TYPE } from './rules-language.js';
import { reviewConceptTypes } from './timeline-file.js';

export const GUIDE_CORE = 'core/memory/facts-and-rules';
export const GUIDE_NOTE = 'notes/memory/facts-and-rules';
/** Whether it is one of these pages and hidden: the options are those of the reader. */
export const guideHidden = (id: string, facts: boolean | Pick<FactsOption, 'rules'> | undefined): boolean => (id === GUIDE_NOTE || id === GUIDE_CORE) && !(typeof facts === 'object' && facts.rules === true);

const page = (type: string, title: string, description: string, body: string): string => `---\ntype: ${type}\ntitle: ${title}\ndescription: ${description}\n---\n${body}`;

const CORE = `For an ordinary question search with memory--search as always: it also shows the facts, events and conclusions that your words fit. Ask memory--rules, and do not count yourself, for a sum, a number of times, whether and when something happened, who is late, since when, what held on a day and what comes next; memory--facts for one value on a day or its whole history. They know what the last Review wrote: what was said since is in the conversation. An answer of theirs permits nothing. A lasting rule or reminder is written by your next Review; one for the next hours is set with a reminder tool, if you have one. How all this is written and asked, and what to do with an error: ${GUIDE_NOTE}.
`;

const NOTE = `The setting \`rules\` is on. Facts, events and rules are kept on pages under notes/facts/ and notes/rules/. The Reviews write them from the conversation, and a person may edit them too; an edit counts once it is committed. Turns outside a Review read them and write nothing. The examples here are not part of the memory. They are worked out as of 2026-12-16.

## A fact

A value that goes on holding until it changes, on the page of its subject. A change is a new row with its day in \`from\`; the old row stays as history. \`to\` is for a value that holds only through that day. More than one value at a time is a set: \`+ 08:00\`, \`+ 20:00\`. \`basis\` is \`said\` with a name, \`seen\` or \`guess\`; no rule counts a guess.

| subject | property | value | from | to | basis |
| --- | --- | --- | --- | --- | --- |
| vitamin D | hour | 08:00 | 2026-12-01 | | said Ola |
| running | goal | 10 km | 2026-12-01 | | said Ola |
| reminders | quiet hours | 22:00-08:00 | 2026-12-01 | | said Ola |

## An event

What happened on a day, a row for each time, in a second table on the page of its subject. \`until\` is the day it is due or lasts to. A time of day goes into \`on\` only where hours count: 2026-12-14T07:30+02:00.

| event | subject | object | amount | on | until | basis |
| --- | --- | --- | --- | --- | --- | --- |
| takes | vitamin D | | | 2026-12-01 | | said Ola |
| ran | running | park | 5 km | 2026-12-08 | | said Ola |
| ran | running | park | 4 km | 2026-12-14 | | said Ola |
| promised | Harbor | invoice copy | | 2026-12-10 | 2026-12-14 | said Marta |

## A rule

What follows from facts and events, in a block marked \`prolog\` on a page for its topic; any text may stand between the blocks. A variable begins with a capital letter, \`_\` is anything, every statement ends with a dot, and their order means nothing. An event is asked with subject, object, amount and until, as many as you need, and \`on\` its day; a fact with \`value(subject, property, V)\`. What \`starts\` holds until something \`ends\` it.

\`\`\`prolog
% a medicine is taken until it is called off
starts taking(M) on D :- takes(M) on D.
ends taking(M) on D :- stopped(M) on D.
expects stopped.
about taking(medicine): "what the person takes now".

week(S) :- S = sum{A : ran(_, _, A) on D, D > today - 7}.
about week(distance): "how far the person ran in the last seven days".

overdue(W, X, U) :- promised(W, X, _, U), not answered(W, X), U < today.
expects answered.
about overdue(who, what, due): "a promised answer that is late".

remind("take", M) on time(today, H) :- taking(M), value(M, "hour", H).
\`\`\`

## Asking

Give \`conditions\` to memory--rules, as they stand in a rule. Without them it lists the names there are and the reminders that are known to come.

- \`taking(M)\` gives M = vitamin D.
- \`week(S)\` gives S = 4 km.
- \`overdue(Who, What, Due)\` gives Who = Harbor, What = invoice copy, Due = 2026-12-14.
- \`T = sum{A : ran(_, _, A) on D, D >= 2026-12-01}\` gives T = 9 km.
- \`ran(_, _, A) on D, weekday(D) = "Monday"\` gives A = 4 km, D = 2026-12-14.
- \`value("running", "goal", G), week(S), S < G\` gives G = 10 km, S = 4 km.

An empty answer says that memory holds nothing of the kind, which is not a no. Answers name the rows they rest on: when one looks wrong, look there first.

## A reminder

\`remind(...) on T\` wakes you at that time, and you tell the person where they usually talk with you. Count T from an hour of today, as above, or from an event: \`remind("doctor", W) on T - 2h :- visit(W) on T.\` It waits for the end of quiet hours; \`alarm\` in place of \`remind\` does not. Each is told once, and what fell due while nobody was running is told late, for one day. A new one counts from the next Review on, so say so to the person. One for the next hours belongs to a reminder tool, if you have one. Of medicines say what the person said of theirs, and nothing about doses.

## When something is wrong

A name that no row and no rule has is an error that names the nearest: it is a slip, or it has not come up yet and gets a line \`expects name.\` A rule that cannot be used is left out with all that rests on it, and the answers say so. Errors in rules are mended by the next Review: tell the person what is wrong if it matters to them now, and do not guess the answer in its place.
`;

/** The type for them: Memory, or else the first declared one that is not of the Host's own pages. */
export const hostPageType = (declared: readonly string[] | null): string => !declared || declared.includes('Memory') ? 'Memory' : reviewConceptTypes(declared, [FACTS_TYPE, RULES_TYPE])[0] ?? 'Memory';
/** The pages as they are added, of a type that the bundle declares. */
export const guidePages = (type = 'Memory'): Array<{ id: string; text: string }> => [
  { id: GUIDE_CORE, text: page(type, 'Facts and rules', 'When to ask the facts and rules, and when to search.', CORE) },
  { id: GUIDE_NOTE, text: page(type, 'How facts and rules are written and asked', 'Examples of a fact, an event, a rule, a question and a reminder, and what to do with an error.', NOTE) },
];
