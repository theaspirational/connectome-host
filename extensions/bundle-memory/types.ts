import type { ForkedWindow } from './host-api.js';
import { resolveReviewPrompts } from './review-prompts.js';
import {
  DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS,
  DEFAULT_READ_BEFORE_WRITE_LIMITS,
  V1_HOLD_MARGIN_PERCENT,
  DEFAULT_V1_PRESSURE_START_PERCENT,
  MAX_COMPACTION_SUMMARY_TOKENS,
  NATIVE_LOOKUP_ROUND_ALLOWANCE_TOKENS,
  defaultLookupReserveTokens,
  v1OrdinaryAdmissionCap,
  v1Starts,
  v1StartsOfSoft,
  reviewCeilingPast,
  type V1HoldInput,
  v1StartTokens,
} from './review-room.js';
import type { Sequence } from '@animalabs/context-manager';
import { resolveOrdinaryConnectors, type ResolvedOrdinaryConnectors } from './ordinary-connectors.js';

/** The Pilot Review itinerary's one Zulip stream and topic (nativeReview.pilotZulip). */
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

export interface ReadBeforeWriteConfig {
  /** Explicitly opt into mandatory Read-Before-Write Memory Review (default: false). */
  enabled?: boolean;
  /** Maximum writable memory hits returned per `okfy_query` call (default: 15, range: 1..20). */
  maxQueryHits?: number;
  /** Token budget passed to `okfy_query` (default: 2000, range: 200..4000). */
  maxQueryTokens?: number;
  /** Character cap passed to `okfy_show` (default: 32000, range: 500..32000). */
  maxShowChars?: number;
}

export type ResolvedReadBeforeWriteConfig =
  | { enabled: false }
  | {
      enabled: true;
      maxQueryHits: number;
      maxQueryTokens: number;
      maxShowChars: number;
    };

// One definition with the recipe validator's v1 Review-room check (recipe-checks.ts).
export {
  DEFAULT_READ_BEFORE_WRITE_LIMITS,
  DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS,
  V1_HOLD_MARGIN_PERCENT,
  DEFAULT_V1_PRESSURE_START_PERCENT,
  MAX_COMPACTION_SUMMARY_TOKENS,
  NATIVE_LOOKUP_ROUND_ALLOWANCE_TOKENS,
  defaultLookupReserveTokens,
  v1OrdinaryAdmissionCap,
  v1Starts,
  v1StartsOfSoft,
  reviewCeilingPast,
  v1StartTokens,
  type V1HoldInput,
};

/**
 * Opt-in prototype: run Read-Before-Write Memory Review as a private pass on
 * the resident's own main inference round (AF companion
 * `openPrivateMainRound`: the shared assembly and round opener an ordinary
 * turn uses), with one Host-owned Review suffix and the private lookup
 * dialogue appended. On an AF without that seam the pass declines. Every budget figure is in tokens of the assembled request,
 * measured over the request itself at context-manager's price, or on the last ordinary provider reading (v1AutoStart).
 */
