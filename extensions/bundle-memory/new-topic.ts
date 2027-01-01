import type { Sequence, StoredMessage } from '@animalabs/context-manager';
import type { ReviewPrompts } from './review-prompts.js';

/**
 * `/newtopic`: the owner says that the topic of the conversation ends here. The old topic, through the row that is last at the command,
 * gets an ordinary Memory Review at once, and the next window opens after it, with the Timeline record of that Review and without the
 * last turns that a window otherwise keeps (BundleMemoryStrategy.endTopic).
 *
 * What was written after the command is stored at once, as the first row after the old topic, so it opens the new window word for word.
 * The Review reads it too, in its opening message, as it can say what to keep of the old topic.
 *
 * Where the Review fails nothing is cut: the window stays as it was, with those words in it, and the command can be given again. Until
 * somebody writes, the topic then ends before the words once more, so they need not be given twice.
 */

/** The topic that a Review ends (NativeReviewPassOptions.newTopic). */
export interface ReviewedTopic {
  words?: string;
  /** The record that an earlier Review of the same window left, which has opened no window yet. */
  earlier?: string;
}

/** What of the words a Review's opening message holds. The whole of them opens the next window. */
const MAX_REVIEW_WORDS = 2_000;

/** What a Review is told of the command that started it. `record`: it is asked for a Timeline record. */
export function newTopicLines(topic: ReviewedTopic, record: boolean, p: ReviewPrompts): string[] {
  const words = topic.words?.trim();
  return [
    p.text('newTopic', { record: !record ? '' : p.text('newTopicRecord') + (topic.earlier === undefined ? p.text('newTopicBefore') : '') }),
    ...(record && topic.earlier !== undefined ? [p.text('newTopicEarlier', { record: topic.earlier })] : []),
    // A cut never leaves half of a character.
    ...(words ? [p.text('newTopicWords', { words: words.length > MAX_REVIEW_WORDS
      ? `${words.slice(0, MAX_REVIEW_WORDS).replace(/[\uD800-\uDBFF]$/, '')} [...]` : words })] : []),
  ];
}

/** The row that `/newtopic` stores, context-manager's own as well as the Host's: where a new topic begins. */
const TOPIC_WORDS = '[Topic Transition]\n\n';
const topicText = (row: StoredMessage): string => {
  const first = row.content[0];
  return row.participant === 'Context Manager' && first?.type === 'text' ? first.text : '';
};
export const isTopicWords = (row: StoredMessage): boolean => topicText(row).startsWith(TOPIC_WORDS);
export const topicWordsOf = (row: StoredMessage): string => topicText(row).slice(TOPIC_WORDS.length);

/** Why no Review of the old topic began, by the code of its assessment; for a code without words here, the code. */
export function notStartedText(code: string | undefined): string {
  switch (code) {
    case undefined: return 'a Memory Review cannot start now';
    case 'timeline-context-missing': return 'the record of the stretch before this window is still missing, and the Host has to recover it first';
    case 'start-exceeds-ceiling': return 'the conversation is too long for one Memory Review';
    case 'not-eligible': return 'the last step of the conversation is not complete (a tool call without its result)';
    case 'shared-round-declined': return 'the framework did not let a Memory Review start now';
    default: return `a Memory Review cannot start now (${code})`;
  }
}

/** What the operator is told once the topic has ended. `opens`: what stands at the start of the next window. */
export function topicEndedLines(what: 'reviewed' | 'kept-turns' | 'nothing-new' | 'moved-on', opens: { record: boolean; words: boolean }, writes = ''): string[] {
  if (what === 'moved-on') return ['The old topic is in memory already, and the window has moved on from it.'];
  const start = [...(opens.record ? ['the Timeline record of the old topic'] : []), ...(opens.words ? ['your words'] : [])];
  return [
    what === 'reviewed' ? `The old topic is in memory${writes ? ` (${writes})` : ''}.`
      : what === 'kept-turns' ? 'The old topic was in memory already, so no Memory Review was needed.'
      : 'Nothing was said since the last topic ended, so there is nothing to write.',
    what === 'nothing-new' ? opens.words ? 'Your words are in the conversation.' : 'The next message goes on in the same new window.'
      : `The new window opens with the next message${start.length > 0 ? `: with ${start.join(' and ')}` : ''}, and without the last messages of the old topic.`,
  ];
}

/**
 * Said after a topic that could not be ended. `stored`: whether the words are in the conversation; null where there are none.
 * `unsettled`: the Review's writes may have arrived, and then the topic ends by itself.
 */
export function topicStaysLines(stored: boolean | null, unsettled = false): string[] {
  const again = `Run /newtopic again${stored ? ' (without your words: they open the new window then too)' : ''}, or just write on`;
  return [
    `Nothing is lost: the conversation goes on in the same window${stored === null ? '' : stored ? ', and your words are in it' : '. Your words were not stored'}.`,
    unsettled ? 'If the writes are found in the memory, the topic ends by itself and the next message opens the new window. If not, run /newtopic again.'
      : `${again}: a later Memory Review covers all of it.`,
  ];
}

/** Said where the window moved past the old topic as a recorded gap. */
export const topicGapLines = (): string[] => ['Nothing is lost: its messages stay in the history. The new window has begun after them, without a record of them.'];

/** Said where the conversation moved to another branch meanwhile. */
export const topicMovedLines = (words: boolean): string[] =>
  [`Nothing is lost${words ? ': your words stay on the branch where they were written' : ''}. Run /newtopic again on this branch to end its topic.`];

/** The state's `v1NewTopic`: the last row of a topic that `/newtopic` ended. */
export const validNewTopic = (value: unknown, currentSequence: Sequence): boolean =>
  value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= currentSequence);
