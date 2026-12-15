import { AsyncLocalStorage } from 'node:async_hooks';
import { readInboundSource, type AgentFramework, type GateConfig } from '@animalabs/agent-framework';
import type { PilotMessagesPreview } from './pilot-messages-preview.js';
import type { Recipe } from './recipe.js';
import { PilotMessagesWire, pilotWireFailure, type PilotFetch } from './pilot-messages-wire.js';

export function wantsPilotReviewItinerary(recipe: Recipe): boolean {
  const native = recipe.extensions?.['bundle-memory']?.config?.nativeReview as { pilotItinerary?: unknown } | undefined;
  return native?.pilotItinerary === true;
}

export type PilotZulip = Readonly<{ channelId: string; topic: string }>;

export function resolvePilotZulip(value: unknown): PilotZulip | undefined {
  if (value === undefined) return;
  const route = value as Partial<PilotZulip> | null;
  if (!route || typeof route !== 'object' || Array.isArray(route) || Object.keys(route).length !== 2 ||
      !Object.hasOwn(route, 'channelId') || !Object.hasOwn(route, 'topic') || typeof route.channelId !== 'string' ||
      !/^zulip:(?!dm:)[^*\r\n]+$/.test(route.channelId) || route.channelId !== route.channelId.trim() ||
      typeof route.topic !== 'string' || !route.topic.trim() || route.topic !== route.topic.trim()) {
    throw new Error('bundle-memory nativeReview.pilotZulip requires a literal Zulip stream channelId and topic');
  }
  return { channelId: route.channelId, topic: route.topic };
}

const mentionTags = ['chat:mention', 'chat:from-human'];
const excludedTags = ['chat:ambient', 'chat:from-bot', 'chat:from-self', 'chat:system', 'chat:edited',
  'chat:deleted', 'chat:reaction', 'chat:reaction-remove', 'zulip:missed'];
const zulipEvents = ['mcpl:channel-incoming', 'mcpl:push-event'];

export function validatePilotReviewItinerary(recipe: Recipe, headless: boolean, provider: string, model: string): PilotZulip | undefined {
  const agent = recipe.agent;
  const modules = recipe.modules;
  const native = recipe.extensions?.['bundle-memory']?.config?.nativeReview as { pilotZulip?: unknown } | undefined;
  const zulip = resolvePilotZulip(native?.pilotZulip);
  if (!headless || provider !== 'anthropic' || model !== 'claude-haiku-5-5' ||
      agent.formatter !== 'native' || agent.maxTokens !== 1024 || agent.clock !== false ||
      agent.cacheKeepalive?.enabled !== false || agent.allowedTools?.length !== 0 ||
      agent.autoContinue !== false || agent.anthropicBetas?.length || agent.prefillUserMessage ||
      recipe.codeExecution || recipe.conversations || recipe.subconscious ||
      recipe.tuneOut || recipe.dendrite || recipe.speech || recipe.sessionNaming ||
      Object.keys(recipe.extensions ?? {}).some(key => key !== 'bundle-memory') ||
      Object.entries(modules ?? {}).some(([key, value]) =>
        value !== false && value !== undefined && !(zulip && key === 'wake' && value === true))) {
    throw new Error('Pilot Review itinerary requires the headless, tool-free native Haiku profile with clock, keepalive, continuation and optional modules off');
  }
  // Host assembly enables these when omitted (channelMode when wake is on).
  if (modules?.workspace !== false || modules.wake !== !!zulip ||
      modules.channelMode !== false || modules.subscriptionGc !== false) {
    throw new Error('Pilot Review itinerary requires workspace, channelMode and subscriptionGc explicitly false, and wake true only for pilotZulip');
  }
  if (zulip && agent.proseRouting !== undefined && agent.proseRouting !== 'locus') {
    throw new Error('Pilot Zulip requires the standard locus reply path');
  }
  return zulip;
}