export interface NativeReviewConfig {
  /** Headless Haiku Pilot only: once, after two committed ordinary exchanges. */
  pilotItinerary?: boolean;
  pilotZulip?: PilotZulip;
  /** Explicitly opt in (default: false). Requires `readBeforeWrite.enabled: true`. */
  enabled?: boolean;
  /** Headroom held for the Host-owned Review suffix (default 2048; the measured suffix is used if larger). */
  suffixReserveTokens?: number;
  /**
   * Headroom held for lookup results (default: one search and one page read at the
   * Read-Before-Write caps, see `defaultLookupReserveTokens`).
   */
  lookupReserveTokens?: number;
  /**
   * Headroom held for each round's response. Never below the native
   * request's own response allowance (its `maxTokens`, sent unchanged): a
   * smaller value is raised to it; a larger one adds headroom. Without a
   * request allowance, this value (default 4096) is used. Planning headroom,
   * not a guaranteed cap (the Codex subscription serializer strips
   * max_output_tokens).
   */
  outputReserveTokens?: number;
  /**
   * Extra margin so the pass begins before the next ordinary turns would close
   * the gap (default 0). The pass is due once
   * request + suffix + lookup + output reserves + this margin reach the ceiling.
   */
  startHeadroomTokens?: number;
  /**
   * Optional idle start (positive integer milliseconds; omitted, 0 or false:
   * off). Below the start threshold, the pass also begins once the resident
   * has stored and selected nothing for this long and an unreviewed complete
   * span exists. Same pass, same holds, same ceiling; one assessment per
   * unchanged backlog. Not available with `pilotItinerary`. Under
   * `v1AutoStart` it starts no whole v1 window (see `cacheTtlMs`).
   */
  idleDelayMs?: number | false;
  /**
   * v1AutoStart only: the idle + approaching cache TTL start, on the
   * operator's estimate of when the provider's cache entry expires. Both
   * figures are required together (positive integer milliseconds, the margin
   * below the TTL); without them that start stays withheld.
   *
   * Below the context start, one whole-window pass begins when the time
   * since the last confirmed ordinary turn's last request began is at least
   * `cacheTtlMs - cacheTtlMarginMs` and less than `cacheTtlMs`, while
   * unreviewed rows exist. Confirmed: the agent framework's answered-request
   * receipt, given only for a turn that ended naturally (`end_turn`,
   * `stop_sequence`). A call that was refused, cut short, failed or aborted
   * does not start or renew the count, though its usage arrives; nor does a
   * stored message, a wake, a keepalive or a Review round. The request's
   * start is the moment it passed the Host's pack guard, just before
   * transport.
   *
   * The start waits while the window holds a row that turn is not known to
   * have read or written. Known: a row the receipt names as carried whole
   * by the turn's opening request and unchanged since; the agent's own
   * output, as the framework stamped it (`metadata.ownRowOf`); a row of the
   * turn's own tool exchange (stamped the same way, stored during that
   * turn, tool results only). A row's place in the sequence or its form is
   * not evidence. So the Review is that request, that turn's own rows, and the
   * Review instruction, nothing else. One start per turn: a pass that fails is not started again until
   * another ordinary turn has ended naturally. With no such turn in this
   * process (after a restart), or once the TTL has passed, nothing starts.
   * The context-limit start is not affected by any of this, but for the background one
   * (v1Snapshot), which waits for such input too.
   *
   * An estimate, not a measurement: the Host does not know which prefix a
   * provider cached or when its TTL began. A wrong figure starts a paid
   * Review, and moves the window, earlier than the context limit would have,
   * or reads the window uncached. It never changes what is credited. Set the
   * margin above one maintenance interval plus the time a pass needs to
   * send its first round. With the options set, the framework prepares its
   * answered-request receipt for every ordinary turn (a digest of each
   * stored row the request carries).
   */
  cacheTtlMs?: number;
  cacheTtlMarginMs?: number;
  /**
   * v1AutoStart with `cacheTtlMs` only: the early start, on with an idle time (`v1EarlyIdleMs`,
   * positive integer milliseconds, below `cacheTtlMs`). It lies at five sixths of the start in the background
   * (context-limits.ts), or, in a recipe from before agent.contextSoftLimit, at a whole percent of the configured ordinary
   * context limit (`v1EarlyStartPercent`, a positive integer below the hold, v1OrdinaryAdmissionCap; 50 is half the limit).
   * The resolved config carries the percent as the fraction `v1EarlyStartFraction` (percent / 100).
   *
   * Below the context start, one whole-window pass begins once the
   * measured ordinary request has reached the percent, the last confirmed
   * ordinary turn's answer ended at least the idle time ago, and that
   * turn's last request began less than `cacheTtlMs` ago (the cache TTL
   * counts from the request's start, the idle time from the answer's end:
   * a long answer does not use the idle time up). Everything else is the cache TTL
   * start's rule: the same confirmed turn, the same wait while the window
   * holds a row that turn is not known to have read or written, and one
   * start per turn. Its start notice carries the reason `idle-window-fill`.
   *
   * With these options every automatic whole-window pass outside a
   * pressure episode (this start, the cache TTL start, a context-limit
   * start found while idle) is opened without the hold on ordinary starts.
   * A message that arrives while the pass runs is answered at once, on the
   * unchanged window. The pass is then withdrawn before its next round,
   * read, write or credit: an ordinary turn alive, or anything stored since
   * its request was assembled, ends it. A withdrawn pass credits nothing
   * and moves no window; a write already dispatched keeps its receipt or
   * its recorded uncertainty and is never sent again. The next pass may
   * begin after the next confirmed turn.
   *
   * Not changed: the ordinary admission at the cap and its pressure
   * episode, whose pass keeps the hold (a turn already waits for it); a
   * manual pass; what a credited pass covers and how the window moves.
   */
  v1EarlyStartPercent?: number;
  v1EarlyIdleMs?: number;
  /**
   * v1Snapshot: where the Pressure Review starts in the background, in whole percents of the configured ordinary context
   * limit (agent.contextBudgetTokens). Left out: at agent.contextSoftLimit, and at 60 in a recipe without one. The agent goes on answering beside it. Where a message begins to wait
   * for it is not a setting: the Host computes that from contextBudgetTokens and maxTokens (v1OrdinaryAdmissionCap).
   * Checked at load: v1EarlyStartPercent below it, and both below that point (recipe-checks.ts).
   */
  v1PressureStartPercent?: number;
  /**
   * v1AutoStart only. `true`: Review is asked to return, with its final
   * decision (`no_change` or `plan`), an optional short `handoff`: what was
   * done and is not to be repeated, what is open, where the conversation
   * stopped. A credited whole-window pass saves it in the same state write
   * as its credit and owed move, and the window that move opens begins with
   * it, as one note after the memory pack and before the window's rows. It
   * is context for continuity, never an instruction, lives for that one
   * window and is not written to the bundle or the stored history. A reply
   * without it, or with one that is not text, is credited the same way and
   * the window opens without one. The host cuts no record: the length the Review is asked for is a request, and a
   * longer record is kept whole. The Review of the window that follows is given the whole Timeline record of the
   * stretch before it, also where the ordinary window had no room for it (timeline-context.ts). A window right
   * before which no complete record ends (a summary alone, a recorded gap, nothing) waits for that record
   * (`timeline-context-missing`) while the Host still has a short try for it.
   *
   * The Host recovers such records by itself, whether or not v1GapReview is set, while ordinary turns go on: the
   * stretches without one in the window's chain (back from the window to the last complete record), oldest first, one
   * at a time, each read whole with the complete record before it. What stands before that record is not in it. A
   * stretch a Review credited gets its record only: that pass has no read, note, core or tool in it, and moves no
   * credit. A gap gets its Gap Review. The short tries are bounded for each window and saved (V1_RECOVERY_ATTEMPTS);
   * a Gap Review that ended and changed nothing has no more of them but those of an unanswered request or a moved
   * note. Once no short try is left, the window and what follows the stretch are reviewed with the last complete
   * record before it and a notice that names each range without one: a stretch a Review credited or closed as
   * reviewed with its record missing, a gap as unreviewed. Nothing credits that range. The window also waits for a
   * later gap of the chain that has a short try left. A gap then waits for its long retry alone (gap-retry.ts). A gap whose Gap Review sent a note write is never taken again.
   */
  v1Handoff?: boolean;
  /**
   * v1Handoff only. After a credited Review left a handoff for the next window, and while nothing has been
   * stored since and no turn is alive or waiting, the Host stores one fixed message of its own and asks for
   * one turn. That turn opens the window, so the resident reads the handoff and may go on with a step it
   * left unfinished. One wake for one window move: a Review without credit or without a handoff, a late
   * Review and a restart ask for none, and a message that came first is the wake.
   *
   * Two values. "always": every such handoff is followed by the wake. "hint": only when the Review's final
   * decision also said `"need_wake": true`; the Review is asked for that field in this mode only
   * (NATIVE_NEED_WAKE_LINE), and a missing field or any other value means no wake. The field is the
   * Review's assessment that a step is left which can go on without a new decision from anyone. It permits
   * nothing, and the limit of one wake for one move is the Host's in both modes. Off unless set.
   */
  v1HandoffWake?: 'always' | 'hint';
  /**
   * v1EarlyStartPercent only. The early pass, which takes no hold, is no longer
   * ended by an ordinary turn that runs beside it. It reviews the window as it was when the pass opened:
   * every round is that same request plus the pass's own private tail, and its credit goes through the
   * last row of that request and no further. Rows stored later are not sent, not reviewed and not
   * credited; they open the next window.
   *
   * - An ordinary turn starts at once and runs on the unchanged window, as beside any early pass.
   * - A round of the pass is never sent beside a turn alive (the framework sends none): the pass waits
   *   for the turn's end, then sends its next round. Its reads and writes do not wait.
   * - Its writes meet the resident's own in OKFy alone, by the base each write names: a note that moved
   *   after the pass read it is not overwritten, and a write whose result is unknown is never sent again.
   * - A credit that lands while a turn is alive moves the window only after that turn has ended: a
   *   compile of the same turn (a stream restart) keeps the window the turn began on.
   * - A turn the admission holds beside the pass (over the cap) waits for the pass to end; it does not end it.
   *   Credited: the held turn opens the next window, after the last row the pass reviewed. Not credited:
   *   the pressure episode starts its own pass, as if none had run.
   *
   * It also starts the Pressure Review in the background, with no idle time: after a confirmed ordinary
   * turn (the cache TTL start's rule, with the same wait for input that turn is not known to have read)
   * whose request reached `v1PressureStartPercent` of the configured limit. One pass at a time: an
   * Idle Review already running is that window's Review, and this start waits for its end. A pass that was
   * not credited is started again only after a pause (one minute, doubled each time) and another such turn,
   * at most v1PressureMaxAttempts times in one window; then the admission at the cap is what starts it. None starts
   * while a credited pass's move is still to be made.
   *
   * Off unless set: without it an early pass is withdrawn by the first ordinary turn, as before.
   */
  v1Snapshot?: boolean;
  /**
   * v1Snapshot only. A round of the pass is sent beside an ordinary turn alive, instead of after its end.
   * It needs an agent framework that admits such a round (openPrivateMainRound `besideOrdinaryTurn`);
   * with one that does not, the pass waits for the turn's end, as with v1Snapshot alone.
   *
   * - The pass still opens only with no turn alive, and reviews the window as it was then.
   * - An ordinary turn never waits for a round of the pass.
   * - The framework refuses a round, before its transport, while a provider wait binds the model, a
   *   held turn's retry is pending, a cooldown stands, or another auxiliary call of the agent is in
   *   flight. The pass then waits and tries the same round again, after the round's checks. A round
   *   that reached its transport is never sent again, whatever came of it.
   * - The limit is the agent's own: one ordinary request and one round of the pass. It knows nothing
   *   of other agents on the same provider account. A rate limit met by a round of the pass binds the
   *   agent's next ordinary requests to the same model, as it does for any auxiliary call.
   *
   * Off unless set.
   */
  v1SnapshotBeside?: boolean;
  /**
   * v1AutoStart only. A whole percent of the configured context limit, an
   * integer from 1 to 25 (10 is a tenth of the limit; the resolved config
   * carries it as the fraction `v1CarryTurnsFraction`): the soft target for whole turns the next window keeps.
   *
   * After a credited Review the next window opens with its Timeline record and the last 1-5 whole turns
   * that Review read, so the conversation goes on word for word. They are reviewed already: no Review
   * reads them as new and nothing counts them as unreviewed. The newest is kept up to
   * V1_CARRY_TURNS_MAX_FRACTION of the limit, older ones only within the target, and none where they would
   * leave too little room for the messages that wait (v1CarryStart, v1NextWindowStart).
   *
   * It is also the target when a pressure
   * episode's Review failed and the stretch through B is moved past as a
   * gap. The next window then starts at the oldest of the last 1-5 whole
   * turns before the held input instead of right after B, and the gap ends
   * before them: they stay unreviewed rows of the new window, so the next
   * Review reads them. A turn is every row from the first incoming message
   * after a final reply through the resident's next final reply (a reply
   * without a tool call), tool calls and results included; it is kept whole
   * or not at all. The newest turn is kept even over the target when the
   * ordinary admission still takes it with the held input; older turns only
   * within the target. Nothing is kept when the turn before the held input
   * has no final reply, or holds an incomplete or uncertain unit. Such a
   * window opens with the note that earlier messages were left out.
   */
  v1CarryTurnsPercent?: number;
  /**
   * v1AutoStart only. `true`: every stretch of the stored history that a
   * Review credits, and every stretch recorded as an unreviewed gap, gets
   * one entry in an append-only timeline kept in the agent's own store (a
   * state beside the strategy's own, as private as the history it describes).
   * A credited entry holds the stretch (first and last stored row, their
   * times, the row count), the final decision's summary, its handoff (null
   * when the decision carried none) and the bundle writes that Review
   * confirmed (path, mode, commit). A gap entry holds the stretch and the
   * gap's reason. The entry is made in the same state write as the credit
   * or the gap and appended once, at its own place only. While the timeline
   * cannot be written, at most 128 entries or 1 MiB of them wait in the
   * state; further ones are counted in one marker (the first and last
   * stretch left out and how many), which becomes an entry of its own kind
   * once the waiting ones are written. Nothing reads the timeline yet: it is not
   * searched and not shown to the resident or to Review. With v1Handoff,
   * Review is asked to write the handoff as the record of its stretch as
   * well (NATIVE_HANDOFF_RECORD_LINE in place of NATIVE_HANDOFF_LINE); a
   * null handoff in an entry means only that there is no text. An entry is
   * one more record in the store, as a state write is, so rows stored
   * after it take later sequence numbers. Nothing else in any request
   * changes, and no ordinary request changes at all.
   */
  v1Timeline?: boolean;
  /**
   * v1Timeline only. `true`: the bundle-memory module offers the resident
   * one read-only tool, `timeline` (from, to, query?, cursor?), that lists
   * the entries of its own timeline for a period, a page at a time
   * (timeline-read.ts). The tool takes nothing that names a store, a
   * session or an agent. It is one more tool in every request, so it is
   * turned on at a window boundary, as any change of the tool set.
   */
  v1TimelineTool?: boolean;
  /**
   * v1Timeline only. `true`: every Review that ends well, a no_change included, also writes one new page
   * of the timeline into the bundle, `notes/timeline/YYYY-MM/<start>-to-<end>-<kind>-<source key>` (timeline-file.ts).
   * The Host builds the page: its path, `type: timeline`, period_start, period_end, tags and
   * `folded: false`; the Review's summary gives the title and description and its handoff record the
   * body. The page is one more write of the pass's own plan, under the same journal, so a pass whose page
   * is not written is not credited. The bundle must declare the type `timeline`: the Host does not start
   * without it (TimelineTypeUndeclaredError), and every plan checks it again before its first write.
   */
  v1TimelineFiles?: boolean;
  /**
   * v1TimelineFiles and v1Handoff only. `true`: the window a credited Review's move opens begins with that
   * Review's own timeline page (its title, its period and its body: the handoff record, else the summary)
   * under the note `latestTimelineEntry` of the recipe prompts, in place of the handoff note. It is the
   * newest page of the timeline and reaches the cut: the same pass credited the stretch the move drops. A
   * pass whose page was not built (no readable stored time) opens the window with its handoff as before.
   * Everything else of the handoff stays: one window only, the admission check, the wake (v1HandoffWake).
   */
  v1LatestTimelineEntry?: boolean;
  /**
   * With v1Timeline: a late Review of the timeline's gaps, one at a time, oldest first, while the resident
   * is idle. With v1Handoff the gaps the present window waits for are reviewed without this option too (v1Handoff);
   * it adds the older ones. It reads the stretch's stored rows as a source the Host builds and shortens for that one
   * request (late-transcript.ts): no resident request, no tool definitions, no shared prefix. It writes
   * notes/ only, moves no frontier, window or handoff, and after a confirmed outcome adds one timeline
   * entry that names the gap's entry. It yields to the resident: an ordinary turn ends it before its
   * first write. It changes nothing in an ordinary request.
   */
  v1GapReview?: boolean;
  /**
   * With v1GapReview: the model of the late Review, and with v1GapReviewProvider another provider than the
   * agent's (one of the Host's provider names). Neither set: the agent's own provider and model. The Host
   * builds the route with its own adapter classes and the credentials of its environment
   * (the host's provider-route.ts, ModuleFactoryContext.providerRoute). No endpoint can be named here: each provider's endpoint is its own default or
   * the one the environment gives beside its key. Where that route cannot be used (it is not there, its
   * window is not known, or its requests failed as often as one gap is tried, and then for a day) the agent's own
   * model does the Review, with one notice that says why. Ordinary requests and ordinary Reviews never use this route.
   *
   * Its requests have a ceiling of their own (late-budget.ts): the smallest of v1GapReviewCeilingTokens, the Review
   * ceiling (reviewCeilingTokens, else the agent's context limit) and the window known for the route's model; for the
   * agent's own model, where its window is not known, the agent's context limit. Another route whose window is not
   * known is used only with v1GapReviewCeilingTokens or reviewCeilingTokens set (code route-budget-unknown, one
   * notice). The ceiling is a local bound: set it to a size the route really takes, since a provider may refuse a
   * request under it.
   */
  v1GapReviewModel?: string;
  v1GapReviewProvider?: string;
  /**
   * With v1GapReview: the most tokens one request of the late Review may have, its output reserve included
   * (positive integer). It bounds the late Review, and the recovery of a missing Timeline record (v1Handoff), which goes
   * by the same route; nothing else: ordinary turns, ordinary Reviews and the room check at load
   * do not read it, so it may be smaller than reviewCeilingTokens may be. It only lowers the late ceiling, never
   * lifts it. A gap whose source does not fit under it is not sent and stays open (late-source-over-ceiling).
   *
   * Output floor: the reserve is never less than the late Review's own reply allowance, 16384 tokens
   * (V1_LATE_MAX_TOKENS, strategy.ts), and is outputReserveTokens where that is more. A smaller figure is taken at
   * load, but under it nothing can be sent. A useful one is the floor, plus the instructions and the source of a
   * gap, plus room for its lookups.
   */
  v1GapReviewCeilingTokens?: number;
  /**
   * The most bytes (UTF-8, frontmatter included, the okf_id, generated and Review evidence fields OKFy adds
   * excepted: note-size.ts) one notes/ or core/ page may have when an ordinary or idle
   * Review writes it (positive integer, 512 to 262144; omitted: DEFAULT_MAX_NOTE_BYTES, 8192). A plan with
   * a longer notes/ or core/ update is refused before any write, with a correction round that asks for one
   * current page per topic under the limit and the rest moved to its own page. Despite its name the limit covers
   * core/ pages too. A late (gap) Review, which only appends, is not limited, and nor is the pilot itinerary,
   * which gets no default. A page already over the limit is left as it is until an update makes it smaller. The
   * plan rules the model reads name the limit.
   */
  maxNoteBytes?: number;
  /**
   * Recipe guidance on what to note in the handoff when it is also the
   * record of the stretch: what is worth noting, how to arrange it, when
   * to leave it out. It stands in place of the Host's own (memory-words.ts) inside
   * the record line (NATIVE_HANDOFF_RECORD_LINE), between the Host's
   * opening and its rules. The field, the 2400-character limit and the
   * rules (facts only, no instructions, no permissions, not memory) stay
   * the Host's. Used only when v1Handoff and v1Timeline are both on;
   * otherwise it is accepted and has no effect. At most
   * MAX_REVIEW_INSTRUCTIONS_CHARS characters, not blank, no control
   * characters other than newline and tab.
   */
  v1TimelineHandoffInstructions?: string;
  /**
   * v1AutoStart: the Review that starts while the conversation is idle (the early start, v1EarlyStartPercent,
   * and the start before the prompt cache expires, cacheTtlMs) gets guidance and limits of its own.
   * Nobody waits for such a pass, so it may read and change more than the one that
   * starts at the full context. `instructions`: recipe guidance for such a pass only, sent after
   * reviewInstructions under a header of its own (the same limits as reviewInstructions). `maxPlanUpdates`: how many updates its one plan may carry, from
   * ORDINARY_REVIEW_PLAN_UPDATES to MAX_IDLE_REVIEW_PLAN_UPDATES. A field left out keeps the ordinary value;
   * an object with no field is refused. The start at the full context, the recovery of a held turn, an
   * explicit request and the late Review of a gap keep the ordinary guidance and limits. Nothing else
   * changes: when a pass starts, what it may write, how a create is checked. Absent: every pass as before.
   *
   * `quietAfterMs` adds a third idle start, the quiet start, with the same guidance and limits: once nothing
   * has been stored or selected for that long, a window with unreviewed history is reviewed, whatever the
   * cache estimate says (cacheTtlMs is not needed for it). `quietMinIntervalMs` (default 86400000, once a
   * day) is the least time between two quiet starts; `quietHours` [from, to] limits it to those whole local
   * hours of the Host (to excluded, wrapping past midnight when from > to); null or absent means any hour.
   * A restart forgets when the last quiet start was, so the first one after it waits only for quietAfterMs.
   * Its start notice carries the reason `idle-quiet`, and its writes the trigger `quiet`.
   *
   * `fold` (on by default beside v1TimelineFiles: true; an explicit true requires it) makes an Idle Review two passes.
   * Step 1 reviews the stretch with the ordinary limits: it writes its timeline page and, if needed, core pages, never
   * notes, and is credited. Step 2 follows at once, and only where there is work: it reviews no message and credits
   * nothing, has the guidance and limits of this object, and tidies the notes with a plan of its own. Ordinary turns run
   * beside it; what step 1 stored stays when it fails, and it is tried again. After a restart it is still done where the
   * last Idle Review's page is open. Its opening lists open timeline pages from the scan, reserving places for pages needing notes
   * and mixing the oldest with turns for later pages. It also lists notes/ pages over maxNoteBytes where sizes are
   * known. The plan may name in `"folded"` up to MAX_IDLE_REVIEW_FOLDED timeline pages it read in full and carried
   * into topic pages that link to them. Once the plan's other writes (notes, moves, deletes and core) are confirmed,
   * the Host rewrites each with `folded: true` in its frontmatter, at the base the pass read (read again first where
   * a move or delete of the plan rewrote its links). A pass that changes nothing (no_change), and step 1 whatever it put
   * in core, writes its own timeline page already `folded: true`, unless its final decision said `"idle_work": true` or
   * `"incomplete": true`, or it is step 1 or a Gap Review and did not answer `idle_work`: step 2 must then still weigh it.
   * False, or absent without v1TimelineFiles: nothing of it is sent or accepted, every
   * timeline page is written `folded: false`, and every request is as without it.
   *
   * With `fold`, a Pressure Review changes core only: what the topic pages should say comes in the decision's
   * `"for_notes"`, which the Host keeps on that pass's timeline page (under "For notes:", with `needs_notes: true` in
   * its frontmatter) and not in the record that opens the next window. Such a page stays unfolded, and the pass needs
   * no search before it decides. A Gap Review creates no page either: it adds to topic pages that exist, each up to
   * maxNoteBytes, and leaves the rest in `"for_notes"` the same way. Where the pass's page cannot be written (no date,
   * or it stands already), either writes topic pages as without `fold`.
   */
  v1IdleReview?: IdleReviewConfig;
  /**
   * A native pass whose private rounds outgrow the room under the Review ceiling folds its older rounds into
   * one note (agent-framework compactPrivateTail with context-manager's compactTranscript), instead of
   * ending at round-exceeds-ceiling, and a round the provider refuses as too long is folded and sent once
   * more. A page read only in a folded round is read again before a plan replaces it whole; a patch of it needs no
   * new read.
   * Used only where the installed framework and context manager have both functions; elsewhere the option
   * changes nothing. `mode: "ledger"` writes the summary from the Host's pass journal without a model.
   * A late Review (v1GapReview) folds its own rounds the same way, by its own route and under its own ceiling; its
   * opening message is never folded, and a held turn ends a fold. The trigger of
   * every pass is a share of the room above its opening message. A part of the source folded away before it was sent counts as unread.
   *
   * The conversation itself (window-compaction.ts), under v1AutoStart and for a late Review, with `mode: "model"`: where the
   * first request over the whole window is over the ceiling, or the provider refuses it as too long, the pass's model first
   * reads the oldest part of the window whole and writes a summary of it, which stands in the Review before the rest, word for
   * word; where that is not enough, the next part too. The parts end between exchanges and are sized by the room each request
   * leaves. No such parts, or a part whose summary fails: nothing is credited, and the window stays unreviewed with that reason.
   * `enabled: false`: no pass folds, and a window over the ceiling is not sent.
   */
  compaction?: NativeReviewCompactionConfig;
  /**
   * The model's own reasoning goes on from round to round of one Review (default false). Each request of a Review after
   * the first sends the earlier replies back; with this, the reasoning blocks of each go beside its text, as the provider
   * gave them (Anthropic: signed or redacted thinking; OpenAI Responses: encrypted reasoning items) and in the same place,
   * to the same model by the same route. For every kind of Review, the Timeline record written later (v1Handoff) included.
   * It turns no reasoning on: a Review reasons as the agent's own turns do, a Gap Review as its model does by default. A
   * reply without reasoning, one whose reasoning cannot be sent back, or one cut short goes back as its text alone.
   * The reasoning takes room under the Review ceiling and is counted there. The reasoning of all rounds so far leaves the
   * Review where a fold is due (compaction), where the request would be over the ceiling with it, and where the provider
   * refuses the request that holds it: that request is then sent once more without it, and that Review carries none from
   * there on. It is kept in memory for the Review only: no note, record, notice or log line of a Review holds any of it.
   * False: every request is as without the option.
   */
  carryReasoning?: boolean;
  /**
   * Optional allowed Review maximum budget (positive integer tokens).
   * Omitted: the configured ordinary context limit is the Review ceiling (with agent.mayPassHardLimit, a round that
   * nothing makes fit it may still be sent, up to the model's limit).
   * Supplied: an explicit Review-only ceiling used as given, below or above
   * the configured limit (e.g. 1000000; an example, not a default). A local
   * operator bound only: not bound to a provider, model or endpoint, asserts
   * no provider capacity, and cannot make a provider accept a request of
   * that size. Start timing still uses the configured limit. Never changes
   * the ordinary turn budget.
   */
  reviewCeilingTokens?: number;
  /**
   * Opt-in v1 same-context Review window (default false). Only a pass over
   * the whole ordinary request is a v1 window pass; a reduced leading-unit
   * view (blocked window, first round over the ceiling) stays the bounded
   * recovery lane with the prototype proof. With it:
   * - credit stands on the frozen offered boundary: the span's stored
   *   version is pinned before the request is assembled and must be
   *   unchanged on return and before every effect; every eligible stored row
   *   is a complete raw body of the compile the pass's frozen base was
   *   assembled from (same branch and sequence), compiled as exactly the
   *   stored version the pass reviews, and carried whole into that base
   *   (less only blank text the request sanitizer leaves out; any other
   *   assembly transformation credits nothing); the base and compile are
   *   unchanged since the opening; and every round reported its request
   *   untransformed. No wire-form proof.
   * - one compile-time exception, not assembly loss: on a compile that ran
   *   context-manager thinking binding, the resident's own stored reply whose
   *   only omission is its own Anthropic signed reasoning (a `thinking` block
   *   with a signature, or `redacted_thinking` without a Responses item) is
   *   credited although that body is not complete in the request. Only when
   *   it is one unsharded occurrence of a row owned by the resident; the
   *   occurrence that compile read before the strip, opaque carrier
   *   included, is the pinned row (a local digest taken in the opening's own
   *   single dry-run select; never decoded, quoted or reinserted); every
   *   other block is offered unchanged in order with at least one visible
   *   block; and each of its tool calls/results has exactly one counterpart
   *   in the frozen offered request, call before result, no competing
   *   same-id occurrence there, carried from a row of the reviewed span.
   *   Anything else (unsigned or foreign reasoning, any visible, tool call or
   *   result loss, a reasoning block left out during assembly, no or several
   *   reads) credits nothing. The credit says what was offered, not what the
   *   model attended to.
   * - a stored reply carrying Anthropic signed `thinking` or
   *   `redacted_thinking` blocks is eligible: those blocks are sent intact in
   *   the frozen base (or left out only under the exception above) and never
   *   quoted to the Host.
   * - the pass holds the resident's ordinary starts for its whole length
   *   (AF `openPrivateMainRound` with `holdOrdinaryStarts`, taken when the
   *   request is assembled, released when the pass settles): a wake that
   *   arrives meanwhile is stored at ingress and its turn starts once the
   *   hold ends, with no further ingress. Rows stored meanwhile lie after the
   *   frozen boundary, are retained, and are never credited by it. An AF
   *   without the hold gives no v1 pass (declined, nothing sent). When the
   *   hold ends early (its timeout, stop), the pass makes no further send,
   *   read, write or credit.
   * - after a credited pass (no_change included) the next ordinary select
   *   starts a new window right after the boundary that pass credited (not a
   *   later bounded-recovery frontier) only where that exact
   *   boundary is a safe coherent cut (holds, uncertain effects, atomic
   *   units) and the tail fits: the pending core (if any) activates and the
   *   window keeps only the intact unreviewed tail and queued input.
   * Not available with `pilotItinerary`.
   */
  v1Window?: boolean;
  /**
   * v1 window only: the bound on the ordinary-start hold a pass takes, in
   * milliseconds (integer, 1 to 2147483647; default 600000). Pick it above
   * a whole pass, rounds, reads and writes included: when it runs out the
   * parked wake starts and the pass is withdrawn.
   */
  v1HoldTimeoutMs?: number;
  /**
   * Opt-in automatic start policy for the v1 window (default false; requires
   * `v1Window: true`). Without it the start rules above are unchanged. With
   * it a whole-window v1 pass (not manual, not bounded recovery) starts by
   * itself on one reason only, the Pressure Review: the assembled
   * ordinary request (system, tools and messages, as estimated) reaches the
   * hold (v1OrdinaryAdmissionCap: the configured ordinary context limit less the
   * longest reply and a margin; with `v1Snapshot` it starts in the background at
   * `v1PressureStartPercent`, default 60). No planning margin
   * (`startHeadroomTokens`) or Review reserve is added to the request, and a
   * Review-only ceiling does not move the threshold; whether the pass fits
   * that ceiling is checked separately, as before. The legacy reserve and
   * idle-only starts do not apply to these windows.
   *
   * The second contracted reason, idle + approaching cache TTL, begins only
   * on the operator's estimate (`cacheTtlMs`, `cacheTtlMarginMs`): the host
   * has no evidence associating a provider cache entry with this request
   * lineage, nor of when its TTL began. Without the estimate the start is
   * withheld and the assessment reports `idleStart: 'cache-expiry-unknown'`;
   * with it, why it has not begun (V1IdleStartFact).
   *
   * An actual automatic start (the pass began) is announced once with its
   * reason (ops notice `bundle-native-review-started`), best effort.
   *
   * The size measured, for this start and for ordinary admission: the last
   * ordinary provider call's reported input (fresh + cache write + cache
   * read, as AF reports it per call through `reportRealInputTokens`) plus the
   * estimate of the messages after that call's request, where the request
   * measured opens with that one unchanged: same window, route, model,
   * settings, system and tools in order, and every message or wire item.
   * Otherwise (a new window, a restart, an edited row, input held out of the
   * call, no reported usage, a route whose usage convention is not declared, a
   * tool loop's later call on a route other than OpenAI Responses) the
   * assembled request's estimate is used. The pass's rounds are measured
   * the same way, on the reading held when it opened.
   *
   * So after a Claude turn that called a tool, the next start and any Review
   * before it are measured wholly at context-manager's price: the turn's last
   * call reports its input, but the messages of that call are not shown to
   * the guard, and an earlier call's reading does not stand in for it. The
   * next turn's opening call gives a reading again, which holds if that turn
   * calls no tool.
   *
   * Ordinary admission (with an AF that asks a strategy's
   * `admitAssembledRequest`): an ordinary turn start measured over
   * the cap (v1OrdinaryAdmissionCap) is refused before transport; AF parks
   * it in its budget hold, with its wake kept, no error policy and no retry.
   * Equal to the cap fits. The first refusal captures boundary B: the end
   * of the last complete unit holding the resident's own reply, before the
   * held incoming input. A bounded pressure episode then reviews the
   * assembled ordinary context from the anchor through B (the same private
   * opener, under the v1 hold) plus the Host instruction. Success credits
   * through B and moves the window to the row after B. Failure, refusal,
   * timeout, an unconfirmed write or no start: bounded attempts, then a gap
   * (from, through, reason, time) is persisted and the window moves past B
   * without credit; an unconfirmed write is never retried. Rows are never
   * deleted; the held input and later input stay in the window. With no
   * complete unit before the held input, or no coherent cut at B, the turn
   * stays held and the specific outcome is reported. The episode and any
   * pending move are persisted and resume after a restart. No answered-input
   * evidence is required. Later tool rounds and idle + cache TTL are separate.
   *
   * An ordinary select that finds the window already over the ordinary room
   * (the configured limit less the reply reserve) with no safe reviewed cut,
   * before the admission runs (one large input, say), takes the same hold
   * and episode (notice basis `ordinary-room`), never the legacy rollover
   * block. Where the input held after B is by itself over that room, or no
   * complete unit precedes held input that is over the cap, no window can
   * carry it: the next window starts at the longest suffix of its whole units
   * that the ordinary admission takes (the newest one always) and the older
   * held input is moved past as a recorded gap (`review-not-started`,
   * `held-input-skipped`): no Review reads it, no credit is given, nothing
   * is deleted. That window opens with one fixed note, after the system
   * pack, saying earlier messages were left out; it names `history--search`
   * only when the recipe enables the history module. A unit here is a tool
   * exchange or every row of one stored body (its shards). The window is
   * moved for a waiting turn only on AF's positive record that it is an
   * initial ordinary start refused at the admission
   * (`getBudgetHoldWitness().initialAssembledWakeRows` is a list, no own
   * rows, the same hold still standing), or where no turn waits and this
   * process parked none (after a restart). A start refused at its compile
   * (the window's rows over the room), a continuation, a retry and a
   * re-hold carry no such record, so in that process the turn stays held;
   * empty own rows are not taken as one. The turn also stays held, with
   * nothing recorded or moved, where nothing can be skipped: the newest
   * unit does not pass the admission by itself, an unanswered tool call
   * runs to the window's end, or a write awaits reconciliation. The reasons
   * are `held-input-exceeds-room` and `held-input-exceeds-cap` as before; a
   * row stored after such a stop makes recovery look once more. A recipe whose cap is not below that room
   * (contextBudgetTokens - maxTokens) is refused at load, and so is one whose
   * cap plus the suffix, output (at least the reply allowance) and lookup
   * reserves exceeds the Review ceiling (review-room.ts).
   *
   * Where the pressure view (reviewed rows kept as context) is over the Review
   * ceiling, the episode reviews the unreviewed rows after the credited
   * frontier through B as a bounded follow-up source instead; a follow-up that
   * credits only a leading part is followed up again while attempts remain.
   */
  v1AutoStart?: boolean;
  /**
   * Total automatic Review attempts in one v1 ordinary admission pressure
   * episode (including the first assessment and passes that fail to start).
   * Requires v1AutoStart and an integer from 1 to 10. The local prototype
   * uses 2 when omitted; this is not a policy default. The count resets on
   * ordinary admission, not on ingress, backlog change, or credit. It is
   * persisted with the episode, so a restart does not reset it.
   */
  v1PressureMaxAttempts?: number;
}

