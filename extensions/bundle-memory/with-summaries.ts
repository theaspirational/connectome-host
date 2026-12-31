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

  private readonly ownRecentWindow: boolean;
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
    this.ownRecentWindow = ownRecentWindow;
    coordinator.foldsIntoSummaries = true;
    this.memory = now ? new BundleMemoryStrategy(coordinator, model, now) : new BundleMemoryStrategy(coordinator, model);
    this.memory.beside = {
      shared: (rows, most) => this.sharedContext(rows, most),
      rawTokens: () => Math.floor(this.config.recentWindowTokens * REVIEW_SHARE),
    };
    if (this.memory.noteAnsweredRequest) this.noteAnsweredRequest = (receipt) => this.memory.noteAnsweredRequest!(receipt);
  }

  /** What agent-framework cuts a tool's result at. A message in the context itself is never cut (register). */
  override get maxMessageTokens(): number { return this.coordinator?.config.maxMessageTokens ?? 0; }

  /** A long message stays one, as with Bundle Memory alone: a Review reads and settles it as it is stored. */
  override chunkIngressMessage(): null { return null; }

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
    const limits = this.coordinator.contextLimits;
    if (limits && !this.ownRecentWindow) this.config.recentWindowTokens = Math.round(limits.soft * RAW_SHARE);
    await this.memory.initialize(ctx);
    this.coordinator.bindStandingWindow(() => this.standingWindow());
    await super.initialize(this.under(ctx));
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
    const limit = Math.max(this.memory.streamWindowTokens ?? budget.maxTokens, budget.maxTokens);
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
    const store = this.latest!.messageStore;
    const whole = wholeRows(store, this.sent);
    let from = this.sent.length;
    while (from > 0 && whole.get(this.sent[from - 1]!.sourceMessageId ?? '') === from - 1) from--;
    const first = store.getAll().find((m) => m.id === this.sent[from]?.sourceMessageId);
    const { beside } = this.memory.getStandingWindow();
    return { anchor: first?.sequence ?? this.memory.getAnchor(), opening: this.sent.slice(0, first ? from : 0), ...(beside !== undefined ? { beside } : {}) };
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

  override updateHotContextSettings(update: HotContextSettingsUpdate): HotContextSettingsStatus {
    // Refused before anything of it is in force.
    if (update.preparedWindowTokens !== undefined) this.memory.updateHotContextSettings({ preparedWindowTokens: update.preparedWindowTokens });
    return super.updateHotContextSettings(update);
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
