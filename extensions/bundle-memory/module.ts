import type {
  AgentFramework,
  AgentRecord,
  EventResponse,
  Module,
  ModuleContext,
  ModuleContextInjection,
  ProcessEvent,
  ProcessState,
  ToolCall,
  ToolDefinition,
  ToolResult,
} from '@animalabs/agent-framework';
import { coverTest } from '@animalabs/agent-framework';
import type { BundleMemoryCoordinator, PackKind } from './coordinator.js';
import type { PrivateMainRoundOpener } from './native-review.js';
import type { ReviewMemory } from './okfy.js';
import { MemoryToolsModule, type MemoryReads } from './memory-tools.js';
import { V1_TIMELINE_TOOL_NAME, readV1Timeline } from './timeline-read.js';
import { V1_HANDOFF_WAKE_EVENT, handoffWakeMessage } from './handoff-wake.js';
import { MainReads } from './main-reads.js';
import { REMINDER_EVENT, REMINDER_KIND, RuleReminders } from './reminders.js';
import { editsListed, INCOMING_EVENTS, MEMORY_NOTE_EVENT, MEMORY_NOTE_KIND, MEMORY_UNCOMMITTED_KIND, uncommittedEdits, waits } from './memory-edits.js';
import { CONTEXT_BUDGET_EVENT, CONTEXT_BUDGET_KIND, budgetTooLargeNote } from './own-budget.js';
import { detectPrivateTailCompactor, type PrivateTailCompactor } from './review-compaction.js';

/** The agents that go on from another one's thoughts, by their kind in the framework's registry; a worker starts on its own. */
const FORK_KINDS: ReadonlySet<string> = new Set(['task-fork', 'conversation-fork', 'subconscious-fork']);

/** Whether `agentName` has a turn alive. Another agent's turn, a subagent at work for hours, holds up nothing of this one's memory. */
/** How many of the last messages are looked through for that of a reminder. */
const MAX_ROWS_SEARCHED = 400;
function turnAlive(status: { activeTurns: number; activeTurnAgents?: readonly string[] }, agentName: string): boolean {
  return Array.isArray(status.activeTurnAgents) ? status.activeTurnAgents.includes(agentName) : status.activeTurns > 0;
}

/** The AF companion seam, when this AF has it. */
function privateMainRoundOpenerOf(fw: AgentFramework, agentName: string): { openPrivateMainRound?: PrivateMainRoundOpener } {
  const open = (fw as Partial<AgentFramework>).openPrivateMainRound;
  // Options only when asked for: an ordinary (non-hold) opening calls AF exactly as before.
  return typeof open === 'function'
    ? { openPrivateMainRound: (options) => (options ? open.call(fw, agentName, options) : open.call(fw, agentName)) }
    : {};
}

/**
 * BundleMemoryModule — verifies and injects protected DNA and active `gen.N`
 * `core/` into the effective system prompt via `gatherContext()`.
 *
 * Ordering invariant:
 *   1. The verified `dna/` bodies are injected FIRST, in manifest order, where the bundle has any.
 *      The recipe contributes no `systemPrompt` text.
 *   2. Active `gen.N` `core/` is injected AFTER DNA, under the text that the recipe or the Host has for it (prompts.corePreamble).
 *
 * Fail-closed invariant:
 *   If verified DNA cannot be loaded, this module notifies the configured
 *   service channel (`notifyOps`) and marks DNA unverified on the shared
 *   coordinator; `BundleMemoryStrategy.select()` then fails closed and blocks
 *   ordinary inference before any provider call is made.
 *
 * Tooling posture:
 *   Exposes no tools. The reads of notes/ and, with
 *   nativeReview.v1TimelineTool, of the agent's own timeline are a module of
 *   their own (memory-tools.ts), which this one adds. A conversation from
 *   before that has calls of bundle-memory--timeline, and an agent may repeat
 *   one: it is answered here as before. The private review client is not an
 *   AF tool route.
 */
