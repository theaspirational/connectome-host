import {
  AutobiographicalStrategy,
  type AutobiographicalOptions,
  type ContextEntry,
  type ContextLogView,
  type ContextStrategy,
  type HotContextSettingsStatus,
  type HotContextSettingsUpdate,
  type MessageStoreView,
  type ReadinessState,
  type StoredMessage,
  type StrategyContext,
  type TokenBudget,
} from '@animalabs/context-manager';
import { isDeepStrictEqual } from 'node:util';
import type { AnsweredRequestReceipt } from '@animalabs/agent-framework';
import type { BundleMemoryCoordinator } from './coordinator.js';
import { softLimitUnder } from './context-limits.js';
import { WITH_SUMMARIES } from './recipe-checks.js';
import { estimateNativeRequestTokens } from './native-review.js';
import { BundleMemoryStrategy } from './strategy.js';
import type { StandingWindow } from './types.js';

/** The newest messages that stay word for word, as a share of the soft limit, where the recipe names none: the Host's own share. */
const RAW_SHARE = 0.4;
/** A Review starts at this share of them, so that it ends before the first of its messages is folded. */
const REVIEW_SHARE = 0.9;
/** The most of the room for messages that the agent itself may keep word for word. More leaves nothing to fold. */
const MOST_RAW_SHARE = 0.7;
/** The most that one message takes in the context, of the hard limit. A longer one is cut there; its Review and the history have it whole. */
const MESSAGE_SHARE = 0.1;
/** What a request for a summary may bring along of the summaries before it, and answer, of the hard limit. */
const RECALL_SHARE = 0.2, ANSWER_SHARE = 0.1;

type SelectOptions = Parameters<ContextStrategy['select']>[3];
type Request = Parameters<BundleMemoryStrategy['admitAssembledRequest']>[0];

/**
 * Bundle Memory together with the autobiographical strategy. The agent's context is its memory pack (DNA, then core), the summaries of
 * the older conversation in their levels, and the newest messages word for word. No timeline is written: the summaries hold that.
 *
 * Context-manager's strategy lays the context out and writes the summaries. Bundle Memory's own keeps the memory: it has a window that
 * the agent doesn't see, the messages from its anchor on that no Review has settled yet, and everything that it does by itself goes by
 * that window: when a Review starts, what it credits, when a message has to wait for one, and when a new core comes into force. A
 * Review is sent over the agent's own context while that holds the window whole, and over the window alone where it doesn't.
 */
export class BundleMemoryWithSummariesStrategy extends AutobiographicalStrategy {
  override readonly name: string = WITH_SUMMARIES;
  readonly ownsSystemPrompt = true;
  /** Read by agent-framework: a private round may be assembled though this strategy keeps receipts of its cached requests. */
  readonly assemblesPrivateRounds = true;
  readonly memory: BundleMemoryStrategy;
  noteAnsweredRequest?: (receipt: AnsweredRequestReceipt) => void;

  /** The messages kept word for word, as asked for. Undefined until the soft limit is known. */
  private tail: number | undefined;
  private readonly contexts = new WeakMap<StrategyContext, StrategyContext>();
  private latest: StrategyContext | null = null;
  /** What the request that went out last was laid out as. */
  private sent: readonly ContextEntry[] = [];
  /** The select of a Review's assembly that is running now. */
  private assembling: [MessageStoreView, ContextLogView, TokenBudget, SelectOptions] | null = null;
  private reviewSelectedLast = false;
  private draining = false;

  constructor(private readonly coordinator: BundleMemoryCoordinator, model: string, options: AutobiographicalOptions, ownRecentWindow: boolean, now?: () => number) {
    super(options);
    if (ownRecentWindow) this.tail = this.config.recentWindowTokens;
    coordinator.foldsIntoSummaries = true;
    this.memory = now ? new BundleMemoryStrategy(coordinator, model, now) : new BundleMemoryStrategy(coordinator, model);
    this.memory.beside = {
      shared: (rows, most) => this.sharedContext(rows, most),
      rawTokens: () => Math.floor(this.config.recentWindowTokens * REVIEW_SHARE),
    };
    if (this.memory.noteAnsweredRequest) this.noteAnsweredRequest = (receipt) => this.memory.noteAnsweredRequest!(receipt);
  }

  /** What agent-framework cuts a tool's result at. */
  override get maxMessageTokens(): number { return this.coordinator?.config.maxMessageTokens ?? 0; }

  /** A long message stays one, as with Bundle Memory alone: a Review reads and settles it as it is stored. */
  override chunkIngressMessage(): null { return null; }

