/**
 * Reminders (the `rules` option): at the time that a rule `remind(...) on T` or `alarm(...) on T` gives, the Host stores one message for the
 * agent and asks for one turn, and the agent tells the person where they talk. Nothing is sent past the agent: it knows the channel and the
 * language, and whether the person has said meanwhile that it is done, which memory learns only from the next Review.
 *
 *  - `remind` waits for the end of quiet hours, which are a fact of the memory (`reminders | quiet hours | 22:00-08:00`); `alarm` does not.
 *  - What fell due while the Host was down or the computer slept is told once it is back, with the time it was due: that of the last day, no older.
 *  - What waited is looked at once more before it is told: what the rules say no longer is dropped.
 *  - Each is told once. What was told is kept beside the bundle's Git data and not in the conversation, so that a conversation that is
 *    rolled back or begun anew repeats none, and a commit holds none of it.
 *  - A time that had passed before memory knew of it is not told.
 *  - A reminder that cannot be worked out, as after a slip in an edit, is told to the agent once: else nobody would miss it.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dayOf, holdsAt, nameKey, type Facts } from './facts.js';
import { conclusionsOf, hasRules, reminderText } from './rules-read.js';
import { concludes, type Conclusions } from './rules.js';
import { atClock, clockAt, clockText, DAY, dayNumber, MINUTE, readClock } from './rules-values.js';

/** The module's own event: it is time to store what is due. */
export const REMINDER_EVENT = 'bundle-memory:reminder';
/** `metadata.kind` of the stored row. */
export const REMINDER_KIND = 'bundle-memory-reminder';
const STATE_FILE = 'bundle-memory-reminders.json';
/** How long after its time a missed reminder is still told. */
export const MISSED_FOR = DAY;
/** The longest between two looks at what the branch holds. */
const LOOK_MS = MINUTE;
/** An ask for a turn that came to nothing is made again after this. */
const ASK_AGAIN_MS = MINUTE;
/** A reminder later than this is told with the time it was due. */
const LATE = 2 * MINUTE;
const MAX_LISTED = 20;
export const QUIET_SUBJECT = 'reminders';
export const QUIET_PROPERTY = 'quiet hours';

interface Due { key: string; at: number; text: string; alarm?: true }
/** `seen`: up to when all that was due has been taken up. `waiting`: due and not told yet. `told`, `broken`: by key, with the time. */
export interface ReminderState { version: 1; seen: number; waiting: Due[]; told: Record<string, number>; broken: Record<string, number> }

const digest = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);
const dueOf = (c: Conclusions): Due[] => c.reminders.map(({ tuple, at, alarm }) =>
  ({ key: digest(`${tuple.name}|${tuple.values.slice(0, -1).map(({ key }) => key).join('|')}|${at}`), at, text: reminderText(tuple), ...(alarm ? { alarm: true as const } : {}) }));

/** The quiet hours that hold now, in minutes since midnight, or null where there are none or they cannot be read. */
export function quietHours(facts: Facts, now: number): { from: number; to: number } | null {
  const line = facts.lines.find(one => one.subjectNames.some(name => nameKey(name) === QUIET_SUBJECT) && one.propertyNames.some(name => nameKey(name) === QUIET_PROPERTY));
  const held = line && holdsAt(line.rows, now);
  if (held?.kind !== 'value') return null;
  const [from, to, ...more] = held.values[0]!.split(/\s*(?:-|–|—)\s*/).map(readClock);
  return from === undefined || to === undefined || from === null || to === null || more.length || from === to ? null : { from, to };
}
const inQuiet = (quiet: { from: number; to: number } | null, minutes: number): boolean =>
  quiet !== null && (quiet.from < quiet.to ? minutes >= quiet.from && minutes < quiet.to : minutes >= quiet.from || minutes < quiet.to);