/** How many updates one plan of an ordinary native Review may carry (review-runner MAX_NATIVE_PLAN_UPDATES). */
export const ORDINARY_REVIEW_PLAN_UPDATES = 4;
/** nativeReview.compaction as a recipe writes it. */
export interface NativeReviewCompactionConfig {
  enabled?: boolean;
  /** Fold when the next round's request plus output reserve passes this share of the room above the opening message (default 0.85). */
  triggerFraction?: number;
  /**
   * Rounds kept verbatim at the end of the tail (default 2). A request that is over the ceiling with these kept
   * is folded with fewer, down to none, before the pass stops. A request the provider refuses as too long is folded
   * and sent again once a pass, with the most rounds whose fold leaves it smaller and under the ceiling: the
   * provider's own limit is not known, so that request may be refused too, and then the pass ends (`round-failed`)
   * with no further fold.
   */
  keepRecentRounds?: number;
  /** The most a summary may take (default 16000). Less where the Review ceiling leaves little room (summaryRoomTokens). */
  summaryMaxTokens?: number;
  /**
   * 'model' (default): the pass's own model writes the summary (so the fold reuses the pass's prompt cache),
   * the pass journal as its fallback. Its window is the one the provider declares for that model
   * (membrane's limits table), else the Review ceiling (reviewCeilingTokens, else contextBudgetTokens).
   * 'ledger': the journal only.
   */
  mode?: 'model' | 'ledger';
}

/** nativeReview.compaction resolved (present only when enabled). */
export interface ResolvedNativeReviewCompactionConfig {
  triggerFraction: number;
  keepRecentRounds: number;
  summaryMaxTokens: number;
  mode: 'model' | 'ledger';
}

/** nativeReview.v1IdleReview: the most its limits may be set to. */
export const MAX_IDLE_REVIEW_PLAN_UPDATES = 16;

/** nativeReview.v1IdleReview as a recipe writes it. */
export interface IdleReviewConfig {
  instructions?: string;
  maxPlanUpdates?: number;
  quietAfterMs?: number;
  quietMinIntervalMs?: number;
  quietHours?: [number, number] | null;
  fold?: boolean;
}

/** nativeReview.v1IdleReview resolved: the limits of an idle pass, and its guidance when given. */
export interface ResolvedIdleReviewConfig {
  instructions?: string;
  maxPlanUpdates: number;
  /** The quiet start (quietAfterMs set): how long nothing happened, how seldom it may start, and in which local hours. */
  quiet?: { afterMs: number; minIntervalMs: number; hours?: [number, number] };
  /** nativeReview.v1IdleReview.fold: an Idle Review is two passes, the second of which folds timeline pages into topic pages (default beside v1TimelineFiles). */
  fold?: true;
}

/** nativeReview.v1IdleReview.fold: the most timeline pages one idle plan may list in "folded". */
export const MAX_IDLE_REVIEW_FOLDED = 20;
/** facts: the most pages of facts one plan may write: one for each row and each name a Review may give (facts-write.ts), and the names page; with `rules` one for each event and each rule too (rules-write.ts). */
export const MAX_FACTS_WRITES = 591;
/**
 * The most operations one write journal records: the updates of the largest plan, its timeline page, its folds and its pages of
 * facts. A journal with more is not read back, and the plan it stands for, cut off by a crash or a stop, is then never settled.
 */
export const MAX_REVIEW_WRITE_JOURNAL_OPS = MAX_IDLE_REVIEW_PLAN_UPDATES + 1 + MAX_IDLE_REVIEW_FOLDED + MAX_FACTS_WRITES;

/** nativeReview.v1IdleReview.quietAfterMs and quietMinIntervalMs: the least and the most they may be set to. */
export const MIN_QUIET_IDLE_MS = 60_000;
export const MAX_QUIET_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
/** nativeReview.v1IdleReview.quietMinIntervalMs when the recipe sets quietAfterMs alone: once a day. */
export const DEFAULT_QUIET_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface ResolvedNativeReviewConfig {
  /** Headless Haiku Pilot only: once, after two committed ordinary exchanges. */
  pilotItinerary?: boolean;
  pilotZulip?: PilotZulip;
  enabled: boolean;
  suffixReserveTokens: number;
  lookupReserveTokens: number;
  /** Undefined: the native request's own maxTokens (4096 without one). Never below that allowance. */
  outputReserveTokens?: number;
  startHeadroomTokens: number;
  /** Idle start delay; absent: the pass starts on the pressure threshold only. */
  idleDelayMs?: number;
  /** v1AutoStart: the estimated cache TTL and the margin before it (NativeReviewConfig.cacheTtlMs); set together. */
  cacheTtlMs?: number;
  cacheTtlMarginMs?: number;
  /** v1AutoStart + cacheTtlMs: the early, unheld start (NativeReviewConfig.v1EarlyIdleMs), and its size where the recipe names one (v1EarlyStartPercent / 100). */
  v1EarlyStartFraction?: number;
  v1EarlyIdleMs?: number;
  /** NativeReviewConfig.v1PressureStartPercent; absent: the soft limit, or DEFAULT_V1_PRESSURE_START_PERCENT without one. */
  v1PressureStartPercent?: number;
  /** v1AutoStart: Review's handoff opens the next window (NativeReviewConfig.v1Handoff). */
  v1Handoff?: true;
  /** v1Handoff: one wake by the Host for the window a handoff opens, and when (NativeReviewConfig.v1HandoffWake). */
  v1HandoffWake?: 'always' | 'hint';
  /** v1EarlyStartFraction: the early pass goes on beside ordinary turns (NativeReviewConfig.v1Snapshot). */
  v1Snapshot?: true;
  /** v1Snapshot: a round of the pass is sent beside an ordinary turn alive (NativeReviewConfig.v1SnapshotBeside). */
  v1SnapshotBeside?: true;
  /** v1AutoStart: whole turns the next window keeps, after a credited Review and after a failed pressure Review (NativeReviewConfig.v1CarryTurnsPercent / 100). */
  v1CarryTurnsFraction?: number;
  /** v1AutoStart: credited stretches and gaps are recorded in the timeline (NativeReviewConfig.v1Timeline). */
  v1Timeline?: true;
  /** v1Timeline: the resident can read the timeline with the module's tool (NativeReviewConfig.v1TimelineTool). */
  v1TimelineTool?: true;
  /** v1Timeline: each Review also writes its own timeline page into the bundle (NativeReviewConfig.v1TimelineFiles). */
  v1TimelineFiles?: true;
  /** v1TimelineFiles: the moved window opens with the credited pass's timeline page (NativeReviewConfig.v1LatestTimelineEntry). */
  v1LatestTimelineEntry?: true;
  /** v1Timeline: gaps of the timeline get a late Review while the resident is idle (NativeReviewConfig.v1GapReview). */
  v1GapReview?: true;
  /** v1GapReview: the late Review's own model and provider (NativeReviewConfig.v1GapReviewModel). */
  v1GapReviewModel?: string;
  v1GapReviewProvider?: string;
  /** v1GapReview: the late Review's own request ceiling (NativeReviewConfig.v1GapReviewCeilingTokens). */
  v1GapReviewCeilingTokens?: number;
  /**
   * The most UTF-8 bytes of one notes/ or core/ page an ordinary or idle Review may write (NativeReviewConfig.maxNoteBytes).
   * Set whenever nativeReview is enabled; absent when it is disabled, or in the pilot itinerary unless the recipe sets it.
   */
  maxNoteBytes?: number;
  /** v1Handoff with v1Timeline: the recipe's guidance for the record line (NativeReviewConfig.v1TimelineHandoffInstructions). */
  v1TimelineHandoffInstructions?: string;
  /** v1AutoStart: guidance and limits of the idle starts (NativeReviewConfig.v1IdleReview). */
  v1IdleReview?: ResolvedIdleReviewConfig;
  /** NativeReviewConfig.compaction, when enabled. */
  compaction?: ResolvedNativeReviewCompactionConfig;
  /** The reasoning of a Review's replies goes back in its later rounds (NativeReviewConfig.carryReasoning). */
  carryReasoning?: true;
  reviewCeilingTokens?: number;
  /** v1 same-context Review window (NativeReviewConfig.v1Window); absent: the prototype semantics. */
  v1Window?: boolean;
  /** With v1Window: the ordinary-start hold's bound (default DEFAULT_V1_HOLD_TIMEOUT_MS). */
  v1HoldTimeoutMs?: number;
  /** v1 automatic start policy (NativeReviewConfig.v1AutoStart); absent: unchanged start rules. */
  v1AutoStart?: true;
  /** Omitted by legacy resolved configs; the strategy validates or defaults it at construction. */
  v1PressureMaxAttempts?: number;
}

/**
 * The largest soft target for kept turns (nativeReview.v1CarryTurnsPercent / 100), and the most the newest one alone
 * may be after a credited Review.
 */
export const V1_CARRY_TURNS_MAX_FRACTION = 0.25;

/** Default bound on a v1 pass's ordinary-start hold (nativeReview.v1HoldTimeoutMs). */
export const DEFAULT_V1_HOLD_TIMEOUT_MS = 600_000;
/** The largest whole percent of nativeReview.v1CarryTurnsPercent (V1_CARRY_TURNS_MAX_FRACTION). */
export const V1_CARRY_TURNS_MAX_PERCENT = 25;
/** AF's largest hold (PRIVATE_PASS_HOLD_MAX_TIMEOUT_MS, Node's timer range). */
const MAX_V1_HOLD_TIMEOUT_MS = 2_147_483_647;