type WireAttempt = { slot: 1 | 2 | 3; claimed?: boolean; sent?: boolean };
type TurnTrigger = NonNullable<ReturnType<AgentFramework['getActiveTurnTrigger']>>;
type OrdinaryTurn = WireAttempt & {
  input?: string;
  messageId?: string;
  trigger?: TurnTrigger;
  driving?: boolean;
  start?: string[];
  completed?: string[];
  providerEnd: boolean;
};

/**
 * Process-local eligibility for the one Pilot Review. Neither a provider
 * return nor an AF completion trace alone is a receipt. Match each to one
 * admitted input and one new stored reply; sync the branch before granting credit.
 * The final fetch must also belong to that exact ingress/Review scope. No
 * serialized request or response is kept by the latch.
 */
export class PilotReviewItinerary {
  private readonly scope = new AsyncLocalStorage<WireAttempt>();
  private readonly wire = new PilotMessagesWire();
  private pending?: OrdinaryTurn;
  private review?: WireAttempt;
  private committed?: string[];
  private exchanges = 0;
  private firstZulipMessage?: string;
  private get closed(): boolean { return this.wire.closed; }
  /** Whether the one-use wire is closed (read-only; a fixed fact for a private call's cause). */
  get isClosed(): boolean { return this.wire.closed; }
  private readIds?: () => string[];
  private idle?: () => boolean;
  private preview?: PilotMessagesPreview;

  constructor(private readonly zulip?: PilotZulip) {}

  get zulipGate(): GateConfig | undefined {
    if (!this.zulip) return;
    return { default: 'defer', policies: [{
      name: 'pilot-zulip-mention',
      match: { source: 'zulip', channel: this.zulip.channelId, scope: zulipEvents,
        tagsAll: mentionTags, tagsNone: excludedTags },
      behavior: 'always',
    }] };
  }

