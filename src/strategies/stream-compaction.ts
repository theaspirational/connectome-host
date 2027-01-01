import {
  CompactingStrategy,
  WindowedPassthroughStrategy,
  type ContextEntry,
  type ContextLogView,
  type MessageId,
  type MessageStoreView,
  type Sequence,
  type StoredMessage,
  type StrategyContext,
  type TokenBudget,
} from '@animalabs/context-manager';

/** What is left free under a ceiling: a compile over it waits for the summary (CompactingStrategy's reserveTokens). */
const RESERVE_TOKENS = 4_096;

/** How long a compile waits for a summary before the older messages are left out without one. */
const SUMMARY_WAIT_MS = 600_000;

/** The sizes of a stream's messages, in tokens, that its compaction goes by. */
export interface StreamLimits {
  /** From here on the older messages are summarized. */
  start: number;
  /** Just under the agent's hard limit: the most a stream comes to. */
  ceiling: number;
  /** What a request holds besides the messages: the system text, the tools and the reserve for the reply. */
  beside: number;
}

/**
 * The limits of a stream beside an agent with the context limits `soft` and `hard` (context-limits.ts), of which both count what a
 * request holds beside its messages, as the agent's own do. The soft one is of a request without its reply, the hard one with it.
 * Where the hard limit is so small that the system text, the tools and the reply (`beside`) take nearly all of it, a quarter of it is
 * left for messages all the same. The window of the stream's model, where it is known, lowers them, and nothing goes past it.
 */
export function streamLimits(of: { soft: number; hard: number; reply: number; beside: number; window?: number }): StreamLimits {
  const room = Math.max(2, Math.floor(Math.min(Math.max(of.hard - of.beside, of.hard / 4), (of.window ?? Infinity) - of.beside)));
  const ceiling = room - Math.min(RESERVE_TOKENS, Math.floor(room / 2));
  return { start: Math.max(1, Math.min(Math.floor(of.soft - (of.beside - of.reply)), ceiling)), ceiling, beside: Math.ceil(of.beside) };
}

/**
 * Where a stream begins to compact. `born` is what a fork came with. One that has less than a quarter of the soft limit left would lose
 * the prefix it shares with its agent, and the provider's cache of it, as soon as it works, so it goes on to the ceiling.
 */
export function compactsAt({ start, ceiling }: Pick<StreamLimits, 'start' | 'ceiling'>, born = 0): number {
  return born > (start * 3) / 4 ? ceiling : start;
}

const whole = WindowedPassthroughStrategy.prototype as unknown as { cappedContent(msg: StoredMessage): StoredMessage['content'] };
const resultText = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((part: { text?: unknown }) => typeof part?.text === 'string' ? part.text : '').join('') : '';

export interface StreamCompactionOptions extends StreamLimits {
  compressionModel: string;
  maxMessageTokens?: number;
  /** The stream's own name in its rows. */
  summaryParticipant: string;
  /** Another name that rows of its own are stored under. */
  isAlso?: (participant: string) => boolean;
  /** What it was started to do. It stays word for word: before every summary, whatever the summary kept of it, and in the message that
   *  gave it, a fork's tool result, where the older results are left out to make room. */
  task: string;
  /** Said after the task wherever a summary follows it: how it ends. */
  ending?: string;
  /**
   * A fork that begins with its agent's window: its first summary may wait (compactsAt), since until then its requests begin as the
   * agent's do and read the provider's cache.
   */
  fork?: boolean;
  /** Where a fork that shares its agent's record starts, and the notes that stand before the agent's window. */
  from?: { anchor: Sequence; opening: readonly ContextEntry[] };
}

/**
 * The compaction of a stream that works beside an agent with a memory of its own (a subagent, a fork, a reader fork): one summary of
 * its older messages, and the newest as they are. Its state is its own, so a resume finds the summary again.
 */
export class StreamCompaction extends CompactingStrategy {
  /** Read by agent-framework: a compile refused while this compacts waits for it, since such a stream has no other place to wait. */
  readonly compileWaitsForCompaction = true;
  private readonly limits: StreamLimits;
  private readonly task: string;
  /** The row that gave a fork its task, a tool's result: the first one that holds it. */
  private given: MessageId | undefined;
  private readonly from: StreamCompactionOptions['from'];
  /** The messages a fork came with. Undefined until its first compile, and 0 for any other stream. */
  private born: number | undefined;

  constructor({ start, ceiling, beside, task, ending, fork, from, isAlso, ...options }: StreamCompactionOptions) {
    super({
      ...options,
      reserveTokens: RESERVE_TOKENS,
      backgroundFraction: 1, // where it begins is the budget each compile is given, below
      readinessTimeoutMs: SUMMARY_WAIT_MS,
      summaryContextLabel: `You are at work on a task that was given to you. It reads, word for word:\n\n${task}\n\n${ending ? `${ending} ` : ''}What do you remember from before now?`,
    });
    this.limits = { start, ceiling, beside };
    this.task = task.trim();
    this.from = from;
    this.born = fork ? undefined : 0;
    if (isAlso) {
      // The base class knows one name for the stream's own rows.
      const names = this as unknown as { isAgent(message: { participant: string }): boolean }, known = names.isAgent.bind(this);
      names.isAgent = message => known(message) || isAlso(message.participant);
    }
  }

  override async initialize(ctx: StrategyContext): Promise<void> {
    await super.initialize(ctx);
    if (this.from && this.getAnchor() === 0) this.setAnchor(this.from.anchor);
  }

  /** Read by agent-framework: a running stream whose next request would come to more goes through a compile first, which compacts. */
  get streamWindowTokens(): number {
    return this.compactsNowAt() + this.limits.beside;
  }

  private compactsNowAt(): number {
    return compactsAt(this.limits, this.getSummary() === undefined ? this.born : 0);
  }

  /** The result that gave a fork its task is never among those left out. */
  protected override cappedContent(msg: StoredMessage): StoredMessage['content'] {
    return msg.id === this.given ? whole.cappedContent.call(this, msg) : super.cappedContent(msg);
  }

  override select(store: MessageStoreView, log: ContextLogView, budget: TokenBudget, opts?: Parameters<CompactingStrategy['select']>[3]): ContextEntry[] {
    const opening = this.from?.opening ?? [];
    this.given ??= this.task === '' ? undefined : store.getAll()
      .find(({ content }) => content.some(block => block.type === 'tool_result' && resultText(block.content).includes(this.task)))?.id;
    const size = (entries: readonly ContextEntry[]) =>
      entries.reduce((sum, { content }) => sum + store.estimateTokens({ content } as unknown as StoredMessage), 0);
    const beside = size(opening);
    if (this.born === undefined && !opts?.dryRun) {
      this.born = beside + size(super.select(store, log, { maxTokens: Number.MAX_SAFE_INTEGER, reserveForResponse: 0 }, { dryRun: true }));
    }
    const at = this.compactsNowAt() - beside;
    // A copy for a fork of this one is asked for with all the room there is, and compacts by itself.
    const room = Math.max(1, at + Math.min(RESERVE_TOKENS, at), opts?.dryRun ? budget.maxTokens - budget.reserveForResponse : 0);
    const entries = super.select(store, log, { ...budget, maxTokens: room + budget.reserveForResponse }, opts);
    // A window starts at the call where it would start at its result, and the opening may have that call already.
    const held = new Set(opening.flatMap(({ sourceMessageId }) => sourceMessageId ?? []));
    return opening.length > 0 ? [...opening, ...entries.filter(({ sourceMessageId }) => sourceMessageId === undefined || !held.has(sourceMessageId))] : entries;
  }
}
