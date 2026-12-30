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

/** From this share of the room the older messages are summarized. */
const START = 0.8;
/** What a fork may add to the window it was born with before that. */
export const FORK_OWN_WORK_TOKENS = 40_000;
/** What may still come in while a summary is written (CompactingStrategy's reserveTokens). */
const RESERVE_TOKENS = 16_384;
/** The largest prompt sent to a model whose window isn't known for sure, unless the agent's own is larger. */
const UNKNOWN_WINDOW_TOKENS = 190_000;

/** The sizes of a stream's messages, in tokens, that its compaction goes by (streamRoom). */
export interface StreamRoom {
  /** The room of the agent it works beside: the context the recipe gives it, less its reply. */
  own: number;
  /** What the model can take of it. */
  most: number;
  /** What a request holds besides the messages: the system text, the tools and the reserve for the reply. */
  beside: number;
}

/**
 * The room for a stream beside an agent whose own room for messages is `own`. The agent's room is the measure, and the window of the
 * stream's model only bounds it.
 */
export function streamRoom(of: { own: number; beside: number; window?: number; windowIsSure?: boolean }): StreamRoom {
  const known = (of.window ?? Infinity) - of.beside;
  const most = of.window !== undefined && of.windowIsSure === true ? known : Math.min(known, Math.max(UNKNOWN_WINDOW_TOKENS - of.beside, of.own));
  return { own: Math.floor(of.own), most: Math.max(1, Math.floor(most)), beside: Math.ceil(of.beside) };
}

/** The size at which a stream begins to compact: `born` is what a fork came with, until its first summary. */
export function compactsAt({ own, most }: Omit<StreamRoom, 'beside'>, born = 0): number {
  const usual = own * START;
  return Math.floor(Math.min(born > 0 ? Math.max(usual, born + FORK_OWN_WORK_TOKENS) : usual, most - Math.min(RESERVE_TOKENS, most / 2)));
}

const whole = WindowedPassthroughStrategy.prototype as unknown as { cappedContent(msg: StoredMessage): StoredMessage['content'] };
const resultText = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((part: { text?: unknown }) => typeof part?.text === 'string' ? part.text : '').join('') : '';

export interface StreamCompactionOptions extends StreamRoom {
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
   * A fork that begins with its agent's window: the first summary waits until it has done some work of its own, since until then its
   * requests begin as the agent's do and read the provider's cache.
   */
  fork?: boolean;
  /** Where a fork that shares its agent's record starts, and the notes that stand before the agent's window. */
  start?: { anchor: Sequence; opening: readonly ContextEntry[] };
}

/**
 * The compaction of a stream that works beside an agent with a memory of its own (a subagent, a fork, a reader fork): one summary of
 * its older messages, and the newest as they are. Its state is its own, so a resume finds the summary again.
 */
export class StreamCompaction extends CompactingStrategy {
  /** Read by agent-framework: a compile refused while this compacts waits for it, since such a stream has no other place to wait. */
  readonly compileWaitsForCompaction = true;
  private readonly room: StreamRoom;
  private readonly task: string;
  /** The row that gave a fork its task, a tool's result: the first one that holds it. */
  private given: MessageId | undefined;
  private readonly start: StreamCompactionOptions['start'];
  /** The messages a fork came with. Undefined until its first compile, and 0 for any other stream. */
  private born: number | undefined;

  constructor({ own, most, beside, task, ending, fork, start, isAlso, ...options }: StreamCompactionOptions) {
    super({
      ...options,
      reserveTokens: RESERVE_TOKENS,
      backgroundFraction: 1, // where it begins is the budget each compile is given, below
      summaryContextLabel: `You are at work on a task that was given to you. It reads, word for word:\n\n${task}\n\n${ending ? `${ending} ` : ''}What do you remember from before now?`,
    });
    this.room = { own, most, beside };
    this.task = task.trim();
    this.start = start;
    this.born = fork ? undefined : 0;
    if (isAlso) {
      // The base class knows one name for the stream's own rows.
      const names = this as unknown as { isAgent(message: { participant: string }): boolean }, known = names.isAgent.bind(this);
      names.isAgent = message => known(message) || isAlso(message.participant);
    }
  }

  override async initialize(ctx: StrategyContext): Promise<void> {
    await super.initialize(ctx);
    if (this.start && this.getAnchor() === 0) this.setAnchor(this.start.anchor);
  }

  /** Read by agent-framework: a running stream whose next request would come to more goes through a compile first, which compacts. */
  get streamWindowTokens(): number {
    return this.compactsNowAt(this.room.own) + this.room.beside;
  }

  private compactsNowAt(unmeasured = 0): number {
    return compactsAt(this.room, this.getSummary() === undefined ? this.born ?? unmeasured : 0);
  }

  /** The result that gave a fork its task is never among those left out. */
  protected override cappedContent(msg: StoredMessage): StoredMessage['content'] {
    return msg.id === this.given ? whole.cappedContent.call(this, msg) : super.cappedContent(msg);
  }

  override select(store: MessageStoreView, log: ContextLogView, budget: TokenBudget, opts?: Parameters<CompactingStrategy['select']>[3]): ContextEntry[] {
    const opening = this.start?.opening ?? [];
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
    return opening.length > 0 ? [...opening, ...entries] : entries;
  }
}