export interface BundleMemoryConfig {
  /** Absolute or recipe-resolved path to the agent's bundle root directory. */
  bundlePath: string;
  /**
   * SHA-256 hex digest of the versioned dna/ manifest. Required without `gitPublication`. With it the DNA is what the
   * bundle has committed, a later commit is taken up in the next window, and a digest here is ignored.
   */
  dnaSha256?: string;
  /** Optional maxMessageTokens forwarded to ContextStrategy.maxMessageTokens. */
  maxMessageTokens?: number;
  /** Ops alert kind emitted when verified DNA cannot be loaded/injected. */
  dnaAlertKind?: string;
  /** Opt-in mandatory Read-Before-Write Memory Review loop (default: disabled). */
  readBeforeWrite?: ReadBeforeWriteConfig | false;
  /**
   * Optional recipe-supplied Memory Review strategy guidance (plain prose:
   * what to retain, how to weigh relevance and contradictions, when an update
   * is warranted versus no change). Trusted operator text, inserted verbatim
   * into the Read-Before-Write Review request only, after the Host-owned
   * protocol. It is not a template and cannot replace the Host's JSON
   * protocol, read-before-write requirements, limits or write/credit rules.
   * Requires `readBeforeWrite.enabled: true`. Default: none.
   */
  /**
   * The recipe's own wording for the Memory Review texts, by key (`bun scripts/bundle-memory-prompts.ts` prints
   * every key with its default). A key left out keeps the Host's text; an unknown key, an unknown {placeholder}
   * or a text without its required words refuses the recipe.
   */
  prompts?: Record<string, unknown>;
  reviewInstructions?: string;
  /** Opt-in native private Review prototype (default: disabled). See NativeReviewConfig. */
  nativeReview?: NativeReviewConfig | false;
  /**
   * Opt-in ordinary-turn connectors beside `memory`, keyed by resolved
   * connector id: `{ "zulip": { "kind": "zulip" }, "shell": { "kind": "shell" } }`.
   * Kinds `zulip` and `shell` (stock terminal-sessions, see SHELL_TRUST).
   * Default: none.
   */
  ordinaryConnectors?: Record<string, { kind: 'zulip' | 'shell' | 'open' }>;
  /**
   * Owner-authorized adoption of a deliberate DNA and/or core edit at the
   * next start, without resetting the stored memory state. Each part names
   * the exact old and new binding; see OwnerAdoptionConfig. Default: none
   * (a stored DNA binding or confirmed core that differs is refused).
   */
  ownerAdoption?: OwnerAdoptionConfig;
  /**
   * Review writes only by OKFy's Git publication (publication-link.ts): each attempt is recorded in the resident's
   * store before a ref moves, and an interrupted one is settled from that record without an operator. It needs an
   * OKFy adapter that offers it; with one that does not, Review writes nothing. Each ordinary notes read is then
   * answered from the one commit the checked-out branch names when it is asked (main-reads.ts). Default false.
   */
  gitPublication?: boolean;
  /**
   * Facts (facts.ts): values that change are kept as dated rows on pages of the type `facts`, one for each subject under notes/facts/,
   * and the Host works out what holds now. A Review of any kind gives the rows with its decision and the Host writes the pages
   * (facts-write.ts); step 2 of an Idle Review also settles what is not clear (so it needs nativeReview.v1IdleReview.fold). The agent's
   * search says what holds beside its hits, and memory--facts answers exact questions (facts-tool.ts). The bundle has to declare the type:
   * the first start with the option on adds that in a commit of its own (facts-turn-on.ts), or does not start. With the option off nothing of this is asked, sent or checked, and
   * those pages are notes like any other. Default false.
   */
  facts?: boolean;
  /**
   * Rules over the facts (rules.ts; needs `facts`): a Review also gives events, dated rows of what happened, and rules, Datalog with the
   * words of the Event Calculus, and the Host writes both: events on the pages of facts, rules in code blocks on pages of the type `rules`,
   * one for each topic under notes/rules/. The Host works out what follows, tells it beside the facts of a search, answers the tool
   * memory--rules, and at the time that a rule `remind(...) on T` or `alarm(...) on T` gives wakes the agent, who tells the person
   * (reminders.ts). A conclusion permits nothing. The bundle has to declare the type `rules` too. Default false.
   */
  rules?: boolean;
}

/**
 * One owner edit an owner authorizes for exactly one stored state: the
 * active generation it applies to and, per edited part, the exact old and
 * new binding. Applied all or nothing at a start whose stored state differs
 * from the bundle; refused (nothing saved) unless the state is exactly that
 * one, settled (no pending generation, owed v1 move, v1 pressure episode or
 * Review write hold) and the identical grant was never adopted before. A
 * state that already matches the bundle ignores it. Startup only, under the
 * operator's exclusive custody of the bundle (see the pilot README).
 */
export interface OwnerAdoptionConfig {
  /** The stored active generation (`gen.N`) the edit is authorized for. */
  generation: `gen.${number}`;
  /**
   * `from`: the stored state's DNA manifest digest. `to`: the edited
   * manifest's digest, which must equal the recipe's `dnaSha256` pin.
   */
  dna?: { from: string; to: string };
  /**
   * `from`: the state's confirmed core snapshot digest. `to`: the core
   * snapshot digest of `commit`'s tree under the verified DNA. `commit`: the
   * bundle's full HEAD commit; `core/` on disk must hold exactly its files
   * and bytes (nothing uncommitted, untracked, ignored or dot-named). Staged
   * as the next pending generation: it is activated at the next real rollover.
   */
  core?: { from: string; to: string; commit: string };
}

export interface ResolvedBundleMemoryConfig {
  bundlePath: string;
  /** Absent under gitPublication: nothing pins the DNA there (dna-in-use.ts). */
  dnaSha256?: string;
  maxMessageTokens?: number;
  dnaAlertKind: string;
  readBeforeWrite: ResolvedReadBeforeWriteConfig;
  /** Present only when the recipe supplied it (and Read-Before-Write is enabled). */
  reviewInstructions?: string;
  /** The recipe's Review texts by dotted key; present only when it overrode at least one. */
  prompts?: Readonly<Record<string, string>>;
  nativeReview: ResolvedNativeReviewConfig;
  ordinaryConnectors: ResolvedOrdinaryConnectors;
  /** Present only when the recipe supplied it. */
  ownerAdoption?: OwnerAdoptionConfig;
  /** Present only when the recipe turned it on. */
  gitPublication?: true;
  /** Present only when it is turned on. */
  facts?: true;
  rules?: true;
}

export const DEFAULT_DNA_ALERT_KIND = 'bundle-dna-unavailable';
/** Ops alert kind emitted while ordinary turns are paused (and its `-clear` when they resume). */
export const DEFAULT_ROLLOVER_ALERT_KIND = 'bundle-rollover-blocked';

/**
 * Limits of a Review pass that were removed: the Review ceiling and the room a fold gives back bound a pass now.
 * A recipe that still sets one starts as before; the value is not read (retiredLimitsOf names it to the operator).
 */
const RETIRED_LIMITS: ReadonlySet<string> = new Set([
  'readBeforeWrite.maxReadCalls', 'readBeforeWrite.maxRounds',
  'nativeReview.v1IdleReview.maxReadCalls', 'nativeReview.v1IdleReview.maxRounds', 'nativeReview.v1IdleReview.maxShowChars',
  'nativeReview.compaction.maxCompactions',
]);
const isRetiredLimit = (option: string): boolean => RETIRED_LIMITS.has(option);

/** The removed limits a recipe's config still sets, by their full option names. */
export function retiredLimitsOf(raw: Record<string, unknown>): string[] {
  return [...RETIRED_LIMITS].filter((option) => {
    let at: unknown = raw;
    for (const part of option.split('.')) {
      if (typeof at !== 'object' || at === null || Array.isArray(at)) return false;
      at = (at as Record<string, unknown>)[part];
    }
    return at !== undefined;
  });
}

const READ_BEFORE_WRITE_KEYS = new Set([
  'enabled',
  'maxQueryHits',
  'maxQueryTokens',
  'maxShowChars',
]);

/** Upper bound on recipe Review guidance, in UTF-16 code units after trimming. */
export const MAX_REVIEW_INSTRUCTIONS_CHARS = 4000;

/**
 * Validates optional recipe Review guidance. Errors never echo the supplied
 * text. Guidance is accepted only with Read-Before-Write enabled.
 */
function resolveReviewInstructions(raw: unknown, readBeforeWrite: ResolvedReadBeforeWriteConfig): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new Error('bundle-memory reviewInstructions must be a string');
  }
  const text = raw.trim();
  if (!text) {
    throw new Error('bundle-memory reviewInstructions must not be blank');
  }
  if (text.length > MAX_REVIEW_INSTRUCTIONS_CHARS) {
    throw new Error(
      `bundle-memory reviewInstructions must be at most ${MAX_REVIEW_INSTRUCTIONS_CHARS} characters (got ${text.length})`,
    );
  }
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) {
    throw new Error('bundle-memory reviewInstructions must not contain control characters other than newline and tab');
  }
  if (!readBeforeWrite.enabled) {
    throw new Error(
      'bundle-memory reviewInstructions requires readBeforeWrite.enabled: true',
    );
  }
  return text;
}

function boundedSafeIntOption(
  raw: unknown,
  optionName: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new Error(`bundle-memory ${optionName} must be an integer between ${min} and ${max}`);
  }
  return raw;
}

/** Shared by raw recipe resolution and the exported strategy constructor. */
export function resolveV1PressureMaxAttempts(raw: unknown): number {
  return boundedSafeIntOption(raw, 'nativeReview.v1PressureMaxAttempts', 2, 1, 10);
}

function resolveReadBeforeWriteConfig(raw: unknown): ResolvedReadBeforeWriteConfig {
  if (raw === undefined || raw === false) {
    return { enabled: false };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('bundle-memory readBeforeWrite must be false or a configuration object');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!READ_BEFORE_WRITE_KEYS.has(key) && !isRetiredLimit(`readBeforeWrite.${key}`)) {
      throw new Error(`bundle-memory readBeforeWrite does not accept unknown option "${key}"`);
    }
  }
  if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') {
    throw new Error('bundle-memory readBeforeWrite.enabled must be a boolean');
  }
  const maxQueryHits = boundedSafeIntOption(
    obj.maxQueryHits,
    'readBeforeWrite.maxQueryHits',
    DEFAULT_READ_BEFORE_WRITE_LIMITS.maxQueryHits,
    1,
    20,
  );
  const maxQueryTokens = boundedSafeIntOption(
    obj.maxQueryTokens,
    'readBeforeWrite.maxQueryTokens',
    DEFAULT_READ_BEFORE_WRITE_LIMITS.maxQueryTokens,
    200,
    4000,
  );
  const maxShowChars = boundedSafeIntOption(
    obj.maxShowChars,
    'readBeforeWrite.maxShowChars',
    DEFAULT_READ_BEFORE_WRITE_LIMITS.maxShowChars,
    500,
    32000,
  );
  if (obj.enabled !== true) {
    return { enabled: false };
  }
  return {
    enabled: true,
    maxQueryHits,
    maxQueryTokens,
    maxShowChars,
  };
}

/** nativeReview.maxNoteBytes bounds: room for frontmatter, and the Host's own update limit. */
export const MIN_NOTE_BYTES = 512;
export const MAX_NOTE_BYTES = 256 * 1024;
/** nativeReview.maxNoteBytes when an enabled nativeReview omits it. */
export const DEFAULT_MAX_NOTE_BYTES = 8 * 1024;

const NATIVE_REVIEW_KEYS = new Set([
  'enabled',
  'suffixReserveTokens',
  'lookupReserveTokens',
  'outputReserveTokens',
  'startHeadroomTokens',
  'idleDelayMs',
  'cacheTtlMs',
  'cacheTtlMarginMs',
  'v1EarlyStartPercent',
  'v1EarlyIdleMs',
  'v1PressureStartPercent',
  'v1Handoff',
  'v1HandoffWake',
  'v1Snapshot',
  'v1SnapshotBeside',
  'v1CarryTurnsPercent',
  'v1Timeline',
  'v1TimelineTool',
  'v1TimelineFiles',
  'v1LatestTimelineEntry',
  'v1TimelineHandoffInstructions',
  'v1IdleReview',
  'compaction',
  'carryReasoning',
  'v1GapReview',
  'v1GapReviewModel',
  'maxNoteBytes',
  'v1GapReviewProvider',
  'v1GapReviewCeilingTokens',
  'reviewCeilingTokens',
  'v1Window',
  'v1HoldTimeoutMs',
  'v1AutoStart',
  'v1PressureMaxAttempts',
  'pilotItinerary',
  'pilotZulip',
]);

/**
 * nativeReview options the Host no longer has. A recipe may still carry one with the value that meant "off"
 * (listed here): it is accepted and ignored, so an older recipe keeps loading. Any other value asked for the
 * removed behaviour and is refused with the reason.
 */
const RETIRED_NATIVE_REVIEW_KEYS: Readonly<Record<string, { off: readonly unknown[]; refusal: (value: unknown) => string }>> = {
  signedThinkingWitness: {
    off: [false],
    refusal: () => 'was removed with the signed-thinking wire witness diagnostic; remove it from the recipe',
  },
  v1GapCoreReview: {
    off: [false, null],
    refusal: () => 'was removed with the Gap Review of core (a Gap Review writes notes/ only); remove it from the recipe',
  },
  v1EarlyStartFraction: { off: [null], refusal: (value) => percentFormRefusal('v1EarlyStartPercent', value) },
  v1CarryTurnsFraction: { off: [null], refusal: (value) => percentFormRefusal('v1CarryTurnsPercent', value) },
};

/** The fraction forms of the two percent options are gone: say which integer to write instead. */
function percentFormRefusal(percentKey: string, value: unknown): string {
  const percent = typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : undefined;
  return `was removed: write ${percentKey}${percent !== undefined ? `: ${percent}` : ''} (a whole percent of the context limit) instead`;
}

const IDLE_REVIEW_KEYS = new Set(['instructions', 'maxPlanUpdates', 'quietAfterMs', 'quietMinIntervalMs', 'quietHours', 'fold']);
const COMPACTION_KEYS = new Set(['enabled', 'triggerFraction', 'keepRecentRounds', 'summaryMaxTokens', 'mode']);

/** nativeReview.compaction (see NativeReviewConfig): on unless the recipe says `enabled: false` (then undefined). */
function resolveNativeCompaction(raw: unknown): ResolvedNativeReviewCompactionConfig | undefined {
  const name = 'bundle-memory nativeReview.compaction';
  if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) throw new Error(`${name} must be a configuration object`);
  const obj = (raw ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!COMPACTION_KEYS.has(key) && !isRetiredLimit(`nativeReview.compaction.${key}`)) throw new Error(`${name} does not accept unknown option "${key}"`);
  }
  if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') throw new Error(`${name}.enabled must be a boolean`);
  let triggerFraction = 0.85;
  if (obj.triggerFraction !== undefined) {
    if (typeof obj.triggerFraction !== 'number' || !Number.isFinite(obj.triggerFraction) ||
        obj.triggerFraction < 0.1 || obj.triggerFraction > 1) {
      throw new Error(`${name}.triggerFraction must be a number from 0.1 to 1`);
    }
    triggerFraction = obj.triggerFraction;
  }
  if (obj.mode !== undefined && obj.mode !== 'model' && obj.mode !== 'ledger') {
    throw new Error(`${name}.mode must be "model" or "ledger"`);
  }
  const resolved: ResolvedNativeReviewCompactionConfig = {
    triggerFraction,
    keepRecentRounds: boundedSafeIntOption(obj.keepRecentRounds, 'nativeReview.compaction.keepRecentRounds', 2, 0, 8),
    summaryMaxTokens: boundedSafeIntOption(obj.summaryMaxTokens, 'nativeReview.compaction.summaryMaxTokens',
      MAX_COMPACTION_SUMMARY_TOKENS, 256, MAX_COMPACTION_SUMMARY_TOKENS),
    mode: obj.mode === 'ledger' ? 'ledger' : 'model',
  };
  return obj.enabled === false ? undefined : resolved;
}