  /** The base writes the note of a new topic under a system text of its own, and no request of this agent goes without its memory. */
  protected override prepareCompressionRequest(request: Parameters<AutobiographicalStrategy['prepareCompressionRequest']>[0]) {
    const pack = this.coordinator.pack(), { system } = request;
    return super.prepareCompressionRequest(typeof system === 'string' && !system.includes(pack.trim()) ? { ...request, system: `${pack}\n\n${system}` } : request);
  }

  /** The summaries are the agent's own, so they are written under its own system text. */
  private under(ctx: StrategyContext): StrategyContext {
    let own = this.contexts.get(ctx);
    if (!own) {
      own = Object.create(ctx, { systemPrompt: { get: () => this.coordinator.pack(), enumerable: true } }) as StrategyContext;
      this.contexts.set(ctx, own);
      this.contexts.set(own, own);
    }
    return own;
  }

  override async initialize(ctx: StrategyContext): Promise<void> {
    this.latest = ctx;
    this.sent = [];
    this.fitToLimits();
    await this.memory.initialize(ctx);
    this.coordinator.bindStandingWindow(() => this.standingWindow());
    // The memory's own window ends the topic first. The agent's context then gets a new head, with the note that the base writes.
    this.coordinator.endTopic = async ({ words }) => ({ ...await this.memory.endTopic({ ...(words !== undefined ? { words } : {}) }, false), resetsWindow: true });
    await super.initialize(this.under(ctx));
  }

  /** What follows from the two limits. Not again on a branch: the agent may have set its own share meanwhile. */
  private fitToLimits(): void {
    const { config, coordinator: { contextLimits: limits } } = this;
    if (!limits) return;
    this.tail ??= Math.round(limits.soft * RAW_SHARE);
    config.recentWindowTokens = this.tail;
    const most = (share: number, value: number | undefined) => Math.min(value || Infinity, Math.floor(limits.hard * share));
    config.maxMessageTokens = most(MESSAGE_SHARE, this.coordinator.config.maxMessageTokens);
    config.compressionRecallBudgetTokens = most(RECALL_SHARE, config.compressionRecallBudgetTokens ?? 100_000);
    config.compressionMaxTokens = most(ANSWER_SHARE, config.compressionMaxTokens ?? 16_000);
  }

  override detach(): void {
    this.memory.detach();
    this.latest = null;
    this.sent = [];
    super.detach();
  }

  override async onPresented(rows: readonly StoredMessage[], ctx: StrategyContext): Promise<void> {
    await super.onPresented(rows, this.under(ctx));
    for (const row of rows) await this.memory.onNewMessage(row, ctx);
  }

  override async onNewMessage(message: StoredMessage, ctx: StrategyContext): Promise<void> {
    await super.onNewMessage(message, this.under(ctx));
    await this.memory.onNewMessage(message, ctx);
  }

  override async onRetracted(...[rows, ctx, info]: Parameters<AutobiographicalStrategy['onRetracted']>): Promise<void> {
    await super.onRetracted(rows, this.under(ctx), info);
  }

  onCompressionHoldsReleased(ctx: StrategyContext): void {
    this.memory.onCompressionHoldsReleased(ctx);
  }

  protected override driveSpeculativeDrain(ctx: StrategyContext): void {
    this.draining = true; // it calls tick before it returns
    try {
      super.driveSpeculativeDrain(ctx);
    } finally {
      this.draining = false;
    }
  }

  override async tick(ctx: StrategyContext): Promise<void> {
    if (this.draining) return super.tick(this.under(ctx));
    this.latest = ctx;
    // Neither waits for the other: a Review and a summary are each one model call of their own.
    const ends = await Promise.allSettled([super.tick(this.under(ctx)), this.memory.tick(ctx)]);
    for (const end of ends) if (end.status === 'rejected') throw end.reason;
  }

  override checkReadiness(): ReadinessState {
    // A turn that waited for a Review and has it goes on: it waits for no summary.
    if (this.memory.heldTurnMayGo) return { ready: true };
    const summaries = super.checkReadiness(), review = this.memory.checkReadiness();
    if (review.ready) return summaries;
    if (summaries.ready) return { ...summaries, ...review };
    const work = [summaries.pendingWork, review.pendingWork].filter((one) => one !== undefined);
    return { ...summaries, description: `${review.description}; ${summaries.description}`,
      ...(work.length > 0 ? { pendingWork: Promise.all(work).then(() => undefined) } : {}) };
  }