  bind(fw: AgentFramework, name: string, offlinePreview?: PilotMessagesPreview): void {
    this.preview = offlinePreview;
    const resident = fw.getAgent(name);
    if (!resident || fw.getAllAgents().length !== 1) {
      throw new Error('Pilot Review itinerary requires one fresh resident');
    }
    const store = fw.getStore();
    const branch = store.currentBranch().id;
    const cm = resident.getContextManager();
    const rows = () => {
      if (fw.getAgent(name) !== resident || fw.getAllAgents().length !== 1 || store.currentBranch().id !== branch) {
        throw new Error('Pilot Review resident or branch changed');
      }
      // Headless speech has no channel. AF may append this system receipt
      // after completion; it is neither an input nor a second assistant row.
      // The native Review's own history/fence still sees it.
      return cm.getAllMessages().filter(row => this.zulip ||
        !(row.metadata?.system === true && row.metadata.kind === 'discord-send-failed'));
    };
    const sequenceKey = (row: { id: string; sequence: number }) => JSON.stringify([row.id, row.sequence]);
    const hostNotice = (row: ReturnType<typeof rows>[number], kind: string) =>
      row.participant === 'user' && row.metadata?.system === true && row.metadata.kind === kind &&
      row.metadata.inboundSource === undefined;
    const commit = (ids: string[], turn: OrdinaryTurn) => {
      store.sync();
      if (this.exchanges === 0) this.firstZulipMessage = turn.messageId;
      this.committed = ids;
      this.pending = undefined;
      this.exchanges++;
    };
    this.readIds = () => rows().map(sequenceKey);
    if (this.zulip) this.committed = this.readIds();
    this.idle = () => {
      const status = fw.getHostModeStatus();
      return status.activeTurns === 0 && status.parkedAdmissions === 0 && status.gatedRequests === 0 && !status.quiesced;
    };

    // The queued AF scheduler does not preserve the ingress caller's async
    // scope. Pin the actual ordinary stream driver, not every descendant of
    // the start frame (which also assembles context and runs hooks).
    type Drive = (agent: typeof resident, ...args: unknown[]) => unknown;
    const target = fw as unknown as { driveStream?: Drive };
    const drive = target.driveStream;
    if (typeof drive !== 'function') throw new Error('Pilot ordinary stream driver seam is unavailable');
    const itinerary = this;
    target.driveStream = function (agent, ...args) {
      const turn = itinerary.pending;
      if (this !== target || !turn?.trigger || !turn.start || turn.driving || agent !== resident ||
          fw.getActiveTurnTrigger(name) !== turn.trigger) return itinerary.refuse();
      turn.driving = true;
      return itinerary.scope.run(turn, () => drive.call(fw, agent, ...args));
    };

    fw.onTrace(event => {
      if (this.closed || !('agentName' in event)) return;
      try {
        switch (event.type) {
          case 'inference:started': {
            let turn = this.pending;
            const history = rows();
            const trigger = fw.getActiveTurnTrigger(name);
            const start = history.map(sequenceKey);
            if (event.agentName !== name || !trigger || !this.committed ||
                !this.prefixMatches(start, this.committed)) return this.close();
            const [input, routing, ...extra] = history.slice(this.committed.length);
            if (input?.participant !== 'user' || input.content[0]?.type !== 'text') return this.close();
            if (this.zulip) {
              // AF can store its first channel routing notice just before this
              // trace. Keep it in the branch proof, but don't count it as ingress.
              if (turn || this.exchanges >= 2 || extra.length || input.content.some(block => block.type !== 'text') ||
                  (routing && (this.exchanges !== 0 || !hostNotice(routing, 'routing-notice')))) return this.close();
              const source = readInboundSource(input.metadata);
              const tags = input.metadata?.tags;
              if (!zulipEvents.includes(trigger.reason) || trigger.source !== 'zulip' ||
                  trigger.channelServerId !== 'zulip' || trigger.channelId !== this.zulip.channelId ||
                  trigger.addressed !== true || trigger.readsRow !== input.id ||
                  source?.kind !== 'channel' || source.serverId !== 'zulip' || source.channelId !== trigger.channelId ||
                  !source.messageId || source.messageId !== trigger.answersMessageId ||
                  source.messageId === this.firstZulipMessage ||
                  (source.threadId ?? input.metadata?.topic) !== this.zulip.topic ||
                  !Array.isArray(tags) || !mentionTags.every(tag => tags.includes(tag)) ||
                  excludedTags.some(tag => tags.includes(tag))) return this.close();
              turn = this.pending = { slot: this.exchanges === 0 ? 1 : 2, messageId: source.messageId, providerEnd: false };
            } else if (!turn || turn.start || trigger.source !== 'headless' || trigger.reason !== 'external-message' ||
                routing || extra.length || input.content[0].text !== turn.input) return this.close();
            turn.trigger = trigger;
            turn.input = undefined;
            turn.start = start;
            break;
          }
          case 'inference:completed': {
            const turn = this.pending;
            const history = rows();
            const ids = history.map(sequenceKey);
            const reply = history.at(-1);
            if (event.agentName !== name || !turn?.start || this.scope.getStore() !== turn || !turn.providerEnd ||
                ids.length !== turn.start.length + 1 || !this.prefixMatches(ids, turn.start) ||
                reply?.participant !== name ||
                !reply.content.some(block => block.type === 'text' && block.text.trim()) ||
                reply.content.some(block => !['text', 'thinking', 'redacted_thinking'].includes(block.type))) return this.close();
            if (this.zulip) turn.completed = ids;
            else commit(ids, turn);
            break;
          }
          case 'inference:published_complete': {
            if (!this.zulip) break;
            const turn = this.pending;
            const history = rows();
            const ids = history.map(sequenceKey);
            if (event.agentName !== name || event.serverId !== 'zulip' || event.channelId !== this.zulip.channelId ||
                !turn?.completed || this.scope.getStore() !== turn ||
                !this.prefixMatches(ids, turn.completed)) return this.close();
            // Normal routing can open the stream on the first reply, then
            // append a delivery receipt. Include both in the committed fence.
            const tail = history.slice(turn.completed.length);
            if (this.exchanges === 0 && tail[0] && hostNotice(tail[0], 'channel-notice')) tail.shift();
            if (tail.length !== 1 || !hostNotice(tail[0]!, 'delivery-receipt')) return this.close();
            commit(ids, turn);
            break;
          }
          case 'inference:failed':
          case 'inference:exhausted':
          case 'inference:aborted':
          case 'inference:stream_restarted':
          case 'inference:tool_calls_yielded':
            this.close();
        }
      } catch {
        this.close();
      }
    });
  }