/** nativeReview.v1IdleReview (see NativeReviewConfig). Undefined when the option is not set. */
function resolveIdleReview(
  raw: unknown,
  readBeforeWrite: ResolvedReadBeforeWriteConfig,
  v1AutoStart: boolean,
  v1TimelineFiles = false,
): ResolvedIdleReviewConfig | undefined {
  if (raw === undefined) return undefined;
  const name = 'bundle-memory nativeReview.v1IdleReview';
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${name} must be a configuration object`);
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (!IDLE_REVIEW_KEYS.has(key) && !isRetiredLimit(`nativeReview.v1IdleReview.${key}`)) throw new Error(`${name} does not accept unknown option "${key}"`);
  }
  // quietHours: null is the same as absent.
  if (!keys.some((key) => obj[key] !== undefined && !(key === 'quietHours' && obj[key] === null))) {
    throw new Error(`${name} must set at least one of instructions, maxPlanUpdates, quietAfterMs, fold`);
  }
  if (!v1AutoStart) throw new Error(`${name} requires v1AutoStart: true`);
  if (!readBeforeWrite.enabled) throw new Error(`${name} requires readBeforeWrite.enabled: true`);
  if (obj.fold !== undefined && typeof obj.fold !== 'boolean') throw new Error(`${name}.fold must be a boolean`);
  if (obj.fold === true && !v1TimelineFiles) {
    throw new Error(`${name}.fold requires v1TimelineFiles: true (an idle pass folds the timeline pages the Host writes)`);
  }
  let instructions: string | undefined;
  if (obj.instructions !== undefined) {
    if (typeof obj.instructions !== 'string') throw new Error(`${name}.instructions must be a string`);
    const text = obj.instructions.trim();
    if (!text) throw new Error(`${name}.instructions must not be blank`);
    if (text.length > MAX_REVIEW_INSTRUCTIONS_CHARS) {
      throw new Error(`${name}.instructions must be at most ${MAX_REVIEW_INSTRUCTIONS_CHARS} characters (got ${text.length})`);
    }
    if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) {
      throw new Error(`${name}.instructions must not contain control characters other than newline and tab`);
    }
    instructions = text;
  }
  // Omitted: on where the Host writes the timeline pages an idle pass folds, off where it does not.
  const fold = obj.fold === undefined ? v1TimelineFiles : obj.fold;
  const quiet = resolveQuietStart(obj, name);
  return {
    ...(instructions !== undefined ? { instructions } : {}),
    maxPlanUpdates: boundedSafeIntOption(obj.maxPlanUpdates, 'nativeReview.v1IdleReview.maxPlanUpdates',
      ORDINARY_REVIEW_PLAN_UPDATES, ORDINARY_REVIEW_PLAN_UPDATES, MAX_IDLE_REVIEW_PLAN_UPDATES),
    ...(quiet ? { quiet } : {}),
    ...(fold ? { fold: true as const } : {}),
  };
}

/**
 * nativeReview.v1IdleReview.quietAfterMs, quietMinIntervalMs and quietHours (see NativeReviewConfig). Undefined
 * when quietAfterMs is not set; the other two are refused without it. quietHours null is the same as absent.
 */
function resolveQuietStart(obj: Record<string, unknown>, name: string): ResolvedIdleReviewConfig['quiet'] {
  if (obj.quietAfterMs === undefined) {
    if (obj.quietMinIntervalMs !== undefined) throw new Error(`${name}.quietMinIntervalMs requires quietAfterMs`);
    if (obj.quietHours !== undefined && obj.quietHours !== null) throw new Error(`${name}.quietHours requires quietAfterMs`);
    return undefined;
  }
  const afterMs = boundedSafeIntOption(obj.quietAfterMs, 'nativeReview.v1IdleReview.quietAfterMs',
    MIN_QUIET_IDLE_MS, MIN_QUIET_IDLE_MS, MAX_QUIET_IDLE_MS);
  const minIntervalMs = boundedSafeIntOption(obj.quietMinIntervalMs, 'nativeReview.v1IdleReview.quietMinIntervalMs',
    DEFAULT_QUIET_MIN_INTERVAL_MS, MIN_QUIET_IDLE_MS, MAX_QUIET_IDLE_MS);
  let hours: [number, number] | undefined;
  if (obj.quietHours !== undefined && obj.quietHours !== null) {
    const raw = obj.quietHours;
    const hour = (h: unknown) => typeof h === 'number' && Number.isSafeInteger(h) && h >= 0 && h <= 23;
    if (!Array.isArray(raw) || raw.length !== 2 || !hour(raw[0]) || !hour(raw[1]) || raw[0] === raw[1]) {
      throw new Error(`${name}.quietHours must be null or [from, to]: two different whole hours from 0 to 23`);
    }
    hours = [raw[0] as number, raw[1] as number];
  }
  return { afterMs, minIntervalMs, ...(hours ? { hours } : {}) };
}

function optionalTokenOption(raw: unknown, optionName: string, min: number): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min) {
    throw new Error(`bundle-memory ${optionName} must be an integer of at least ${min}`);
  }
  return raw;
}

function resolveNativeReviewConfig(
  raw: unknown,
  readBeforeWrite: ResolvedReadBeforeWriteConfig,
): ResolvedNativeReviewConfig {
  const disabled: ResolvedNativeReviewConfig = {
    enabled: false,
    suffixReserveTokens: DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS,
    lookupReserveTokens: 0,
    startHeadroomTokens: 0,
  };
  if (raw === undefined || raw === false) return disabled;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('bundle-memory nativeReview must be false or a configuration object');
  }
  const obj = { ...(raw as Record<string, unknown>) };
  for (const key of Object.keys(obj)) {
    const retired = RETIRED_NATIVE_REVIEW_KEYS[key];
    if (retired) {
      if (obj[key] !== undefined && !retired.off.includes(obj[key])) throw new Error(`bundle-memory nativeReview.${key} ${retired.refusal(obj[key])}`);
      delete obj[key];
      continue;
    }
    if (!NATIVE_REVIEW_KEYS.has(key)) {
      throw new Error(`bundle-memory nativeReview does not accept unknown option "${key}"`);
    }
  }
  if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') {
    throw new Error('bundle-memory nativeReview.enabled must be a boolean');
  }
  const suffixReserveTokens = optionalTokenOption(obj.suffixReserveTokens, 'nativeReview.suffixReserveTokens', 1);
  const lookupReserveTokens = optionalTokenOption(obj.lookupReserveTokens, 'nativeReview.lookupReserveTokens', 0);
  const outputReserveTokens = optionalTokenOption(obj.outputReserveTokens, 'nativeReview.outputReserveTokens', 1);
  const startHeadroomTokens = optionalTokenOption(obj.startHeadroomTokens, 'nativeReview.startHeadroomTokens', 0);
  const reviewCeilingTokens = optionalTokenOption(obj.reviewCeilingTokens, 'nativeReview.reviewCeilingTokens', 1);
  const v1GapReviewCeilingTokens = optionalTokenOption(obj.v1GapReviewCeilingTokens, 'nativeReview.v1GapReviewCeilingTokens', 1);
  let idleDelayMs: number | undefined;
  if (obj.idleDelayMs !== undefined && obj.idleDelayMs !== false && obj.idleDelayMs !== 0) {
    if (typeof obj.idleDelayMs !== 'number' || !Number.isSafeInteger(obj.idleDelayMs) || obj.idleDelayMs <= 0) {
      throw new Error('bundle-memory nativeReview.idleDelayMs must be a positive safe integer, 0, or false');
    }
    if (obj.pilotItinerary === true) {
      throw new Error('bundle-memory nativeReview.idleDelayMs is not available with pilotItinerary');
    }
    idleDelayMs = obj.idleDelayMs;
  }
  if (obj.v1Window !== undefined && typeof obj.v1Window !== 'boolean') {
    throw new Error('bundle-memory nativeReview.v1Window must be a boolean');
  }
  if (obj.v1Window === true && obj.pilotItinerary === true) {
    throw new Error('bundle-memory nativeReview.v1Window is not available with pilotItinerary');
  }
  if (obj.v1HoldTimeoutMs !== undefined) {
    const ms = obj.v1HoldTimeoutMs;
    if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 1 || ms > MAX_V1_HOLD_TIMEOUT_MS) {
      throw new Error(`bundle-memory nativeReview.v1HoldTimeoutMs must be an integer from 1 to ${MAX_V1_HOLD_TIMEOUT_MS}`);
    }
    if (obj.v1Window !== true) throw new Error('bundle-memory nativeReview.v1HoldTimeoutMs requires v1Window: true');
  }
  const v1AutoStart = resolveV1AutoStart(obj);
  let cacheTtl: { cacheTtlMs: number; cacheTtlMarginMs: number } | undefined;
  if (obj.cacheTtlMs !== undefined || obj.cacheTtlMarginMs !== undefined) {
    const ttl = obj.cacheTtlMs;
    const margin = obj.cacheTtlMarginMs;
    const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
    if (!positive(ttl) || !positive(margin)) {
      throw new Error('bundle-memory nativeReview.cacheTtlMs and cacheTtlMarginMs must be set together, each a positive safe integer');
    }
    if (margin >= ttl) throw new Error('bundle-memory nativeReview.cacheTtlMarginMs must be below cacheTtlMs');
    if (!v1AutoStart) throw new Error('bundle-memory nativeReview.cacheTtlMs requires v1AutoStart: true');
    cacheTtl = { cacheTtlMs: ttl, cacheTtlMarginMs: margin };
  }
  const pressure = resolvePressureStart(obj);
  const earlyFraction = v1FractionFromPercent(obj, 'v1EarlyStartPercent', 99);
  let early: { v1EarlyStartFraction?: number; v1EarlyIdleMs: number } | undefined;
  if (earlyFraction !== undefined || obj.v1EarlyIdleMs !== undefined) {
    const idle = obj.v1EarlyIdleMs;
    if (typeof idle !== 'number' || !Number.isSafeInteger(idle) || idle <= 0) {
      throw new Error('bundle-memory nativeReview.v1EarlyIdleMs must be a positive safe integer, and v1EarlyStartPercent needs it');
    }
    if (!cacheTtl) throw new Error('bundle-memory nativeReview.v1EarlyIdleMs requires cacheTtlMs and cacheTtlMarginMs');
    if (idle >= cacheTtl.cacheTtlMs) throw new Error('bundle-memory nativeReview.v1EarlyIdleMs must be below cacheTtlMs');
    early = { ...(earlyFraction !== undefined ? { v1EarlyStartFraction: earlyFraction } : {}), v1EarlyIdleMs: idle };
  }
  if (obj.v1Handoff !== undefined && typeof obj.v1Handoff !== 'boolean') {
    throw new Error('bundle-memory nativeReview.v1Handoff must be a boolean');
  }
  if (obj.v1Handoff === true && !v1AutoStart) throw new Error('bundle-memory nativeReview.v1Handoff requires v1AutoStart: true');
  if (obj.v1HandoffWake !== undefined && obj.v1HandoffWake !== 'always' && obj.v1HandoffWake !== 'hint') {
    throw new Error('bundle-memory nativeReview.v1HandoffWake must be "always" or "hint"');
  }
  if (obj.v1HandoffWake !== undefined && obj.v1Handoff !== true) throw new Error('bundle-memory nativeReview.v1HandoffWake requires v1Handoff: true');
  if (obj.v1Snapshot !== undefined && typeof obj.v1Snapshot !== 'boolean') {
    throw new Error('bundle-memory nativeReview.v1Snapshot must be a boolean');
  }
  if (obj.v1Snapshot === true && !early) {
    throw new Error('bundle-memory nativeReview.v1Snapshot requires the early start (v1EarlyIdleMs)');
  }
  if (obj.v1SnapshotBeside !== undefined && typeof obj.v1SnapshotBeside !== 'boolean') {
    throw new Error('bundle-memory nativeReview.v1SnapshotBeside must be a boolean');
  }
  if (obj.v1SnapshotBeside === true && obj.v1Snapshot !== true) {
    throw new Error('bundle-memory nativeReview.v1SnapshotBeside requires v1Snapshot: true');
  }
  const carry = v1FractionFromPercent(obj, 'v1CarryTurnsPercent', V1_CARRY_TURNS_MAX_PERCENT);
  if (carry !== undefined && !v1AutoStart) throw new Error('bundle-memory nativeReview.v1CarryTurnsPercent requires v1AutoStart: true');
  if (obj.v1Timeline !== undefined && typeof obj.v1Timeline !== 'boolean') {
    throw new Error('bundle-memory nativeReview.v1Timeline must be a boolean');
  }
  if (obj.v1Timeline === true && !v1AutoStart) throw new Error('bundle-memory nativeReview.v1Timeline requires v1AutoStart: true');
  if (obj.v1TimelineTool !== undefined && typeof obj.v1TimelineTool !== 'boolean') {
    throw new Error('bundle-memory nativeReview.v1TimelineTool must be a boolean');
  }
  if (obj.v1TimelineTool === true && obj.v1Timeline !== true) {
    throw new Error('bundle-memory nativeReview.v1TimelineTool requires v1Timeline: true');
  }
  if (obj.v1TimelineFiles !== undefined && typeof obj.v1TimelineFiles !== 'boolean') {
    throw new Error('bundle-memory nativeReview.v1TimelineFiles must be a boolean');
  }
  if (obj.v1TimelineFiles === true && obj.v1Timeline !== true) {
    throw new Error('bundle-memory nativeReview.v1TimelineFiles requires v1Timeline: true');
  }
  if (obj.v1LatestTimelineEntry !== undefined && typeof obj.v1LatestTimelineEntry !== 'boolean') {
    throw new Error('bundle-memory nativeReview.v1LatestTimelineEntry must be a boolean');
  }
  if (obj.v1LatestTimelineEntry === true && (obj.v1TimelineFiles !== true || obj.v1Handoff !== true)) {
    throw new Error('bundle-memory nativeReview.v1LatestTimelineEntry requires v1TimelineFiles: true and v1Handoff: true');
  }
  if (obj.v1GapReview !== undefined && typeof obj.v1GapReview !== 'boolean') {
    throw new Error('bundle-memory nativeReview.v1GapReview must be a boolean');
  }
  if (obj.v1GapReview === true && obj.v1Timeline !== true) {
    throw new Error('bundle-memory nativeReview.v1GapReview requires v1Timeline: true');
  }
  // A name, not a secret and not free text: one line, no spaces. Errors never echo the supplied value.
  for (const key of ['v1GapReviewModel', 'v1GapReviewProvider'] as const) {
    const value = obj[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length === 0 || value.length > 300 || /[\s\u0000-\u001f\u007f]/.test(value)) {
      throw new Error(`bundle-memory nativeReview.${key} must be a string of 1 to 300 characters without spaces`);
    }
    if (obj.v1GapReview !== true) throw new Error(`bundle-memory nativeReview.${key} requires v1GapReview: true`);
  }
  if (v1GapReviewCeilingTokens !== undefined && obj.v1GapReview !== true) {
    throw new Error('bundle-memory nativeReview.v1GapReviewCeilingTokens requires v1GapReview: true');
  }
  if (obj.v1GapReviewProvider !== undefined && !(V1_GAP_REVIEW_PROVIDERS as readonly string[]).includes(obj.v1GapReviewProvider as string)) {
    throw new Error(`bundle-memory nativeReview.v1GapReviewProvider must be one of: ${V1_GAP_REVIEW_PROVIDERS.join(', ')}`);
  }
  // As reviewInstructions: errors never echo the supplied text.
  let v1TimelineHandoffInstructions: string | undefined;
  if (obj.v1TimelineHandoffInstructions !== undefined) {
    const name = 'bundle-memory nativeReview.v1TimelineHandoffInstructions';
    if (typeof obj.v1TimelineHandoffInstructions !== 'string') throw new Error(`${name} must be a string`);
    const text = obj.v1TimelineHandoffInstructions.trim();
    if (!text) throw new Error(`${name} must not be blank`);
    if (text.length > MAX_REVIEW_INSTRUCTIONS_CHARS) {
      throw new Error(`${name} must be at most ${MAX_REVIEW_INSTRUCTIONS_CHARS} characters (got ${text.length})`);
    }
    if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) {
      throw new Error(`${name} must not contain control characters other than newline and tab`);
    }
    v1TimelineHandoffInstructions = text;
  }
  if (obj.v1PressureMaxAttempts !== undefined && !v1AutoStart) {
    throw new Error('bundle-memory nativeReview.v1PressureMaxAttempts requires v1AutoStart: true');
  }
  if (obj.carryReasoning !== undefined && typeof obj.carryReasoning !== 'boolean') {
    throw new Error('bundle-memory nativeReview.carryReasoning must be a boolean');
  }
  const v1IdleReview = resolveIdleReview(obj.v1IdleReview, readBeforeWrite, v1AutoStart === true, obj.v1TimelineFiles === true);
  const compaction = resolveNativeCompaction(obj.compaction);
  const v1PressureMaxAttempts = v1AutoStart
    ? resolveV1PressureMaxAttempts(obj.v1PressureMaxAttempts)
    : undefined;
  if (obj.pilotItinerary !== undefined && typeof obj.pilotItinerary !== 'boolean') {
    throw new Error('bundle-memory nativeReview.pilotItinerary must be a boolean');
  }
  if (obj.pilotItinerary === true && obj.enabled !== true) {
    throw new Error('bundle-memory pilotItinerary requires nativeReview.enabled: true');
  }
  const pilotZulip = resolvePilotZulip(obj.pilotZulip);
  if (pilotZulip && obj.pilotItinerary !== true) {
    throw new Error('bundle-memory nativeReview.pilotZulip requires pilotItinerary: true');
  }
  if (obj.enabled !== true) return disabled;
  if (!readBeforeWrite.enabled) {
    throw new Error('bundle-memory nativeReview requires readBeforeWrite.enabled: true');
  }
  // The pilot itinerary writes under its own rules and no page limit: no default there, so none is reported.
  let maxNoteBytes = obj.pilotItinerary === true ? undefined : DEFAULT_MAX_NOTE_BYTES;
  if (obj.maxNoteBytes !== undefined) {
    if (typeof obj.maxNoteBytes !== 'number' || !Number.isSafeInteger(obj.maxNoteBytes) ||
      obj.maxNoteBytes < MIN_NOTE_BYTES || obj.maxNoteBytes > MAX_NOTE_BYTES) {
      throw new Error(`bundle-memory nativeReview.maxNoteBytes must be an integer from ${MIN_NOTE_BYTES} to ${MAX_NOTE_BYTES}`);
    }
    maxNoteBytes = obj.maxNoteBytes;
  }
  return {
    enabled: true,
    suffixReserveTokens: suffixReserveTokens ?? DEFAULT_NATIVE_SUFFIX_RESERVE_TOKENS,
    lookupReserveTokens: lookupReserveTokens ?? (obj.pilotItinerary ? 0 : defaultLookupReserveTokens(readBeforeWrite)),
    ...(obj.pilotItinerary === true ? { pilotItinerary: true } : {}),
    ...(pilotZulip ? { pilotZulip } : {}),
    ...(outputReserveTokens !== undefined ? { outputReserveTokens } : {}),
    startHeadroomTokens: startHeadroomTokens ?? 0,
    ...(idleDelayMs !== undefined ? { idleDelayMs } : {}),
    ...(cacheTtl ?? {}),
    ...(early ?? {}),
    ...pressure,
    ...(obj.v1Handoff === true ? { v1Handoff: true as const } : {}),
    ...(obj.v1HandoffWake === 'always' || obj.v1HandoffWake === 'hint' ? { v1HandoffWake: obj.v1HandoffWake } : {}),
    ...(obj.v1Snapshot === true ? { v1Snapshot: true as const } : {}),
    ...(obj.v1SnapshotBeside === true ? { v1SnapshotBeside: true as const } : {}),
    ...(carry !== undefined ? { v1CarryTurnsFraction: carry } : {}),
    ...(obj.v1Timeline === true ? { v1Timeline: true as const } : {}),
    ...(obj.v1TimelineTool === true ? { v1TimelineTool: true as const } : {}),
    ...(obj.v1TimelineFiles === true ? { v1TimelineFiles: true as const } : {}),
    ...(obj.v1LatestTimelineEntry === true ? { v1LatestTimelineEntry: true as const } : {}),
    ...(obj.v1GapReview === true ? { v1GapReview: true as const } : {}),
    ...(maxNoteBytes !== undefined ? { maxNoteBytes } : {}),
    ...(typeof obj.v1GapReviewModel === 'string' ? { v1GapReviewModel: obj.v1GapReviewModel } : {}),
    ...(typeof obj.v1GapReviewProvider === 'string' ? { v1GapReviewProvider: obj.v1GapReviewProvider } : {}),
    ...(v1GapReviewCeilingTokens !== undefined ? { v1GapReviewCeilingTokens } : {}),
    ...(v1TimelineHandoffInstructions !== undefined ? { v1TimelineHandoffInstructions } : {}),
    ...(v1IdleReview !== undefined ? { v1IdleReview } : {}),
    ...(compaction !== undefined && obj.pilotItinerary !== true ? { compaction } : {}),
    ...(obj.carryReasoning === true ? { carryReasoning: true as const } : {}),
    ...(reviewCeilingTokens !== undefined ? { reviewCeilingTokens } : {}),
    ...(obj.v1Window === true
      ? { v1Window: true, v1HoldTimeoutMs: (obj.v1HoldTimeoutMs as number | undefined) ?? DEFAULT_V1_HOLD_TIMEOUT_MS }
      : {}),
    ...(v1AutoStart ? { v1AutoStart, v1PressureMaxAttempts } : {}),
  };
}

/**
 * A percent option (an integer from 1 to `max` of the configured context limit) as the fraction the Host
 * works with: percent / 100. Undefined when the option is not set.
 */
function v1FractionFromPercent(
  obj: Record<string, unknown>,
  percentKey: string,
  max: number,
): number | undefined {
  const percent = obj[percentKey];
  if (percent === undefined) return undefined;
  if (typeof percent !== 'number' || !Number.isSafeInteger(percent) || percent < 1 || percent > max) {
    throw new Error(`bundle-memory nativeReview.${percentKey} must be an integer from 1 to ${max}`);
  }
  return percent / 100;
}

/** v1PressureStartPercent as set, once v1EarlyStartPercent is below it. */
function resolvePressureStart(obj: Record<string, unknown>): Pick<ResolvedNativeReviewConfig, 'v1PressureStartPercent'> {
  if (v1FractionFromPercent(obj, 'v1PressureStartPercent', 99) === undefined) return {};
  const start = obj.v1PressureStartPercent as number;
  if (obj.v1Snapshot !== true) {
    throw new Error('bundle-memory nativeReview.v1PressureStartPercent requires v1Snapshot: true (without it no Pressure Review starts in the background)');
  }
  const early = obj.v1EarlyStartPercent;
  if (typeof early === 'number' && early >= start) {
    throw new Error(`bundle-memory nativeReview.v1EarlyStartPercent (${early}) must be below v1PressureStartPercent (${start})`);
  }
  return { v1PressureStartPercent: start };
}

function resolveV1AutoStart(obj: Record<string, unknown>): ResolvedNativeReviewConfig['v1AutoStart'] {
  if (obj.v1AutoStart !== undefined && typeof obj.v1AutoStart !== 'boolean') {
    throw new Error('bundle-memory nativeReview.v1AutoStart must be a boolean');
  }
  if (obj.v1AutoStart !== true) return undefined;
  if (obj.v1Window !== true) throw new Error('bundle-memory nativeReview.v1AutoStart requires v1Window: true');
  return true;
}

/**
 * Top-level options the Host no longer has. A recipe may still carry one with its old "off" value: it is accepted
 * and ignored, so an older recipe keeps loading. A value that asks for the removed behaviour is refused.
 */
const RETIRED_TOP_LEVEL_OPTIONS: Readonly<Record<string, { off: (value: unknown) => boolean; refusal: string }>> = {
  proactiveReview: {
    off: (value) => value === false || value === null ||
      (typeof value === 'object' && !Array.isArray(value) && (value as Record<string, unknown>).enabled !== true),
    refusal: 'was removed: the native Review starts by itself (nativeReview.v1AutoStart); remove it from the recipe',
  },
  rolloverKeepRatio: {
    off: (value) => value === 0.5,
    refusal: 'was removed with the plain rollover cut: a window moves only at the boundary its Review credited (v1Window); remove it from the recipe',
  },
  autoReviewOnBlockedRollover: {
    off: (value) => value === false,
    refusal: 'was removed with the blocked rollover: an over-budget window takes the v1 pressure hold and its Review (v1AutoStart); remove it from the recipe',
  },
  rolloverAlertKind: {
    off: (value) => value === DEFAULT_ROLLOVER_ALERT_KIND,
    refusal: `was removed: the paused-turns alert is always "${DEFAULT_ROLLOVER_ALERT_KIND}"; remove it from the recipe`,
  },
};

function refuseRetiredTopLevelOptions(raw: Record<string, unknown>): void {
  for (const [key, retired] of Object.entries(RETIRED_TOP_LEVEL_OPTIONS)) {
    if (raw[key] !== undefined && !retired.off(raw[key])) throw new Error(`bundle-memory ${key} ${retired.refusal}`);
  }
}

/**
 * The Review modes a recipe may ask for: Read-Before-Write as a native pass in the v1 window with its automatic
 * start (nativeReview.enabled, v1Window, v1AutoStart), or the headless Pilot's single pass (pilotItinerary). The
 * one-shot Review, the Review of a blocked rollover outside the native pass and the native pass without the v1
 * window were removed. Checked where a recipe's config becomes a running extension (register) and by the
 * preflight, after resolveBundleMemoryConfig, which still resolves the other shapes for tests that build a
 * strategy directly.
 */
export function refuseRemovedReviewModes(config: ResolvedBundleMemoryConfig): void {
  if (!config.readBeforeWrite.enabled) {
    throw new Error('bundle-memory requires readBeforeWrite.enabled: true (the one-shot Memory Review was removed)');
  }
  const native = config.nativeReview;
  if (!native.enabled) {
    throw new Error('bundle-memory requires nativeReview.enabled: true with v1Window: true and v1AutoStart: true ' +
      '(the Review of a blocked rollover outside the native pass was removed)');
  }
  if (!native.pilotItinerary && (native.v1Window !== true || native.v1AutoStart !== true)) {
    throw new Error('bundle-memory nativeReview requires v1Window: true and v1AutoStart: true ' +
      '(the plain rollover cut and the native pass without the v1 window were removed)');
  }
}

export function resolveBundleMemoryConfig(raw: Record<string, unknown>): ResolvedBundleMemoryConfig {
  const bundlePath = typeof raw.bundlePath === 'string' && raw.bundlePath.trim()
    ? raw.bundlePath.trim()
    : '';
  if (!bundlePath) {
    throw new Error('bundle-memory extension requires a non-empty "bundlePath" string in config');
  }

  // Retired: the bundle's directories are always dna/, core/ and notes/. An older recipe may still name them.
  for (const [key, value] of Object.entries({ dnaPath: 'dna', coreDir: 'core', notesDir: 'notes' })) {
    if (raw[key] !== undefined && raw[key] !== value) {
      throw new Error(`bundle-memory ${key} was removed: the bundle's directory is always "${value}"; remove the option`);
    }
  }
  if (raw.audiencePolicy !== undefined)
    throw new Error('Remove audiencePolicy: this pilot does not isolate review input by audience');
  // gitPublication: the DNA is what the bundle has committed. A digest, and an adoption of a DNA edit, are of an older recipe.
  const pinned = raw.gitPublication !== true;
  if (pinned && (typeof raw.dnaSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(raw.dnaSha256)))
    throw new Error('bundle-memory requires a 64-hex dnaSha256 manifest pin');
  const dnaPin = pinned ? (raw.dnaSha256 as string).toLowerCase() : null;
  refuseRetiredTopLevelOptions(raw);
  const readBeforeWrite = resolveReadBeforeWriteConfig(raw.readBeforeWrite);
  const reviewInstructions = resolveReviewInstructions(raw.reviewInstructions, readBeforeWrite);
  const prompts = resolveReviewPrompts(raw.prompts);
  const nativeReview = resolveNativeReviewConfig(raw.nativeReview, readBeforeWrite);
  const ordinaryConnectors = resolveOrdinaryConnectors(raw.ordinaryConnectors);
  const ownerAdoption = resolveOwnerAdoption(raw.ownerAdoption, dnaPin);
  if (raw.gitPublication !== undefined && typeof raw.gitPublication !== 'boolean') {
    throw new Error('bundle-memory gitPublication must be true or false');
  }
  if (raw.facts !== undefined && typeof raw.facts !== 'boolean') throw new Error('bundle-memory facts must be true or false');
  if (raw.facts === true && nativeReview.v1IdleReview?.fold !== true) {
    throw new Error('bundle-memory facts requires nativeReview.v1IdleReview.fold: true (step 2 of an Idle Review writes the facts)');
  }
  if (raw.facts === true && raw.gitPublication !== true) {
    throw new Error('bundle-memory facts requires gitPublication: true (the pages of facts are written with the whole Review, or not at all)');
  }
  if (raw.rules !== undefined && typeof raw.rules !== 'boolean') throw new Error('bundle-memory rules must be true or false');
  if (raw.rules === true && raw.facts !== true) throw new Error('bundle-memory rules requires facts: true (rules say what follows from facts)');
  if (nativeReview.pilotItinerary && reviewInstructions) {
    throw new Error('bundle-memory pilotItinerary requires review guidance off');
  }
  if (nativeReview.pilotItinerary && (nativeReview.pilotZulip
    ? Object.keys(ordinaryConnectors).length !== 1 || ordinaryConnectors.zulip?.kind !== 'zulip'
    : Object.keys(ordinaryConnectors).length !== 0)) {
    throw new Error('bundle-memory pilotItinerary permits only the zulip ordinary connector with pilotZulip, otherwise none');
  }
  return {
    bundlePath,
    ...(dnaPin !== null ? { dnaSha256: dnaPin } : {}),
    ...(typeof raw.maxMessageTokens === 'number' && Number.isFinite(raw.maxMessageTokens) && raw.maxMessageTokens > 0
      ? { maxMessageTokens: raw.maxMessageTokens }
      : {}),
    dnaAlertKind: typeof raw.dnaAlertKind === 'string' && raw.dnaAlertKind.trim()
      ? raw.dnaAlertKind.trim()
      : DEFAULT_DNA_ALERT_KIND,
    readBeforeWrite,
    ...(reviewInstructions !== undefined ? { reviewInstructions } : {}),
    ...(prompts !== undefined ? { prompts } : {}),
    nativeReview,
    ordinaryConnectors,
    ...(ownerAdoption ? { ownerAdoption } : {}),
    ...(raw.gitPublication === true ? { gitPublication: true as const } : {}),
    ...(raw.facts === true ? { facts: true as const } : {}),
    ...(raw.rules === true ? { rules: true as const } : {}),
  };
}

