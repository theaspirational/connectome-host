import type { ContextEntry, ContextLogView, MessageStoreView, Sequence, TokenBudget } from '@animalabs/context-manager';
import { PassthroughStrategy } from '@animalabs/agent-framework';

/** The window of the agent as it stands: where it begins, and the notes that open it. */
export interface StandingWindow {
  readonly anchor: Sequence;
  readonly opening: readonly ContextEntry[];
}

/**
 * The context of a short-lived fork that reads the agent's own conversation (`subconscious.reader: 'forks'`): the window the agent
 * had when it was forked, word for word, and what the fork adds. It keeps no state of its own and is bound to nothing of the memory,
 * so nothing it says or reads is reviewed. Where all of it does not fit, the oldest rows are left out, as in any passthrough fork.
 */
export class MemoryForkStrategy extends PassthroughStrategy {
  readonly ownsSystemPrompt = true;

  constructor(private readonly window: StandingWindow, readonly maxMessageTokens?: number) {
    super();
  }

  override select(store: MessageStoreView, log: ContextLogView, budget: TokenBudget, opts?: Parameters<PassthroughStrategy['select']>[3]): ContextEntry[] {
    const { anchor, opening } = this.window;
    const rows = store.getAll().filter(row => row.sequence >= anchor);
    const view: MessageStoreView = Object.create(store, { getAll: { value: () => rows } });
    // Three characters a token is the high end of what these notes take, which are plain text.
    const beside = opening.reduce((sum, { content }) => sum + content.reduce((n, block) => n + (block.type === 'text' ? Math.ceil(block.text.length / 3) : 0), 0), 0);
    const entries = super.select(view, log, { ...budget, maxTokens: budget.maxTokens - beside }, opts);
    return [...opening, ...entries].map((entry, index) => ({ ...entry, index }));
  }
}