export interface Look {
  state: ReminderState;
  /** What is to be told now, and the reminders that will never come. */
  due: Due[];
  broken: Array<{ key: string; text: string }>;
  /** When to look again: the next reminder, the end of quiet hours, or when the conclusions may be others. */
  next: number;
}
/** What is due at `now`, and the state that says so. `before`: null at the first look ever, when nothing is missed yet. */
export function lookAt(facts: Facts, before: ReminderState | null, now: number): Look {
  const state: ReminderState = before ? { ...before, waiting: [...before.waiting], told: { ...before.told }, broken: { ...before.broken } } : { version: 1, seen: now, waiting: [], told: {}, broken: {} };
  // A clock that was put back shows some hours again: what was told in them is known by its key.
  const since = Math.max(Math.min(state.seen, now), now - MISSED_FOR);
  const made = hasRules(facts) ? conclusionsOf(facts, now, 'reminders') : null;
  // A rule speaks of `today`, so what an earlier day had is worked out as of its end.
  const days = new Map<number, Map<string, Due>>();
  const ofDay = (day: number): Map<string, Due> => {
    let own = days.get(day);
    if (!own) days.set(day, own = new Map((made ? dueOf(day === dayNumber(now, facts.zone) ? made : concludes(facts, facts.rules, atClock(day + 1, 0, facts.zone) - MINUTE)) : []).map(one => [one.key, one])));
    return own;
  };
  const today = dayNumber(now, facts.zone);
  for (let day = dayNumber(since, facts.zone); day <= today; day++) {
    for (const one of ofDay(day).values()) {
      if (one.at > since && one.at <= now && !(one.key in state.told) && !state.waiting.some(({ key }) => key === one.key)) state.waiting.push(one);
    }
  }
  state.seen = now;
  for (const [key, at] of Object.entries(state.told)) if (at < now - 2 * MISSED_FOR) delete state.told[key];
  state.waiting = state.waiting.filter(({ key, at }) => at > now - MISSED_FOR && (ofDay(today).has(key) || ofDay(dayNumber(at, facts.zone)).has(key))).sort((a, b) => a.at - b.at);
  const quiet = quietHours(facts, now);
  const hushed = inQuiet(quiet, clockAt(now, facts.zone));
  const silent = new Map((made?.silent ?? []).map(({ rule, why }) => [digest(`${rule.page}|${rule.text}`), { text: `${rule.text} (${rule.page}): ${why}`.slice(0, 600) }]));
  // One that was put right and breaks again is told again.
  for (const key of Object.keys(state.broken)) if (!silent.has(key)) delete state.broken[key];
  const coming = made?.reminders.map(({ at }) => at).filter(at => at > now) ?? [];
  const day = (minutes: number): number => { const at = atClock(today, minutes, facts.zone); return at > now ? at : atClock(today + 1, minutes, facts.zone); };
  return {
    state, due: state.waiting.filter(({ alarm }) => alarm || !hushed),
    broken: hushed ? [] : [...silent].filter(([key]) => !(key in state.broken)).map(([key, { text }]) => ({ key, text })),
    next: Math.min(made?.remindersUntil ?? Infinity, ...coming, ...(hushed ? [day(quiet!.to)] : [])),
  };
}

/** The state once these are told. */
export const told = (state: ReminderState, { due, broken }: Pick<Look, 'due' | 'broken'>, now: number): ReminderState => ({
  ...state, waiting: state.waiting.filter(({ key }) => !due.some(one => one.key === key)),
  told: { ...state.told, ...Object.fromEntries(due.map(({ key, at }) => [key, at])) }, broken: { ...state.broken, ...Object.fromEntries(broken.map(({ key }) => [key, now])) },
});

/** The lines of the message: what is due, with its time. */
export function dueLines(due: readonly Due[], now: number, zone: string): string {
  const shown = due.slice(0, MAX_LISTED).map(({ at, text }) => {
    const time = `${dayOf(at, zone) === dayOf(now, zone) ? '' : `${dayOf(at, zone)} `}${clockText(clockAt(at, zone))}`;
    return `- ${time}${now - at > LATE ? ' (late)' : ''}: ${text}`;
  });
  return [...shown, ...(due.length > shown.length ? [`- and ${due.length - shown.length} more: memory--rules lists them`] : [])].join('\n');
}