const HEX64 = /^[0-9a-f]{64}$/;
const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const GENERATION_TAG = /^gen\.(?:0|[1-9][0-9]*)$/;

function exactObject(raw: unknown, name: string, keys: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`bundle-memory ${name} must be an object`);
  const value = raw as Record<string, unknown>;
  const extra = Object.keys(value).filter(k => !keys.includes(k));
  if (extra.length || keys.some(k => value[k] === undefined)) {
    throw new Error(`bundle-memory ${name} takes exactly ${keys.join(', ')}`);
  }
  return value;
}

function lowerHex(value: unknown, name: string, re: RegExp, what: string): string {
  if (typeof value !== 'string' || !re.test(value)) throw new Error(`bundle-memory ${name} must be ${what} (lowercase hex)`);
  return value;
}

/**
 * Validates a recipe's ownerAdoption. Every digest is exact lowercase hex;
 * `from` and `to` differ; a DNA part's `to` is the recipe's own pin, so an
 * adoption can never name DNA the Host would not load. `dnaPin` null (gitPublication): a DNA part is left out, since a
 * committed DNA needs no adoption.
 */
function resolveOwnerAdoption(given: unknown, dnaPin: string | null): OwnerAdoptionConfig | undefined {
  if (given === undefined) return undefined;
  const top = given && typeof given === 'object' && !Array.isArray(given) ? { ...given as Record<string, unknown> } : null;
  if (top && dnaPin === null && top.dna !== undefined) {
    delete top.dna;
    if (top.core === undefined) return undefined;
  }
  if (!top || Object.keys(top).some(k => k !== 'generation' && k !== 'dna' && k !== 'core') ||
      (top.dna === undefined && top.core === undefined)) {
    throw new Error('bundle-memory ownerAdoption must be an object with generation and dna and/or core');
  }
  if (typeof top.generation !== 'string' || !GENERATION_TAG.test(top.generation) ||
      !Number.isSafeInteger(Number(top.generation.slice(4)))) {
    throw new Error('bundle-memory ownerAdoption.generation must name the stored active generation (gen.N)');
  }
  const out: OwnerAdoptionConfig = { generation: top.generation as `gen.${number}` };
  if (top.dna !== undefined) {
    const d = exactObject(top.dna, 'ownerAdoption.dna', ['from', 'to']);
    const from = lowerHex(d.from, 'ownerAdoption.dna.from', HEX64, 'a 64-hex DNA manifest digest');
    const to = lowerHex(d.to, 'ownerAdoption.dna.to', HEX64, 'a 64-hex DNA manifest digest');
    if (from === to) throw new Error('bundle-memory ownerAdoption.dna.from and .to must differ');
    if (to !== dnaPin) throw new Error('bundle-memory ownerAdoption.dna.to must equal the recipe dnaSha256 pin');
    out.dna = { from, to };
  }
  if (top.core !== undefined) {
    const c = exactObject(top.core, 'ownerAdoption.core', ['from', 'to', 'commit']);
    const from = lowerHex(c.from, 'ownerAdoption.core.from', HEX64, 'a 64-hex core snapshot digest');
    const to = lowerHex(c.to, 'ownerAdoption.core.to', HEX64, 'a 64-hex core snapshot digest');
    const commit = lowerHex(c.commit, 'ownerAdoption.core.commit', COMMIT_ID, 'a full bundle commit ID');
    if (from === to) throw new Error('bundle-memory ownerAdoption.core.from and .to must differ');
    out.core = { from, to, commit };
  }
  return out;
}