  dispatchText(text: string, deliver: () => void): boolean {
    if (this.closed || this.zulip) return false;
    try {
      if (!this.idle?.() || !text.trim() || this.pending || this.exchanges >= 2) {
        this.close();
        return false;
      }
      this.committed ??= this.readIds!();
      const turn: OrdinaryTurn = { slot: this.exchanges === 0 ? 1 : 2, input: text, providerEnd: false };
      this.pending = turn;
      deliver();
      return !this.closed;
    } catch {
      this.close();
      return false;
    }
  }

  ordinaryEnd(): void {
    const turn = this.pending;
    if (this.closed || !turn?.start || this.scope.getStore() !== turn || !turn.sent || turn.providerEnd) {
      this.refuse();
    }
    turn.providerEnd = true;
  }

  ready(): boolean {
    if (this.closed || this.pending || this.exchanges !== 2 || this.review || !this.committed) return false;
    try {
      return this.matches(this.committed) && this.idle?.() === true;
    } catch {
      this.close();
      return false;
    }
  }

  /** Entered only around the admitted strategy's actual shared-round send. */
  async runReview<T>(send: () => Promise<T>): Promise<T> {
    if (this.closed || this.pending || this.exchanges !== 2 || this.review || !this.matches(this.committed)) {
      return this.refuse();
    }
    const review: WireAttempt = { slot: 3 };
    this.review = review;
    try {
      const result = await this.scope.run(review, send);
      if (!review.sent || this.closed || !this.matches(this.committed)) return this.refuse();
      return result;
    } finally {
      // All Review outcomes are terminal, including failure before fetch.
      this.close();
    }
  }

  /** Bind the serialized SDK session to one actual adapter stream. */
  claim(isPrivate: boolean): (inner: typeof fetch, samePrivateAttempt: () => boolean) => PilotFetch {
    const attempt = this.scope.getStore();
    if (this.closed || !attempt || attempt.claimed ||
        (isPrivate ? attempt !== this.review : attempt !== this.pending || !this.pending.start)) {
      return this.refuse();
    }
    attempt.claimed = true;
    return (inner, samePrivateAttempt) => this.wire.wrap(inner, attempt.slot, () =>
      !attempt.sent && this.scope.getStore() === attempt && samePrivateAttempt() &&
      (isPrivate
        ? attempt === this.review && this.matches(this.committed)
        : attempt === this.pending && this.matches(this.pending.start)),
      () => { attempt.sent = true; }, this.preview);
  }

  previewResponse(token: string, content: unknown): void {
    const attempt = this.scope.getStore();
    if (!this.preview || this.closed || !attempt?.sent) return;
    try { this.preview.response(attempt.slot, token, content); } catch { /* Preview is best effort. */ }
  }

  assertOpen(): void {
    if (this.closed) this.refuse();
  }

  refuse(): never {
    this.close();
    throw pilotWireFailure();
  }

  private matches(expected?: string[]): boolean {
    try {
      const ids = this.readIds!();
      if (expected && ids.length === expected.length && this.prefixMatches(ids, expected)) return true;
    } catch { }
    this.close();
    return false;
  }

  private prefixMatches(ids: string[], prefix: string[]): boolean {
    return prefix.every((id, i) => id === ids[i]);
  }

  close(): void {
    this.wire.close();
    if (this.pending) this.pending.input = undefined;
    this.pending = undefined;
    this.committed = undefined;
  }
}