  /**
   * The Host's soft limit is where older messages begin to be folded, and the hard one is what no request passes. Both count all of a
   * request, and this strategy's budget only the messages in it.
   */
  private within(budget: TokenBudget, opts: SelectOptions): [TokenBudget, SelectOptions] {
    const limits = this.coordinator.contextLimits;
    if (!limits) return [budget, opts];
    const requestOverhead = opts?.requestOverhead ?? { system: this.coordinator.pack(), tools: this.latest?.tools ?? [] };
    const beside = this.price({ system: requestOverhead.system, tools: requestOverhead.tools as Request['tools'], messages: [] });
    const room = Math.max(1, softLimitUnder(limits, budget.maxTokens) - beside);
    // A budget below the one in force is asked about before it is set.
    const live = this.coordinator.getConfiguredContextLimitTokens();
    const limit = live !== null && budget.maxTokens < live ? budget.maxTokens : Math.max(this.memory.streamWindowTokens ?? 0, budget.maxTokens);
    this.config.recentWindowTokens = Math.min(this.tail!, Math.floor(room * MOST_RAW_SHARE));
    this.config.overBudgetGraceRatio = Math.max(0, limit / room - 1);
    return [{ ...budget, maxTokens: room + budget.reserveForResponse }, { ...opts, requestOverhead, requestLimitTokens: limit }];
  }

  private price(request: Pick<Request, 'system' | 'tools' | 'messages'>, store = this.latest?.messageStore): number {
    return store ? estimateNativeRequestTokens(request, store) : 0;
  }

  private selectOwn(store: MessageStoreView, log: ContextLogView, budget: TokenBudget, opts: SelectOptions): ContextEntry[] {
    return super.select(store, log, ...this.within(budget, opts));
  }

  override select(store: MessageStoreView, log: ContextLogView, budget: TokenBudget, opts?: SelectOptions): ContextEntry[] {
    const committing = opts?.dryRun !== true;
    this.reviewSelectedLast = !committing && this.coordinator.currentReviewAssembly() !== null;
    if (this.reviewSelectedLast) {
      this.assembling = [store, log, budget, opts];
      try {
        return this.memory.select(store, log, budget, opts);
      } finally {
        this.assembling = null;
      }
    }
    // The memory's window moves here, a new core comes into force, and a turn that has to wait for a Review stops.
    if (committing) this.memory.select(store, log, budget, opts);
    const entries = this.selectOwn(store, log, budget, opts);
    if (committing) {
      this.sent = entries;
      const whole = wholeRows(store, entries);
      this.memory.noteFoldedRows(store.getAll().filter((m) => m.sequence >= this.memory.getAnchor() && !whole.has(m.id)).map((m) => m.id));
    }
    return entries;
  }

  private sharedContext(rows: readonly StoredMessage[], most: number): { entries: ContextEntry[]; leadTokens: number } | null {
    if (!this.assembling) return null;
    const [store] = this.assembling;
    let entries: ContextEntry[];
    try {
      entries = this.selectOwn(...this.assembling);
    } catch {
      return null; // the Review goes on over its window alone
    }
    const whole = wholeRows(store, entries);
    if (!rows.every((row) => whole.has(row.id))) return null;
    const inWindow = new Set(rows.map((row) => row.id));
    const tokens = (some: ContextEntry[]) => this.price({ messages: some.map(({ participant, content }) => ({ participant, content })) }, store);
    const lead = entries.filter((entry) => !(entry.sourceRelation === 'copy' && inWindow.has(entry.sourceMessageId!)));
    return tokens(entries) > most ? null : { entries, leadTokens: tokens(lead) };
  }

  /** For a fork of the agent: the messages that the last request held word for word to its end, and all that it held before them. */
  private standingWindow(): StandingWindow {
    const { messageStore: store, contextLog } = this.latest!, rows = store.getAll();
    const { beside } = this.memory.getStandingWindow();
    const from = (entries: readonly ContextEntry[]): StandingWindow | null => {
      const whole = wholeRows(store, entries);
      let at = entries.length;
      while (at > 0 && whole.get(entries[at - 1]!.sourceMessageId ?? '') === at - 1) at--;
      const first = rows.find((m) => m.id === entries[at]?.sourceMessageId);
      return first ? { anchor: first.sequence, opening: entries.slice(0, at), ...(beside !== undefined ? { beside } : {}) } : null;
    };
    const last = from(this.sent);
    if (last) return last;
    // Nothing was sent since the start, or what was is undone: as the next request would be.
    const entries = this.selectOwn(store, contextLog, { maxTokens: this.coordinator.getConfiguredContextLimitTokens() ?? 100_000,
      reserveForResponse: this.coordinator.recipeReplyTokens ?? 0 }, { dryRun: true });
    return from(entries) ?? { anchor: (rows.at(-1)?.sequence ?? -1) + 1, opening: entries, ...(beside !== undefined ? { beside } : {}) };
  }