export class BundleMemoryModule implements Module {
  readonly name = 'bundle-memory';
  readonly contextTimeoutMs = 5000;

  private ctx: ModuleContext | null = null;
  private framework: AgentFramework | null = null;
  /**
   * endHeldTurn: AF's account of the hold of an `abortInference` call whose outcome is not known (the call
   * threw, or it answered that it stopped a turn while that hold still stood). Kept for the module's life:
   * the runtime hooks are bound anew at every turn start and context preview (gatherContext), and this record
   * must outlive that. Cleared when the module stops.
   */
  /** The installed packages' fold of a private tail; undefined until asked for. */
  private tailCompactor: PrivateTailCompactor | null | undefined;
  private unsettledEnd: { isSameHold(): boolean } | null = null;
  /** What the agent is told about its context budget at the next CONTEXT_BUDGET_EVENT, and whether a request was refused as too long meanwhile. */
  private budgetNotes: string[] = [];
  private requestTooLong = false;
  /** What the agent was told of its memory in this conversation (memory-edits.ts), by key; read from the conversation once per bundle. */
  private toldNotes: { root: string; about: Map<string, number> } | undefined;
  /** The pages of the last notice to the operator. */
  private editsTold: ReadonlySet<string> = new Set();
  private endTraces: (() => void) | undefined;
  private reminders: RuleReminders | undefined;

  constructor(
    private readonly coordinator: BundleMemoryCoordinator,
    private readonly openReview?: () => Promise<ReviewMemory>,
    /** The agent's memory tools (memory-tools.ts), known once the Host has isolated them. */
    private readonly memoryReads?: () => MemoryReads | undefined,
    /** The agent this memory belongs to, by its registered name. Without it every caller is taken for that agent. */
    private readonly owner?: string,
  ) {
    coordinator.packKindOf = (agentName) => this.packKindOf(agentName);
    coordinator.askNotes = () => this.askNoteEvent();
  }

  /**
   * How `agentName` has the memory. The one it belongs to (`own`) is bound to the coordinator: its conversation is reviewed and its
   * requests carry this window's pack exactly. A fork of it (`fork`), at any depth, is told the same pack and only reads: it goes on
   * with the thoughts of an agent that has those rules. Any other agent of the Host (`none`) works by the prompt it was given.
   * `unknown` has no record there, itself or an agent it is a fork of.
   */
  private packKindOf(agentName: string): PackKind {
    if (this.owner === undefined || agentName === this.owner) return 'own';
    const seen = new Set<string>();
    for (let at: string | undefined = agentName; at !== undefined && !seen.has(at);) {
      seen.add(at);
      const record: AgentRecord | null = this.framework?.getAgentRecord?.(at) ?? null;
      if (!record) return 'unknown';
      if (!FORK_KINDS.has(record.kind)) return 'none';
      at = record.inherit?.from ?? record.relationships.spawnedBy;
      if (at === this.owner) return 'fork';
    }
    return 'none';
  }