/** What the module gives: the facts of the branch as they are now (`known`: the version looked at last), and an ask for onProcess to be called. */
export interface ReminderHost {
  /** The bundle in use, which a session may change. */
  root(): string;
  facts(known: string | undefined): { commit: string; facts?: Facts } | null;
  ask(): void;
  now(): number;
}

/** The clock of the reminders, from the start of the module to its stop. */
export class RuleReminders {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private root: string | undefined;
  private held: { commit: string; facts: Facts } | undefined;
  private state: ReminderState | null = null;
  private asked = -Infinity;
  constructor(private readonly host: ReminderHost) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.plan(0);
  }
  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  private plan(ms: number): void {
    if (!this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), ms);
    (this.timer as { unref?: () => void }).unref?.();
  }
  private tick(): void {
    let wait = LOOK_MS;
    try {
      const look = this.look();
      const now = this.host.now();
      if (look) {
        wait = Math.min(LOOK_MS, Math.max(look.next - now, 1000));
        if ((look.due.length || look.broken.length) && now - this.asked >= ASK_AGAIN_MS) { this.asked = now; this.host.ask(); }
      }
    } catch (err) {
      console.error(`[bundle-memory] the reminders were not looked at: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
    }
    this.plan(wait);
  }

  private look(): Look | null {
    const root = this.host.root();
    if (root !== this.root) { this.root = root; this.held = undefined; this.state = this.load(root); }
    const read = this.host.facts(this.held?.commit);
    // The notes cannot be read now: the next look takes up what fell due meanwhile.
    if (!read) return null;
    if (read.facts) this.held = { commit: read.commit, facts: read.facts };
    if (!this.held) return null;
    const look = lookAt(this.held.facts, this.state, this.host.now());
    this.save(look.state);
    return look;
  }

  /** What is due, for onProcess: from then on it counts as told. Null where nothing is (any more). */
  take(): { due: string; broken: string; zone: string } | null {
    this.asked = -Infinity;
    const look = this.look();
    if (!look || !(look.due.length || look.broken.length)) return null;
    const now = this.host.now();
    // Kept first: one that could not be kept would be told again and again.
    this.save(told(look.state, look, now));
    const { zone } = this.held!.facts;
    return { due: look.due.length ? dueLines(look.due, now, zone) : '', broken: look.broken.slice(0, MAX_LISTED).map(({ text }) => `- ${text}`).join('\n'), zone };
  }

  private load(root: string): ReminderState | null {
    const path = join(root, '.git', STATE_FILE);
    if (!existsSync(path)) return null;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as ReminderState;
      const times = (own: unknown): own is Record<string, number> => typeof own === 'object' && own !== null && Object.values(own).every(at => typeof at === 'number');
      if (raw.version === 1 && typeof raw.seen === 'number' && Array.isArray(raw.waiting) && raw.waiting.every(one => typeof one?.key === 'string' && typeof one.at === 'number' && typeof one.text === 'string') && times(raw.told) && times(raw.broken)) return raw;
    } catch { /* said below */ }
    console.warn(`[bundle-memory] ${path} cannot be read: what fell due before now is not told`);
    return null;
  }
  private save(state: ReminderState): void {
    const same = (a: ReminderState | null): string => JSON.stringify(a && { ...a, seen: 0 });
    const before = this.state;
    // `seen` alone is written now and then: after a kill some minutes are looked at again, and `told` knows what was told in them.
    if (before && same(before) === same(state) && Math.floor(before.seen / LOOK_MS) === Math.floor(state.seen / LOOK_MS)) { this.state = { ...state }; return; }
    const path = join(this.root!, '.git', STATE_FILE);
    writeFileSync(`${path}.new`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${path}.new`, path);
    this.state = state;
  }
}
