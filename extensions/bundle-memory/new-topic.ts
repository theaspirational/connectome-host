import type { Sequence } from '@animalabs/context-manager';
import type { ReviewPrompts } from './review-prompts.js';

/**
 * `/newtopic`: the owner says that the topic of the conversation ends here. The old topic gets an ordinary Memory Review at once, and
 * the next window opens after it, with the Timeline record of that Review and without the last turns that a window otherwise keeps
 * (BundleMemoryStrategy.endTopic).
 *
 * What was written after the command goes two ways. The Review reads it in its opening message, so it can say what to keep of the old
 * topic. And it is stored as the first row after the old topic, so it opens the new window word for word; where the Review fails, it
 * stays in the old window as any other message does.
 *
 * Where the Review fails nothing is cut: the window stays as it was, and the command can be given again.
 */

/** The topic that a Review ends (NativeReviewPassOptions.newTopic). */
export interface ReviewedTopic {
  words?: string;
}

/** What of the words a Review's opening message holds. The whole of them opens the next window. */
const MAX_REVIEW_WORDS = 2_000;

/** What a Review is told of the command that started it. `record`: it is asked for a Timeline record. */
export function newTopicLines(topic: ReviewedTopic, record: boolean, p: ReviewPrompts): string[] {
  const words = topic.words?.trim();
  return [
    p.text('newTopic', { record: record ? p.text('newTopicRecord') : '' }),
    ...(words ? [p.text('newTopicWords', { words: words.length > MAX_REVIEW_WORDS ? `${words.slice(0, MAX_REVIEW_WORDS)} [...]` : words })] : []),
  ];
}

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
export function topicEndedLines(what: 'reviewed' | 'kept-turns' | 'nothing-new', opens: { record: boolean; words: boolean }, writes = ''): string[] {
  const start = [...(opens.record ? ['the Timeline record of the old topic'] : []), ...(opens.words ? ['your words'] : [])];
  return [
    what === 'reviewed' ? `The old topic is in memory${writes ? ` (${writes})` : ''}.`
      : what === 'kept-turns' ? 'The old topic was in memory already, so no Memory Review was needed.'
      : 'Nothing was said since the last topic ended, so there is nothing to write.',
    what === 'nothing-new' ? opens.words ? 'Your words are in the conversation.' : 'The next message goes on in the same new window.'
      : `The new window opens with the next message${start.length > 0 ? `: with ${start.join(' and ')}` : ''}, and without the last messages of the old topic.`,
  ];
}

/** Said after a topic that could not be ended. `stored`: the words are in the conversation. */
export function topicStaysLines(words: boolean, stored: boolean): string[] {
  return [
    `Nothing is lost: the conversation goes on in the same window${words ? stored ? ', and your words are in it' : '. Your words were not stored' : ''}.`,
    `Run /newtopic again${words && stored ? ' without them' : ''}, or just write on: a later Memory Review covers all of it.`,
  ];
}

/** The state's `v1NewTopic`: the last row of a topic that `/newtopic` ended. */
export const validNewTopic = (value: unknown, currentSequence: Sequence): boolean =>
  value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= currentSequence);