  private bindCoordinator(agentName: string): void {
    const fw = this.framework;
    const notify = (kind: string, name: string, message: string, data?: Record<string, unknown>) => {
      if (this.framework?.notifyOps) {
        this.framework.notifyOps(kind, name, message, data);
      } else {
        this.ctx?.notifyOps?.(kind, name, message, data);
      }
    };
    if (!fw) {
      this.coordinator.bindRuntime(agentName, notify);
      return;
    }
    this.coordinator.bindRuntime(agentName, notify, {
      isHostQuiesced: () => {
        try {
          return fw.getHostModeStatus().quiesced === true;
        } catch {
          return true;
        }
      },
      isTurnActiveOrParked: () => {
        try {
          const status = fw.getHostModeStatus();
          return turnAlive(status, agentName) || status.parkedAdmissions > 0;
        } catch {
          return true;
        }
      },
      isWakeWaiting: () => {
        try {
          const status = fw.getHostModeStatus();
          return status.quiesced === true || turnAlive(status, agentName) || status.parkedAdmissions > 0 || status.gatedRequests > 0;
        } catch {
          return true;
        }
      },
      askHandoffWake: (through: number) => {
        try {
          // The module's own context: the event comes back to onProcess below, in the framework's order.
          if (!this.ctx) return false;
          this.ctx.pushEvent({ type: V1_HANDOFF_WAKE_EVENT, agentName, through } as unknown as ProcessEvent);
          return true;
        } catch {
          return false;
        }
      },
      wakeStoredMessage: (id: string) => fw.wakeForStoredMessage?.(agentName, id) === true,
      heldTurn: () => {
        try {
          if (typeof fw.getBudgetHoldWitness !== 'function') return { kind: 'unknown' };
          const witness = fw.getBudgetHoldWitness(agentName);
          if (!witness) return { kind: 'none' };
          // Positive evidence only: AF fills this list for an initial ordinary start refused at the
          // admission. Absent or null, or any own row, is no account that the turn sent nothing.
          if (!Array.isArray(witness.initialAssembledWakeRows) || witness.continuedOwnRows.length > 0) return { kind: 'other' };
          return { kind: 'initial', same: () => { try { return witness.isSameHold(); } catch { return false; } },
            rows: [...new Set(witness.initialAssembledWakeRows.flatMap((wake) => [...wake.readRows, ...wake.batchLineRows]))] };
        } catch {
          return { kind: 'unknown' };
        }
      },
      unreadMessages: () => {
        const agent = fw.getAgent(agentName);
        if (!agent) return null;
        const cover = coverTest(agent.getAnsweredWatermark(), agent.getContextManager());
        return (message) => cover(message) === 'not-covered';
      },
      endHeldTurn: (reason: string) => {
        try {
          if (typeof fw.abortInference !== 'function' || typeof fw.getBudgetHoldWitness !== 'function') return false;
          // Only a turn that waits is ever ended. With a turn alive (running, in its hooks or compile, on
          // its way to its start) or parked on admission, nothing is stopped and nothing was tried.
          const status = fw.getHostModeStatus();
          if (turnAlive(status, agentName) || status.parkedAdmissions !== 0) return false;
          // The turn to end is the one AF keeps in a budget hold, by AF's own account of that hold. Without
          // that account nothing is stopped: `abortInference` also ends a continuation or a retry that
          // waits elsewhere.
          const before = fw.getBudgetHoldWitness(agentName);
          if (!before) return false;
          if (this.unsettledEnd) {
            // After a call with an unknown outcome, another call is made only for the same hold. Where AF
            // cannot say whether it still stands, nothing more is stopped in this process. A hold that is
            // gone leaves nothing unsettled: the hold that stands now is looked at as any other.
            let same: boolean | null;
            try {
              same = this.unsettledEnd.isSameHold() === true;
            } catch {
              same = null;
            }
            if (same === null) return false;
            if (!same) this.unsettledEnd = null;
          }
          let stopped: boolean;
          try {
            stopped = fw.abortInference(agentName, reason) === true;
          } catch {
            this.unsettledEnd = before;
            return false;
          }
          // AF stopped nothing: a known outcome, and nothing changed.
          if (!stopped) return false;
          // The hold that was looked at must be gone: one that still stands is not an ended turn. A hold
          // that began meanwhile (new input) is another one.
          let gone: boolean;
          try {
            gone = before.isSameHold() !== true;
          } catch {
            gone = false;
          }
          this.unsettledEnd = gone ? null : before;
          return gone;
        } catch {
          return false;
        }
      },
      getUsableBudgetTokens: () => {
        try {
          const agent = fw.getAgent(agentName) ?? (this.owner === undefined ? fw.getAllAgents?.()?.[0] : null) ?? null;
          if (!agent) return null;
          const budget = agent.contextBudgetTokens;
          if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) {
            return null;
          }
          const reserve = typeof agent.maxTokens === 'number' && Number.isFinite(agent.maxTokens) && agent.maxTokens >= 0
            ? agent.maxTokens
            : 0;
          return Math.max(0, budget - reserve);
        } catch {
          return null;
        }
      },
      getOwnContextBudgetTokens: () => this.ownBudget(agentName),
      giveUpOwnContextBudget: (note) => {
        if (!this.resetBudget(agentName)) return false;
        this.budgetNotes.push(note);
        this.askBudgetEvent();
        return true;
      },
      getConfiguredContextLimitTokens: () => {
        try {
          const agent = fw.getAgent(agentName) ?? (this.owner === undefined ? fw.getAllAgents?.()?.[0] : null) ?? null;
          const budget = agent?.contextBudgetTokens;
          return typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? budget : null;
        } catch {
          return null;
        }
      },
      // Native Review prototype only: the shared private main-round opener
      // (AF companion seam). Without it the pass declines; the preview plus
      // auxiliary complete() stand-in is retired.
      ...(this.coordinator.config.nativeReview.enabled ? privateMainRoundOpenerOf(fw, agentName) : {}),
      // nativeReview.compaction: only where the installed framework and context manager can fold a tail.
      ...(this.coordinator.config.nativeReview.compaction ? { privateTailCompactor: this.privateTailCompactor() } : {}),
    });
  }

  /** Detected once. Packages that cannot fold are said once in the log: a Review then ends where its ceiling is reached. */
  private privateTailCompactor(): PrivateTailCompactor | null {
    if (this.tailCompactor === undefined) {
      this.tailCompactor = detectPrivateTailCompactor();
      if (!this.tailCompactor) {
        console.warn('[bundle-memory] the installed agent-framework and context-manager cannot compact a Memory Review: ' +
          'a Review that fills its ceiling ends without writing. Install versions that have compactPrivateTail and compactTranscript.');
      }
    }
    return this.tailCompactor;
  }

  /** The `rules` option: the clock of the reminders, over the facts of the bundle in use. */
  private openReminders(): RuleReminders | undefined {
    const { facts } = this.coordinator;
    if (!facts?.rules) return undefined;
    let reads: { root: string; main: MainReads } | undefined;
    return new RuleReminders({
      root: () => this.coordinator.config.bundlePath,
      facts: (known) => {
        const root = this.coordinator.config.bundlePath;
        if (reads?.root !== root) reads = { root, main: new MainReads(root, this.coordinator.facts) };
        return reads.main.factsNow(known);
      },
      // As the framework's own reminders: wake rules for the source "heartbeat" are for these too, and an agent that sleeps is woken.
      ask: (again) => { this.ctx?.pushEvent({ type: REMINDER_EVENT, again, source: 'heartbeat', metadata: { source: 'reminder', serverId: 'heartbeat' } } as unknown as ProcessEvent); },
      message: (id) => this.reminderMessage(id),
      idle: () => {
        try {
          const status = this.framework?.getHostModeStatus();
          return status !== undefined && status.quiesced !== true && !turnAlive(status, this.coordinator.getAgentName()) && status.parkedAdmissions === 0 && status.gatedRequests === 0;
        } catch {
          return false;
        }
      },
      now: Date.now,
    });
  }

  /** Whether a request carried the stored message of a reminder, by AF's account of what the agent answered. */
  private reminderMessage(id: string): 'read' | 'unread' | 'none' | 'unknown' {
    try {
      const agent = this.framework?.getAgent(this.coordinator.getAgentName());
      const manager = agent?.getContextManager();
      if (!agent || !manager) return 'unknown';
      const count = manager.getMessageCount();
      const near = Math.max(0, count - MAX_ROWS_SEARCHED);
      const rows = manager.getMessageWindow(near, count - near, { resolveBlobs: false }).messages;
      const row = rows.filter(({ metadata }) => (metadata as { reminder?: unknown } | undefined)?.reminder === id).at(-1);
      if (!row) return 'none';
      const mark = agent.getAnsweredWatermark();
      const is = mark ? coverTest(mark, manager)(row) : undefined;
      if (is === 'covered') return 'read';
      if (is === 'not-covered') return 'unread';
      // After a restart AF may know of no answer. An answer right behind the message may be that of a turn which ran when it was stored and never saw
      // it; one that comes after something else was given with it. Told twice is better than never, and the agent sees that it has told it.
      const after = rows.slice(rows.indexOf(row) + 1);
      const other = after.findIndex(({ participant }) => participant !== agent.name);
      if (other >= 0 && after.slice(other).some(({ participant }) => participant === agent.name)) return 'read';
      return mark && after.length ? 'unknown' : 'unread';
    } catch {
      return 'unknown';
    }
  }

  /** REMINDER_EVENT: one message with all that is due, and one turn for it; or the turn alone, for a message that is stored and was not read. */
  private tellReminders(again: boolean): EventResponse {
    const turn = { requestInference: [this.coordinator.getAgentName()] };
    const due = this.reminders?.take();
    if (!due) return again && this.reminders?.unread() ? turn : {};
    const p = this.coordinator.reviewPrompts;
    const told = [...(due.due ? [p.text('reminderNow', { due: due.due })] : []), ...(due.late ? [p.text('reminderLate', { due: due.late })] : [])].join('\n');
    const text = [...(told ? [p.text('reminder', { due: told, timeZone: due.zone })] : []), ...(due.broken ? [p.text('reminderBroken', { rules: due.broken })] : [])].join('\n\n');
    return { addMessages: [{ participant: 'user', content: [{ type: 'text', text }], metadata: { system: true, kind: REMINDER_KIND, reminder: due.id } }], ...turn };
  }

  /** The framework this module was given, until it stops (the Memory Review hold routes read the agents through it). */
  get currentFramework(): AgentFramework | null {
    return this.framework;
  }

  /** The agent's own context budget where compiles run at it and the recipe has another one; else null. */
  private ownBudget(agentName: string): number | null {
    try {
      const agent = this.framework?.getAgent(agentName);
      const own = agent?.getRuntimeSettingsOverrides().contextBudgetTokens;
      return own !== undefined && own === agent!.contextBudgetTokens && own !== this.coordinator.recipeContextTokens ? own : null;
    } catch {
      return null;
    }
  }

  private resetBudget(agentName: string): boolean {
    try {
      this.framework!.resetAgentRuntimeSettings(agentName, ['contextBudgetTokens'], { requester: { via: 'bundle-memory' } });
      console.warn(`[bundle-memory] ${agentName}'s own context budget is given up for the recipe's, ${this.coordinator.recipeContextTokens}`);
      return true;
    } catch (error) {
      console.error('[bundle-memory] the recipe\'s context budget could not be put back:', error);
      return false;
    }
  }

  private askBudgetEvent(): void {
    try {
      this.ctx?.pushEvent({ type: CONTEXT_BUDGET_EVENT } as unknown as ProcessEvent);
    } catch (error) {
      console.error('[bundle-memory] the agent could not be told about its context budget:', error);
    }
  }

  /** CONTEXT_BUDGET_EVENT: the notes, and, after a request that the provider refused as too long, the recipe's budget again and a new turn. */
  private settleBudget(): EventResponse {
    const agentName = this.coordinator.getAgentName();
    const own = this.ownBudget(agentName);
    const recipe = this.coordinator.recipeContextTokens;
    const tooLarge = this.requestTooLong && own !== null && recipe !== undefined && own > recipe && this.resetBudget(agentName);
    this.requestTooLong = false;
    if (tooLarge) this.budgetNotes.push(budgetTooLargeNote(own, recipe));
    const notes = this.budgetNotes.splice(0);
    if (notes.length === 0) return {};
    return {
      addMessages: notes.map((text) => ({ participant: 'user', content: [{ type: 'text' as const, text }],
        metadata: { system: true, kind: CONTEXT_BUDGET_KIND } })),
      ...(tooLarge ? { requestInference: [agentName] } : {}),
    };
  }

  private askNoteEvent(): void {
    try {
      this.ctx?.pushEvent({ type: MEMORY_NOTE_EVENT } as unknown as ProcessEvent);
    } catch (error) {
      console.error('[bundle-memory] the agent could not be told about its memory:', error);
    }
  }

  /** What was told in this conversation, and at which row: a start goes by its rows, and so does a conversation that was rolled back before one. */
  private told(): Map<string, number> | null {
    const root = this.coordinator.config.bundlePath;
    if (this.toldNotes?.root === root) return this.toldNotes.about;
    const manager = this.framework?.getAgent(this.coordinator.getAgentName())?.getContextManager();
    if (!manager) return null;
    const count = manager.getMessageCount();
    const near = Math.max(0, count - MAX_ROWS_SEARCHED);
    const about = new Map<string, number>();
    for (const { metadata, sequence } of manager.getMessageWindow(near, count - near, { resolveBlobs: false }).messages) {
      const { kind, about: keys } = (metadata ?? {}) as { kind?: unknown; about?: unknown };
      if (kind === MEMORY_NOTE_KIND && Array.isArray(keys)) for (const key of keys) if (typeof key === 'string') about.set(key, sequence);
    }
    this.toldNotes = { root, about };
    return about;
  }

  /** gitPublication, as somebody writes: what waits for the person in the memory is in nothing the agent reads, so it is told. Once in a window:
   *  one that began since has the agent with no word of it, and it may have forgotten to say so. */
  private lookForEdits(): void {
    const { coordinator } = this;
    // While OKFy publishes, the files are ahead of the commit or behind it.
    if (!coordinator.config.gitPublication || coordinator.isReviewInFlight() || coordinator.hasUnreconciledWrite()) return;
    try {
      const told = this.told();
      if (!told) return;
      const edits = uncommittedEdits(coordinator.store), start = coordinator.windowStart?.() ?? 0;
      this.tellOperator(edits);
      // Settled ones are forgotten: the next edit of that file is another one.
      for (const [key, row] of [...told]) if (waits(key) && (row < start || (key.startsWith('edit:') && !edits.has(key.slice(5))))) told.delete(key);
      if (coordinator.dnaFaultNote) coordinator.agentNotes.push(coordinator.dnaFaultNote);
      for (const path of [...edits.keys()]) if (told.has(`edit:${path}`)) edits.delete(path);
      if (edits.size === 0) return;
      const paths = [...edits.keys()];
      const held = paths.some(path => path.startsWith('core/')) ? coordinator.reviewPrompts.text('memoryEditsCore') : '';
      coordinator.agentNotes.push({ about: paths.map(path => `edit:${path}`), text: coordinator.reviewPrompts.text('memoryEdits', { files: editsListed(edits), held }) });
    } catch { /* not readable now: the next message */ }
  }

  /** The Host's own line on pages that wait for a commit, whatever the agent says. That on DNA is the strategy's. */
  private tellOperator(edits: ReadonlyMap<string, boolean>): void {
    const pages = new Map([...edits].filter(([path]) => !path.startsWith('dna/'))), before = this.editsTold;
    this.editsTold = new Set(pages.keys());
    if (pages.size === 0) { if (before.size > 0) this.coordinator.notice(`${MEMORY_UNCOMMITTED_KIND}-clear`, 'No page of the memory waits for a commit'); return; }
    if ([...pages.keys()].every(path => before.has(path))) return;
    const files = editsListed(pages);
    this.coordinator.tell(MEMORY_UNCOMMITTED_KIND, `Edits in the memory that nobody has committed: ${files}. The agent does not read them until they are committed` +
      ([...pages.keys()].some(path => path.startsWith('core/')) ? ', and no Memory Review writes anything as long as core/ has one' : ''), { files });
  }

  /** One message for each thing that this conversation was not told of, and no turn: on a person's message it stands beside that one. */
  private settleNotes(): void {
    const told = this.told(), agent = this.coordinator.getAgentName();
    const manager = this.framework?.getAgent(agent)?.getContextManager();
    if (!told || !manager || !this.ctx) return; // no conversation yet: with the next event
    for (const { about, text } of this.coordinator.agentNotes.splice(0)) {
      if (about.every(key => told.has(key))) continue;
      try {
        this.ctx.addMessage('user', [{ type: 'text', text }], { system: true, kind: MEMORY_NOTE_KIND, about: about.slice(0, 200) }, { forAgent: agent });
        const row = manager.getMessageWindow(manager.getMessageCount() - 1, 1, { resolveBlobs: false }).messages[0]?.sequence ?? 0;
        for (const key of about) told.set(key, row);
      } catch (error) {
        console.error('[bundle-memory] the agent could not be told about its memory:', error);
      }
    }
  }

  private ownerName(): string {
    if (this.owner !== undefined) return this.owner;
    const agents = this.framework?.getAllAgents?.();
    return agents?.length === 1 && agents[0]?.name ? agents[0].name : 'agent';
  }

  setFramework(framework: AgentFramework): void {
    if (this.framework !== framework) {
      this.endTraces?.();
      this.endTraces = framework.onTrace?.((event) => {
        const { type, agentName, errorType } = event as { type: string; agentName?: string; errorType?: string };
        if (agentName !== this.coordinator.getAgentName()) return;
        const tooLong = type === 'inference:exhausted' && errorType === 'context_length';
        if (type === 'inference:exhausted' || type === 'inference:completed' || type === 'inference:turn_ended' ||
          type === 'inference:aborted') this.coordinator.onTurnEnded?.(tooLong);
        if (!tooLong) return;
        this.requestTooLong = true;
        this.askBudgetEvent();
      });
    }
    const reads = this.framework === framework ? undefined : this.memoryReads?.();
    this.framework = framework;
    // Added here and not registered with the Host's modules: the tools then stand behind the framework's own, where those of
    // the memory server stood, and the request keeps the prefix the provider has cached. They are there when this returns.
    if (reads) {
      framework.addModule(new MemoryToolsModule(reads, undefined,
        this.coordinator.config.nativeReview.v1TimelineTool ? call => this.readTimeline(call) : undefined)).catch((err: unknown) => {
        console.error('[bundle-memory] the agent has no memory tools:', err);
      });
    }
    this.bindCoordinator(this.ownerName());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;
    this.coordinator.setStopped(false);
    this.coordinator.reviewOpener = this.openReview;
    try {
      this.coordinator.reviewMemory = await this.openReview?.();
    } catch (err) {
      // Under gitPublication a Review waits for it, visibly and not the Host: the strategy opens it later (review-client-lost).
      if (!this.coordinator.config.gitPublication) throw err;
      this.coordinator.recordReconcileDiagnostic('review-client-reopen', err);
    }
    this.bindCoordinator(this.ownerName());
    // Not waited for: the stop it may lift holds Review only, and the resident can speak meanwhile.
    void this.coordinator.releasePublications?.();
    this.reminders = this.openReminders();
    this.reminders?.start();
  }

  async stop(): Promise<void> {
    this.reminders?.stop();
    this.reminders = undefined;
    this.coordinator.setStopped(true);
    this.coordinator.reviewOpener = undefined;
    this.ctx = null;
    this.framework = null;
    this.unsettledEnd = null;
    this.endTraces?.();
    this.endTraces = undefined;
    this.coordinator.bindRuntime('agent', null, {});
    // Resolves only once the Review writer process is confirmed exited.
    await this.coordinator.closeReviewWriter();
  }

  getTools(): ToolDefinition[] { return []; }

  private readTimeline(call: ToolCall): ToolResult {
    // The timeline read is the bound strategy's own (coordinator.readTimeline); no argument chooses it.
    // The framework names the caller of every model call, so one without a name did not come that way. A subagent reads the
    // timeline of the agent it works for, as it reads that one's notes.
    const caller = call.callerAgentName;
    if (caller !== this.coordinator.getAgentName() && (caller === undefined || !this.framework?.getAgentRecord?.(caller))) {
      return { success: false, isError: true, error: 'timeline: only an agent of this Host can read the timeline' };
    }
    try {
      const source = this.coordinator.readTimeline();
      if (!source) return { success: false, isError: true, error: 'timeline: there is no timeline to read now' };
      const read = readV1Timeline(source, call.input);
      return read.ok ? { success: true, data: read.text } : { success: false, isError: true, error: read.error };
    } catch {
      return { success: false, isError: true, error: 'timeline: the timeline could not be read' };
    }
  }

  async handleToolCall(call: ToolCall): Promise<ToolResult> {
    if (call.name === V1_TIMELINE_TOOL_NAME && this.coordinator.config.nativeReview.v1TimelineTool) return this.readTimeline(call);
    return {
      success: false,
      isError: true,
      error: `bundle-memory module exposes no direct tools (unexpected call: ${call.name})`,
    };
  }

  async onProcess(event: ProcessEvent, _state: ProcessState): Promise<EventResponse> {
    // Nothing in the event is read: what there is to do is the module's own.
    if ((event.type as string) === CONTEXT_BUDGET_EVENT) return this.settleBudget();
    if ((event.type as string) === MEMORY_NOTE_EVENT || INCOMING_EVENTS.has(event.type as string)) {
      if ((event.type as string) !== MEMORY_NOTE_EVENT) this.lookForEdits();
      if (this.coordinator.agentNotes.length > 0) this.settleNotes();
      return {};
    }
    if ((event.type as string) === REMINDER_EVENT) return this.tellReminders((event as { again?: unknown }).again === true);
    // nativeReview.v1HandoffWake: the one event this module answers. The row is stored and the turn asked
    // for only when the bound strategy says this is the wake it asked for and nobody took it yet, so an
    // event that names another move, comes twice, comes from elsewhere or comes with the option off
    // stores nothing.
    if ((event.type as string) !== V1_HANDOFF_WAKE_EVENT) return {};
    const { agentName, through } = event as unknown as { agentName?: unknown; through?: unknown };
    if (typeof agentName !== 'string' || agentName !== this.coordinator.getAgentName()) return {};
    if (typeof through !== 'number' || !Number.isSafeInteger(through) || through < 0) return {};
    if (!this.coordinator.takeHandoffWake(through)) return {};
    return {
      addMessages: [handoffWakeMessage(through, this.coordinator.reviewPrompts.text('handoffWake'))],
      requestInference: [agentName],
    };
  }

  async gatherContext(agentName: string): Promise<ModuleContextInjection[]> {
    const kind = this.packKindOf(agentName);
    if (kind === 'none' || kind === 'unknown') return [];
    if (kind === 'fork') {
      // The window's pack as it stands: a fork neither checks the files for the owner nor activates what waits for a new window.
      const text = this.coordinator.packForFork();
      return text === null ? [] : [{ namespace: 'bundle-memory', position: 'system', content: [{ type: 'text', text }] }];
    }
    this.bindCoordinator(agentName);

    const dna = this.coordinator.refreshAndVerifyDna(agentName);
    if (!dna.ok) {
      // Fail-closed: BundleMemoryStrategy.select() checks coordinator.isDnaVerified()
      // and throws DnaUnavailableError before any provider call is sent.
      return [];
    }

    // Gather precedes select. Prepare the pending pack on a blocked rollover;
    // the final provider guard accepts it only if select activated that generation.
    return [{ namespace: 'bundle-memory', position: 'system',
      content: [{ type: 'text', text: this.coordinator.gatherPack() }] }];
  }
}