  /** A turn waits for a Review by what the memory's window comes to, not by the context, which is folded to its limit. */
  admitAssembledRequest(request: Request, context?: { agentName: string }): ReturnType<BundleMemoryStrategy['admitAssembledRequest']> {
    const rows = this.latest!.messageStore.getAll().filter((m) => m.sequence >= this.memory.getAnchor());
    return this.memory.admitAssembledRequest({ ...request, messages: rows.map(({ participant, content }) => ({ participant, content })) }, context);
  }

  override reportRealInputTokens(...args: Parameters<AutobiographicalStrategy['reportRealInputTokens']>): void {
    super.reportRealInputTokens(...args);
    this.memory.reportRealInputTokens(args[0]);
  }

  override getLastSelectStats(): ReturnType<AutobiographicalStrategy['getLastSelectStats']> {
    return this.reviewSelectedLast ? null : super.getLastSelectStats();
  }

  override takeSelectionCause(): string | undefined {
    const moved = this.memory.takeSelectionCause();
    return super.takeSelectionCause() ?? moved;
  }

  override previewContext(...args: Parameters<AutobiographicalStrategy['previewContext']>): ReturnType<AutobiographicalStrategy['previewContext']> {
    const own = super.previewContext(...args);
    const memory = this.memory.previewContext(args[0], args[1], args[2]);
    return memory.fits ? own : { ...own, fits: false, exhausted: true };
  }

  override getHotContextSettings(): HotContextSettingsStatus {
    const { preparedWindowTokens: _own, ...own } = super.getHotContextSettings(), { prepared, preparedWindowTokens } = this.memory.getHotContextSettings();
    return { ...own, ...(this.tail !== undefined ? { tailTokens: this.tail } : {}), prepared, ...(preparedWindowTokens !== undefined ? { preparedWindowTokens } : {}) };
  }

  /** A smaller budget is in force at the next compile, which folds to it, so nothing is prepared for it here. */
  override updateHotContextSettings({ preparedWindowTokens, ...update }: HotContextSettingsUpdate): HotContextSettingsStatus {
    const { tailTokens } = update, limits = this.coordinator.contextLimits;
    if (tailTokens !== undefined && limits) {
      const most = Math.floor(limits.soft * MOST_RAW_SHARE);
      if (tailTokens > most) throw new Error(`tail_tokens can be ${most} at most: older messages are folded from ${limits.soft} tokens on, and the rest of that is for your memory, your tools and the summaries`);
    }
    if (preparedWindowTokens !== undefined) this.memory.updateHotContextSettings({ preparedWindowTokens });
    super.updateHotContextSettings(update);
    if (tailTokens !== undefined) this.tail = tailTokens;
    return this.getHotContextSettings();
  }

  get streamWindowTokens(): number | undefined { return this.memory.streamWindowTokens; }
  get contextBudgetMostTokens(): number | undefined { return this.memory.contextBudgetMostTokens; }

  // What the Host reads of Bundle Memory.
  getV1ReviewWait() { return this.memory.getV1ReviewWait(); }
  getV1IdleReviewStatus() { return this.memory.getV1IdleReviewStatus(); }
  getState() { return this.memory.getState(); }
  describeReviewWriteHold() { return this.memory.describeReviewWriteHold(); }
  reconcileReviewWriteHold(...args: Parameters<BundleMemoryStrategy['reconcileReviewWriteHold']>) { return this.memory.reconcileReviewWriteHold(...args); }
  triggerMemoryReview(...args: Parameters<BundleMemoryStrategy['triggerMemoryReview']>) { return this.memory.triggerMemoryReview(...args); }
}

/** The stored messages that a context holds as they are stored, each with the place of its entry. One held twice is in none. */
function wholeRows(store: MessageStoreView, entries: readonly ContextEntry[]): Map<string, number> {
  const stored = new Map(store.getAll().map((m) => [m.id, m]));
  const whole = new Map<string, number>(), twice = new Set<string>();
  entries.forEach((entry, at) => {
    const id = entry.sourceRelation === 'copy' ? entry.sourceMessageId : undefined;
    const row = id === undefined ? undefined : stored.get(id);
    if (!row || entry.participant !== row.participant || entry.content.length !== row.content.length ||
        !row.content.every((block, i) => entry.content[i] === block || isDeepStrictEqual(entry.content[i], block))) return;
    if (whole.has(row.id)) twice.add(row.id);
    whole.set(row.id, at);
  });
  for (const id of twice) whole.delete(id);
  return whole;
}