/**
 * Stored owner adoption records: absent (a state from before the feature),
 * or an array of exactly the shape `ownerAdoptionRecords` produces, none
 * fenced to a generation later than `activeGen`. The producer checks its own
 * records with this before saving them.
 */
export function validOwnerAdoptions(value: unknown, activeGen: number): boolean {
  if (value === undefined) return true;
  const gen = (v: unknown): number | null => {
    if (typeof v !== 'string' || !GENERATION_TAG.test(v)) return null;
    const n = Number(v.slice(4));
    return Number.isSafeInteger(n) ? n : null;
  };
  return Array.isArray(value) && value.every((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const r = entry as Record<string, unknown>;
    const keys = Object.keys(r).sort().join(',');
    const fenced = gen(r.activeGeneration);
    if (fenced === null || fenced > activeGen) return false;
    if (typeof r.from !== 'string' || !HEX64.test(r.from) || typeof r.to !== 'string' || !HEX64.test(r.to) ||
        r.from === r.to) return false;
    if (typeof r.at !== 'string' || !Number.isFinite(Date.parse(r.at)) || new Date(r.at).toISOString() !== r.at) return false;
    if (r.kind === 'dna') return keys === 'activeGeneration,at,from,kind,to';
    return r.kind === 'core' && keys === 'activeGeneration,at,commit,from,kind,stagedGeneration,to' &&
      typeof r.commit === 'string' && COMMIT_ID.test(r.commit) && r.stagedGeneration === `gen.${fenced + 1}`;
  });
}

/** Whether two adoption records authorize the same transition from the same state (`commit` aside). */
export function sameOwnerAdoption(a: OwnerAdoptionRecord, b: OwnerAdoptionRecord): boolean {
  return a.kind === b.kind && a.from === b.from && a.to === b.to && a.activeGeneration === b.activeGeneration;
}

export interface DnaManifest {
  text: string;
  sha256: string;
  files: Array<{ path: string; body: string }>;
}

/**
 * gitPublication: the DNA a window runs with, with its text, so that it stays the same until the next window whatever
 * happens to the files, over a restart too. `commit`: what it was read at; null where no commit has it.
 */
export interface DnaInUse {
  sha256: string;
  commit: string | null;
  /** `sha256`: of the file's bytes. */
  files: Array<{ path: string; sha256: string; body: string }>;
}

export type DnaVerificationResult =
  | ({ ok: true } & DnaManifest)
  | {
      ok: false;
      code: 'missing' | 'link' | 'layout' | 'empty' | 'hash_mismatch' | 'unreadable';
      reason: string;
    };

export interface CoreSnapshot {
  text: string;
  sha256: string;
  files: Array<{ relativePath: string; content: string }>;
}

export interface ReviewProvenanceEntry {
  sourceType: 'chronicle-message' | 'bundle-note' | 'external';
  id: string;
  sequence?: number;
  channelId?: string;
  participant?: string;
  timestamp?: string;
}

export interface SharedNote { id: string; sha256: string }

export interface BundleGenerationRecord {
  sharedNote?: SharedNote;
  gen: number;
  tag: `gen.${number}`;
  gitCommit: string | null;
  coreSha256: string;
  /**
   * Of gen.0: 0, or, over a conversation that another memory kept before this one, its last sequence from before Bundle
   * Memory. Everything through there is neither reviewed nor a gap: the account begins after it.
   */
  reviewedThroughSequence: Sequence;
  activatedAt: number;
  provenanceCount: number;
}

export interface PendingGeneration {
  sharedNote?: SharedNote;
  gen: number;
  tag: `gen.${number}`;
  gitCommit: string | null;
  coreSha256: string;
  reviewedThroughSequence: Sequence;
  createdAt: number;
  provenance: ReviewProvenanceEntry[];
  /** gitPublication: the DNA that comes into use with this generation. Absent: the one in use stays. */
  dna?: DnaInUse;
}

export interface PersistedBundleStrategyState {
  version: 3;
  /**
   * The DNA this state is bound to. Under gitPublication nothing is compared with it: it is the digest of the newest DNA
   * taken up or waiting, which an earlier Host that is started again on this store compares with the files.
   */
  dnaSha256: string;
  /** gitPublication: the DNA of the window, noted with the generation it runs with. A Host that does not know the field keeps it, and the generation then says that it is stale. */
  activeDna?: DnaInUse & { generation: `gen.${number}` };
  activeFiles: CoreSnapshot['files'];
  anchor: Sequence;
  reviewedThroughSequence: Sequence;
  activeGeneration: BundleGenerationRecord;
  pendingGeneration: PendingGeneration | null;
  generations: BundleGenerationRecord[];
  /**
   * Durable record of a native Review write plan whose effects are in flight,
   * uncertain or incomplete. Present: Memory Review and rollover stay blocked
   * (also after a restart) until an explicit reconciliation clears it.
   * Absent or null: no outstanding plan.
   */
  reviewWriteJournal?: ReviewWriteJournal | null;
  /**
   * nativeReview.v1AutoStart only: the ordinary admission pressure episode
   * that holds the resident's ordinary turns, so a restart resumes it. Absent
   * or null: no episode.
   */
  v1Pressure?: PersistedV1Pressure | null;
  /**
   * nativeReview.v1AutoStart only: stretches of history the window moved
   * past without Review credit, oldest first. Append-only; the rows stay in
   * the store. Not Review credit: `reviewedThroughSequence` is unchanged by
   * a gap.
   */
  v1Gaps?: V1UnreviewedGap[];
  /**
   * nativeReview.v1AutoStart only: the window move a credited v1 window pass
   * owes, written in the same state write as its credit, so a restart before
   * the next ordinary select still starts the next window right after it.
   * `throughSequence` is that pass's own credited boundary, never a later
   * frontier (a bounded pass's credit does not change it). Absent or null:
   * no move is owed by a v1 pass, and none is derived from the frontier
   * (state an earlier Host wrote never carries it). Stale (the window is
   * already past it) once the anchor is beyond it; dropped when the window
   * moves past it.
   */
  v1WindowMove?: PersistedV1WindowMove | null;
  /**
   * nativeReview.v1Handoff only: the handoff the current window opens with,
   * taken from the owed move (v1WindowMove.handoff) in the state write that
   * moved the anchor past it. `anchor` is that window's start: the note is
   * shown only while the anchor is unchanged, and the next anchor write
   * drops it. Absent or null: the window opens without one.
   */
  v1Handoff?: PersistedV1Handoff | null;
  /**
   * nativeReview.v1CarryTurnsPercent only: the window that stands opened with rows a Review had already credited,
   * through this one (v1WindowMove.startSequence). Written in the same state write as its anchor and dropped with the
   * next one. Absent: the window opened after everything its Timeline record covers.
   */
  v1CarriedThrough?: Sequence;
  /**
   * nativeReview.v1Handoff only: the whole Timeline records the Reviews of this window and the next are given
   * (timeline-context.ts), written in the same state write as the credit: the newest complete one that ends
   * before the window that stood at that credit, what later stretches left in place of one (until their records
   * are recovered), and the credit's own. Absent in state an earlier Host wrote:
   * then the record that opened the window (`v1Handoff`) and the stored timeline are read instead, unchanged.
   */
  v1TimelineRecords?: PersistedTimelineRecord[] | null;
  /** nativeReview.v1Handoff only: the account of the automatic recovery of missing Timeline records (timeline-context.ts). */
  v1Recovery?: PersistedV1Recovery | null;
  /**
   * nativeReview.v1HandoffWake only: the wake owed with the owed move (v1WindowMove) that carries a
   * handoff (in the mode "hint": and whose Review said `"need_wake": true`), written in the same state
   * write as that move and dropped in the one that moves the window past it. Absent or null: no wake is
   * owed. A Host without the option never reads it.
   */
  v1HandoffWake?: PersistedV1HandoffWake | null;
  /**
   * nativeReview.v1Timeline only: the number the next timeline entry takes,
   * and the entries made by a state write and not yet known to be in the
   * timeline. An entry is put here in the same state write as the credit
   * or the gap it describes, then appended to the timeline; one whose
   * number is below the timeline's length, and equal to the item there, is
   * recorded and is not appended again. The list is trimmed by the next
   * write that adds to it, and bounded (PersistedV1Timeline.skipped).
   */
  v1Timeline?: PersistedV1Timeline | null;
  /** v1IdleReview.fold: the timeline page of the last Idle Review whose step 2 ran to its end, whether or not it folded that page. */
  v1Tidied?: string;
  /**
   * The last row of the topic that `/newtopic` ended, saved before its Review starts. The credit that reaches exactly this row keeps no
   * turns for the next window, also where the process ended between the Review's writes and that credit. Any credit drops it.
   */
  v1NewTopic?: Sequence;
  /**
   * Owner edits adopted at startup through the recipe's ownerAdoption,
   * oldest first. Append-only audit; absent until the first adoption.
   */
  ownerAdoptions?: OwnerAdoptionRecord[];
  /**
   * gitPublication only: the bundle's first confirmed version, noted once, before this session's first publication, when
   * the checked-out branch was validated as the memory this state confirms. Never advanced: later versions are in the
   * publication records. It is no credit and names no operation. Absent: not validated yet, or published before it was noted.
   */
  confirmedMain?: { branch: string; commit: string; tree: string };
}

/**
 * One adopted owner edit (PersistedBundleStrategyState.ownerAdoptions).
 * `activeGeneration`: the generation the grant was fenced to (unchanged by
 * the adoption). Core only: `commit`, the bundle commit adopted, and
 * `stagedGeneration`, the pending generation staged from it (always the next).
 */
export type OwnerAdoptionRecord =
  | { kind: 'dna'; from: string; to: string; activeGeneration: `gen.${number}`; at: string }
  | {
    kind: 'core';
    from: string;
    to: string;
    commit: string;
    activeGeneration: `gen.${number}`;
    stagedGeneration: `gen.${number}`;
    /** ISO time of the adoption. */
    at: string;
  };

/** A credited v1 window pass's owed move (PersistedBundleStrategyState.v1WindowMove). */
export interface PersistedV1WindowMove {
  /** The pass's credited boundary: the next window starts at the first row after it, or at `startSequence`. */
  throughSequence: Sequence;
  /**
   * nativeReview.v1CarryTurnsPercent: the first row the next window keeps, at or before `throughSequence`: the last
   * whole turns the pass reviewed. Absent (and in state an earlier Host wrote): none is kept.
   */
  startSequence?: Sequence;
  /** nativeReview.v1Handoff: the handoff that pass's final decision returned, for the window the move opens. */
  handoff?: string;
  /**
   * nativeReview.v1Snapshot: the handoff is of a pass that ordinary turns ran beside, so rows after its
   * boundary can be newer than it. Carried to the window's handoff (PersistedV1Handoff.asOfBoundary).
   */
  asOfBoundary?: true;
  /** nativeReview.v1LatestTimelineEntry: `handoff` is the pass's timeline page (timelineEntryText), not its handoff. */
  entry?: true;
}

/** The handoff of the window that starts at `anchor` (PersistedBundleStrategyState.v1Handoff). */
export interface PersistedV1Handoff {
  anchor: Sequence;
  text: string;
  /** nativeReview.v1Snapshot: the note that opens the window says the rows after it are newer than the handoff. */
  asOfBoundary?: true;
  /** nativeReview.v1LatestTimelineEntry: `text` is the latest timeline page, opened by its own note. */
  entry?: true;
}

/** The Timeline record of one credited stretch (PersistedBundleStrategyState.v1TimelineRecords). */
export interface PersistedTimelineRecord {
  /** The last row of the stretch: that pass's credited boundary. */
  throughSequence: Sequence;
  /** The record, whole. With `summaryOnly`: no record, the Review's summary, or empty. */
  text: string;
  /** The Review gave no usable record text. Such an entry never stands in for a Timeline record. */
  summaryOnly?: true;
  /** nativeReview.v1TimelineFiles: the ID of the stretch's Timeline page in the bundle. */
  page?: string;
  /** The record was recovered after its Review wrote `page`: the page is the stretch's, but does not hold this text. */
  pageWithoutRecord?: true;
}

/** Automatic recovery of missing Timeline records (PersistedBundleStrategyState.v1Recovery). */
export interface PersistedV1Recovery {
  /**
   * The tries of each stretch that was taken and still lacks its record; one stretch's tries never replace another's.
   * Saved before each request, so a process that ends inside one has spent it. `beforeWindow`: the last row before the
   * window they are counted in; a later window gives the stretch new tries. `notBefore`: the Host's clock.
   */
  tries?: PersistedV1RecoveryTries[];
  /**
   * The ends of gaps whose Gap Review sent a write and did not close them. Saved with the write journal, before the
   * write. The Host takes such a gap again by itself only once it is proven that nothing was written.
   */
  wrote?: Sequence[];
  /** nativeReview.v1GapReview: one account for each gap the Host may review by itself (gap-retry.ts). */
  gaps?: PersistedV1GapRetry[];
}

/** PersistedV1Recovery.gaps: the gap (by its last row), its long retries, one time and one fixed word. */
export interface PersistedV1GapRetry {
  throughSequence: Sequence;
  attempts: number;
  /** The Host's clock: the last long retry's start; before the first one, when the gap was recorded or last failed. */
  at: number;
  reason: import('./gap-retry.js').V1GapRetryReason;
}

/** The tries of one stretch (PersistedV1Recovery.tries). */
export interface PersistedV1RecoveryTries {
  fromSequence: Sequence;
  throughSequence: Sequence;
  beforeWindow: Sequence;
  attempts: number;
  notBefore: number;
}

/** The wake owed with one window move (PersistedBundleStrategyState.v1HandoffWake). */
export interface PersistedV1HandoffWake {
  /** The move it belongs to: that move's `throughSequence`. A wake of another move is never asked. */
  through: Sequence;
  /** The last stored row when the move was saved. A row stored after it means the wake is not needed, or was stored. */
  tail: Sequence;
  /** How often the Host asked for the turn; raised and saved before each ask. */
  asked: number;
}

/**
 * Confirmed OKFy write counts accumulated across credited passes of a single
 * v1 pressure episode. Saved atomically with credit so a restart between
 * follow-up passes preserves exact counts; absent on legacy records or when
 * effects cannot be attributed to this episode's credited passes.
 */
export interface PersistedV1ConfirmedEffects {
  /** Number of credited passes tallied in this episode (0 before any pass credits). */
  creditedPasses: number;
  notesCreated: number;
  notesUpdated: number;
  coreCreated: number;
  coreUpdated: number;
}

/**
 * The standing v1 pressure episode, as persisted. `boundary` (B) is the end
 * of the last complete unit holding the resident's own reply when the first
 * ordinary start was refused: what Review covers, and where the window
 * moves. Rows after it (the held incoming input) are never reviewed or cut
 * by the episode. `moveThrough` is set once the episode settled (credit or
 * gap through B) and the move awaits the next ordinary select.
 */
export interface PersistedV1Pressure {
  boundary: Sequence | null;
  attempts: number;
  actualTokens: number;
  capTokens: number;
  limitTokens: number;
  /** ISO time the episode began. */
  startedAt: string;
  moveThrough?: Sequence;
  confirmedEffects?: PersistedV1ConfirmedEffects;
  /** The IDs of the messages the held turn is to read and answer, as far as known. Absent: none, or saved before rc.7. */
  wakeRows?: string[];
}

/** Why the window moved past a stretch without Review credit (fixed codes). */
export type V1GapReason =
  /** No Review model round was sent (not started, declined, assembly failed, did not fit). */
  | 'review-not-started'
  /** A Review model round was sent, and the pass failed, was refused, timed out or was withdrawn. */
  | 'review-failed'
  /** A Review write is unconfirmed or its plan incomplete: not retried without reconciliation. */
  | 'write-unconfirmed';
export const V1_GAP_REASONS: readonly V1GapReason[] = ['review-not-started', 'review-failed', 'write-unconfirmed'];

/** One bundle write a credited Review confirmed (V1TimelineCredited.writes). */
export interface V1TimelineWrite {
  /** A move: the page's new ID. */
  path: string;
  /** fold: the Host marked a timeline page `folded: true` (v1IdleReview.fold). */
  mode: 'create' | 'update' | 'delete' | 'move' | 'fold';
  /** A move: the page's old ID. */
  from?: string;
  /** The bundle commit that write's own receipt named. */
  commit: string;
}

interface V1TimelineStretch {
  version: 1;
  /** The entry's place in the timeline, from 0. */
  ordinal: number;
  /** The first and the last stored row of the stretch (inclusive). */
  fromSequence: Sequence;
  throughSequence: Sequence;
  /** ISO times those two rows were stored; null when a row's time is not readable. */
  fromAt: string | null;
  throughAt: string | null;
  /** Stored rows in the stretch. */
  rows: number;
  /** ISO time the entry was made: the credit's or the gap's own state write. */
  recordedAt: string;
}

/** nativeReview.v1Timeline: a stretch one Review credited. */
export interface V1TimelineCredited extends V1TimelineStretch {
  kind: 'credited';
  /** The final decision's summary (may be empty). */
  summary: string;
  /** The final decision's handoff; null when it carried none. */
  handoff: string | null;
  /** The bundle writes this Review confirmed, in order; empty for no change. */
  writes: V1TimelineWrite[];
  /** nativeReview.v1GapReview: set on the entry of a late Review; absent on a Review made when the stretch happened. */
  late?: V1TimelineLate;
  /**
   * nativeReview.v1Handoff: this entry holds only the Timeline record of a stretch whose Review left none, written
   * later from the whole stretch (record-recovery.ts). It is no credit and no Review. `entry`: the number of the
   * stretch's own entry, which is never changed; absent where the timeline has none. `page`: the Timeline page that
   * Review wrote for the stretch; this pass wrote no page, and that one does not hold this record.
   */
  recovered?: { entry?: number; model: string; provider?: string; page?: string };
}

/** nativeReview.v1GapReviewProvider: the Host's provider names (src/recipe.ts, agent.provider). Which of them the Host opens as a second route is its own answer. */
export const V1_GAP_REVIEW_PROVIDERS = ['anthropic', 'openai-responses', 'openai-codex', 'openrouter', 'bedrock', 'openai-compatible'] as const;

/**
 * nativeReview.v1GapReview: what a late Review's entry says of itself. The entry has the stretch of the gap
 * it reviewed; the gap's own entry is never changed.
 */
export interface V1TimelineLate {
  /** The number of the gap's entry. */
  gap: number;
  /**
   * gitPublication: no late Review. The stretch was reviewed when it happened, the publication of its writes was
   * interrupted, the window moved past it as this gap, and all its writes were proven published afterwards.
   */
  settled?: true;
  /**
   * The model that read the stretch. Absent with `settled`, and where a Gap Review was credited from its page after a
   * restart: neither records it, so it is unknown; never the present one.
   */
  model?: string;
  /** The provider, when the late Review went by its own route (v1GapReviewProvider / v1GapReviewModel). Absent: the agent's own route. */
  provider?: string;
  /**
   * What the Host left out of or cut in the source that Review read (counts; late-transcript.ts). Absent:
   * the stretch was read whole.
   */
  shortened?: {
    callsLeftOut: number;
    resultsCut: number;
    inputsCut: number;
    textsCut: number;
    blocksNotShown: number;
  };
  /**
   * This entry does not close the gap: the Review said its answer depends on material that was left out,
   * or (gap-review-5, the Host's own fact) it did not read to its end a cut message text or call input of
   * the stretch (`unread`).
   */
  incomplete?: true;
  /** gap-review-5: pages of cut text the Review read on from its source. Absent: none. */
  sourcePages?: number;
  /**
   * gap-review-5: cut blocks of the stretch whose omitted part the Review did not read to its end, by kind
   * (counts). Absent: none. A cut result that was not read is counted here and does not by itself leave
   * the gap open; a note is never written on one (the evidence rule of the late plan).
   */
  unread?: { texts: number; inputs: number; results: number };
  /**
   * What of the cut text of its source the Review read on, where the entry left its gap open and has a page: a later pass
   * of the same model that leaves it open again and read nothing beside this writes no page of its own.
   */
  read?: V1LateRead[];
}
/** A part of a cut block (`ref`, as late-transcript.ts names it), in characters of the whole text. */
export interface V1LateRead { ref: string; from: number; through: number }

/** nativeReview.v1Timeline: a stretch the window moved past without credit (a V1UnreviewedGap). */
export interface V1TimelineGap extends V1TimelineStretch {
  kind: 'gap';
  reason: V1GapReason;
  cause: string;
  attempts: number;
}

/**
 * nativeReview.v1Timeline: entries that were not recorded because the timeline could not be written while
 * the owed list was full. A hole in the timeline, not a Review gap: the stretches were credited or recorded
 * as gaps as usual. The stretch fields span all of them; `rows` is their sum; `recordedAt` is the last one's.
 */
export interface V1TimelineSkipped extends V1TimelineStretch {
  kind: 'skipped';
  /** How many entries were left out. */
  count: number;
  /** The stretch of the first and of the last entry left out. */
  first: { fromSequence: Sequence; throughSequence: Sequence };
  last: { fromSequence: Sequence; throughSequence: Sequence };
  /** ISO time the first of them would have been made. */
  firstRecordedAt: string;
}

export type V1TimelineEntry = V1TimelineCredited | V1TimelineGap | V1TimelineSkipped;

/** The most entries, and the most bytes of their JSON, that wait in the state for the timeline. */
export const V1_TIMELINE_MAX_OWED_ENTRIES = 128;
export const V1_TIMELINE_MAX_OWED_BYTES = 1_048_576;

/**
 * Why an owed entry was not written (fixed codes): the timeline could not be read; it is shorter than the
 * entry's number; the item at the entry's number is another entry; the append failed.
 */
export type V1TimelineFaultCode = 'journal-unreadable' | 'journal-short' | 'entry-mismatch' | 'append-failed';

/** The last reason an owed entry was not written: codes and numbers only, never an entry's text. */
export interface V1TimelineFault {
  code: V1TimelineFaultCode;
  /** The owed entry the write stopped at. */
  ordinal: number;
  /** The timeline's length as read then; null when it could not be read. */
  length: number | null;
  /** ISO time. */
  at: string;
}

/** PersistedBundleStrategyState.v1Timeline. */
export interface PersistedV1Timeline {
  next: number;
  owed: V1TimelineEntry[];
  /**
   * The marker of entries left out while `owed` is full. It is changed only while entries are owed before
   * it, and never written to the timeline from here: when nothing is owed before it, the next write that
   * adds an entry moves it into `owed`, closed, and from there it is written like any entry.
   */
  skipped?: V1TimelineSkipped | null;
  /** The last reason an owed entry was not written, as known to the write that last added an entry. */
  fault?: V1TimelineFault | null;
}

/** One stretch moved past without Review credit. Sequences are inclusive. */
export interface V1UnreviewedGap {
  fromSequence: Sequence;
  throughSequence: Sequence;
  reason: V1GapReason;
  /** The last specific cause (a fixed lowercase code, e.g. `start-exceeds-ceiling`, `invalid-decision`). */
  cause: string;
  /** ISO time the gap was recorded. */
  at: string;
  attempts: number;
}

export type ReviewWriteOpStatus = 'planned' | 'in-flight' | 'confirmed' | 'refused' | 'uncertain';

/**
 * One planned OKFy write, bound without its value: the concept, the exact
 * OKFy operation ID sent with the request, the CAS base and digests only.
 */
export interface ReviewWriteJournalOp {
  conceptId: string;
  /**
   * delete: an idle Review delete of a notes/ page (okfy_reorganize action "delete"). move: an idle Review move of
   * a notes/ page to a new notes/ ID (action "move"); `conceptId` is the old ID. fold: the Host's own update of a
   * notes/timeline/ page to `folded: true` (v1IdleReview.fold), an okfy_write update like any other.
   */
  mode: 'create' | 'update' | 'delete' | 'move' | 'fold';
  /** The `operation_id` of the OKFy request (a lowercase UUID), fixed before dispatch. */
  operationId: string;
  /** CAS base sent as `expect_sha256`: a 64-hex digest, or `absent` for a create. */
  baseSha256: string;
  /**
   * sha256 of the body sent (a digest, never the body). OKFy adds frontmatter, so this is not the stored version.
   * A delete: sha256 of its canonical request (reviewDeleteRequestSha256).
   */
  requestSha256: string;
  /**
   * delete: the page that replaces the deleted one; OKFy rewrites the links to it there.
   * move: the page's new ID (required); OKFy rewrites the links to it there.
   */
  destination?: string;
  /**
   * delete and move: every base sent, the page's own (= baseSha256) and each rewritten backlink's; a move's
   * destination as `absent`.
   */
  bases?: Record<string, string>;
  /**
   * planned: recorded, never dispatched. in-flight: recorded durably, then
   * dispatched; no outcome recorded (a lost process leaves this). confirmed:
   * verified direct receipt. refused: OKFy stated it wrote nothing.
   * uncertain: dispatched, outcome unknown.
   */
  status: ReviewWriteOpStatus;
  /** confirmed only: the receipt's commit and stored version digest (`absent` for a delete, and for a move's old ID). */
  commit?: string;
  versionSha256?: string;
}

export type ReviewWriteHoldReason =
  | 'uncertain-effect'
  | 'incomplete-plan'
  | 'credit-not-finalized'
  | 'process-lost';

/**
 * The OKFy writer process a plan's writes are dispatched through: the Host
 * process that launched it (a random ID per process, never persisted
 * elsewhere) and that process's count of opened Review clients.
 */
export interface ReviewWriterIdentity {
  host: string;
  epoch: number;
}

export interface ReviewWriteJournal {
  version: 2;
  planId: string;
  createdAt: number;
  /** The active generation when the plan started; must still be the state's. */
  activeGeneration: `gen.${number}`;
  /** The reviewed frontier when the plan started; a hold never advances it, so it must equal the state's. */
  reviewedThroughSequence: Sequence;
  /** The frontier the plan would have credited had it completed (diagnostic only). */
  proposedThroughSequence: Sequence;
  /** Confirmed core before the plan: path and digest of each file, no contents. */
  coreBefore: Array<{ relativePath: string; sha256: string }>;
  /** Snapshot digest of that confirmed core; must equal the state's confirmed generation. */
  coreBeforeSha256: string;
  /** The writer every operation of this plan is dispatched through. */
  writer: ReviewWriterIdentity;
  ops: ReviewWriteJournalOp[];
  /** writing: the plan is being applied. blocked: stopped; explicit reconciliation required. */
  state: 'writing' | 'blocked';
  blockedReason?: ReviewWriteHoldReason;
  /**
   * Why the Review that planned these writes started (write-origin.ts): one record for the plan, so that no
   * two of its operations can differ, fixed before the first dispatch. The `note` of each request is built
   * from it alone. Absent in a journal written before this field existed: such a journal is read as it is
   * and nothing is put in its place.
   */
  origin?: import('./write-origin.js').ReviewWriteOrigin;
  /**
   * Present (and `true`) when the plan's writes also carry the origin as OKFy's fields `label` and `span` (before rc.7 as one,
   * `write_origin`), from which OKFy forms the commit message: the connected OKFy listed them when the plan began.
   * Recorded so that the request of an operation is given by the journal alone. Absent: the `note` alone.
   */
  originStructured?: true;
  /** Only in a journal of rc.4 to rc.6: the digest of the rows the Review read. Read, and not used: main's page proves them. */
  sourceSha256?: string;
}

/**
 * landed: committed proof of the recorded operation, concept still at that
 * version. not-landed: no trace, and no writer of it can still commit.
 * uncommitted: working-tree bytes without committed proof. writer-unsettled:
 * no trace, but the writer it was dispatched to is not proven to have exited.
 * unclear (gitPublication): every writer is excluded and the evidence
 * contradicts itself, so nothing can say which it was; a gap says so.
 * diverged: anything else. Only landed, not-landed and unclear settle an operation.
 */
export type ReviewWriteReconciledOutcome = 'landed' | 'not-landed' | 'unclear' | 'uncommitted' | 'writer-unsettled' | 'diverged';

/**
 * What an operator must name, exactly, to reconcile one hold: the runtime
 * agent, the bundle (its pinned DNA manifest digest) and the hold's one open
 * operation. Anything else is refused before any evidence is read.
 */
export interface ReviewWriteReconcileBinding {
  agentName: string;
  bundleDnaSha256: string;
  operationId: string;
}

/**
 * Why a reconciliation ended as it did: a closed set. Each code has one fixed
 * sentence (`REVIEW_WRITE_RECONCILE_TEXT`); no exception or bundle text is
 * ever part of a result.
 */
export type ReviewWriteReconcileCode =
  | 'reconciled'
  | 'already-running'
  | 'binding-required'
  | 'review-running'
  | 'store-unavailable'
  | 'binding-mismatch'
  | 'no-durable-record'
  | 'no-hold'
  | 'journal-unreadable'
  | 'operation-mismatch'
  | 'dna-unavailable'
  | 'evidence-unreadable'
  | 'writer-foreign'
  | 'writer-exit-unconfirmed'
  | 'state-changed'
  | 'diverged'
  | 'uncommitted'
  | 'writer-unsettled'
  | 'core-uncommitted'
  | 'core-not-confirmed'
  | 'recorded-core-unbound'
  | 'head-moved'
  | 'publication-unsettled'
  | 'ledger-unknown'
  | 'ledger-changed'
  | 'ledger-invalid'
  | 'ledger-short'
  | 'ledger-fragment'
  | 'main-not-validated'
  | 'save-failed';

export interface ReviewWriteReconciliation {
  /** True when the hold was cleared. False: still blocked (see `code`, `reason` and `ops`). */
  resolved: boolean;
  code: ReviewWriteReconcileCode;
  /** The code's fixed sentence (a journal-unreadable result adds the strict reader's own fixed reason). */
  reason?: string;
  planId?: string;
  ops: Array<{ conceptId: string; operationId: string; recorded: ReviewWriteOpStatus; outcome: ReviewWriteReconciledOutcome }>;
  /** Set when landed core effects were staged; the reviewed frontier is never advanced by reconciliation. */
  pendingGeneration?: `gen.${number}`;
  reviewedThroughSequence?: Sequence;
  /** The bundle commit the evidence was read at. */
  bundleHead?: string;
  /** Set (a fixed sentence) when the Review client was closed to drain its writer and could not be reopened; restart the module to review again. */
  reviewClientClosed?: string;
}

/**
 * What an authenticated operator needs to see of one durable hold in order to
 * name it exactly: identifiers, digests and statuses only. No concept body,
 * no recorded core file list, no bundle path.
 */
export interface ReviewWriteHoldView {
  agentName: string;
  /** The pinned DNA manifest digest this strategy is bound to (compare it with the recipe's). */
  bundleDnaSha256: string;
  /** False: the stored record is malformed or not bound to this state; it names no operation and cannot be reconciled. */
  readable: boolean;
  /** The hold's one open operation: the `operationId` a reconciliation must name. Absent when not readable. */
  openOperationId?: string;
  planId?: string;
  state?: 'writing' | 'blocked';
  blockedReason?: ReviewWriteHoldReason;
  /** True when the plan's writer was launched by this running Host process (the only writer it can fence). */
  writerOfThisHost?: boolean;
  /** gitPublication: the plan's attempt while it is not settled, with what OKFy last said of it (closed values and plain lock file names). */
  publication?: {
    attempt: string;
    /** `opened`: no intent was announced. */
    phase: 'opened' | 'intent' | 'pending' | 'diverged' | 'settled' | 'fenced';
    evidence: 'not-asked' | 'no-answer' | 'mixed' | 'uncertain' | 'old-version';
    contradiction?: string;
    /** Leftover Git lock files, relative to the Git directory. The Host removes none. */
    locks: string[];
  };
  activeGeneration: `gen.${number}`;
  pendingGeneration: `gen.${number}` | null;
  reviewedThroughSequence: Sequence;
  ops: Array<{ conceptId: string; operationId: string; mode: 'create' | 'update' | 'delete' | 'move' | 'fold'; status: ReviewWriteOpStatus }>;
}


/** The window of the agent as it stands: where it begins, and the notes that open it. A fork that reads the conversation starts there. */
export type StandingWindow = Pick<ForkedWindow, 'anchor' | 'opening' | 'beside'>;
