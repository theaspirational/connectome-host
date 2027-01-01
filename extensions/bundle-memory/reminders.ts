/**
 * Reminders (the `rules` option): at the time that a rule `remind(...) on T` or `alarm(...) on T` gives, the Host stores one message for the
 * agent and asks for one turn, and the agent tells the person where they talk. Nothing is sent past the agent: it knows the channel and the
 * language, and whether the person has said meanwhile that it is done, which memory learns only from the next Review.
 *
 *  - `remind` waits for the end of quiet hours, which are a fact of the memory (`reminders | quiet hours | 22:00-08:00`), and is due then;
 *    `alarm` does not.
 *  - What fell due while the Host was down or the computer slept is told once it is back, with the time it was due: that of the last day, no older.
 *  - What waited is looked at once more before it is told: what the rules say no longer is dropped.
 *  - Each is told once, and it counts as told once a request to the model carried its message: until then the turn is asked for again, as after
 *    a crash, a pause of the Host or a call that failed.
 *  - What was told is kept beside the bundle's Git data and not in the conversation, so that a conversation that is
 *    rolled back or begun anew repeats none, and a commit holds none of it.
 *  - A time that had passed before memory knew of it is not told.
 *  - A reminder that cannot be worked out, as after a slip in an edit, is told to the agent once: else nobody would miss it.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dayOf, holdsAt, nameKey, type Facts } from './facts.js';
import { renamePath } from './files.js';
import { conclusionsOf, hasRules, reminderText } from './rules-read.js';
import { concludes, type Conclusions } from './rules.js';
import { atClock, clockAt, clockText, DAY, dayNumber, MINUTE } from './rules-values.js';

/** The module's own event: it is time to store what is due. */
export const REMINDER_EVENT = 'bundle-memory:reminder';
/** `metadata.kind` of the stored row. */
export const REMINDER_KIND = 'bundle-memory-reminder';
const STATE_FILE = 'bundle-memory-reminders.json';
/** How long after its time a missed reminder is still told. */
export const MISSED_FOR = DAY;
/** The longest between two looks at what the branch holds. */
const LOOK_MS = MINUTE;
/** An ask for a turn that came to nothing is made again after this, and then after twice as long each time, up to the second. */
const ASK_AGAIN_MS = MINUTE;
const ASK_SELDOM_MS = 10 * MINUTE;
/** A stored message that was never seen in the conversation for so long is not there. */
const LOST_MS = 2 * MINUTE;
/** How long rules that take too long are waited for before that is said. */
const SLOW_FOR = 60 * MINUTE;
/** A computer whose clock shows less has not been told the time yet. */
const NO_CLOCK = Date.parse('2025-01-01');
/** A reminder later than this is told with the time it was due. */
const LATE = 2 * MINUTE;
const MAX_LISTED = 20;
export const QUIET_SUBJECT = 'reminders';
export const QUIET_PROPERTY = 'quiet hours';

interface Due { key: string; at: number; text: string; alarm?: true }
/** A message that was stored, and has not been read by all that is known. `broken`: the keys of what it says is wrong. `seen`: it was found in the conversation. */
interface Sent { id: string; at: number; due: Due[]; broken?: string[]; seen?: true }
/** `seen`: up to when all that was due has been taken up. `waiting`: due and not told yet. `told`, `broken`: by key, with the time. */
export interface ReminderState { version: 1; seen: number; waiting: Due[]; told: Record<string, number>; broken: Record<string, number>; sent?: Sent[] }

const digest = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);
type Known = Due & { spills?: true };
const dueOf = (c: Conclusions): Known[] => c.reminders.map(({ tuple, at, alarm, spills }) =>
  ({ key: digest(`${tuple.name}|${tuple.values.slice(0, -1).map(({ key }) => key).join('|')}|${at}`), at, text: reminderText(tuple), ...(alarm ? { alarm: true as const } : {}), ...(spills ? { spills } : {}) }));
/** `sure`: all rules were worked out, so what is not there is none. */
interface OfDay { all: Map<string, Known>; sure: boolean }
/** The reminders of another day than today, worked out as of its end: they are the same as long as the facts are. */
const otherDays = new WeakMap<Facts, Map<number, OfDay>>();
function remindersOf(facts: Facts, day: number): OfDay {
  const days = otherDays.get(facts) ?? new Map<number, OfDay>();
  otherDays.set(facts, days);
  let own = days.get(day);
  if (!own) {
    const made = concludes(facts, facts.rules, atClock(day + 1, 0, facts.zone) - MINUTE);
    own = { all: new Map(dueOf(made).map(one => [one.key, one])), sure: !made.hurried };
    if (own.sure) days.set(day, own);
  }
  return own;
}

interface Hours { from: number; to: number }
const TIME_OF_DAY = /(\d{1,2})(?:[:.](\d{2}))?(?: ?(?:([ap])\.?m\b\.?|(ранку|утра)|(вечора|вечера)|h\b|год(?!\p{L})\.?|o'clock))?/giu;
/** What may stand before, between and after the two times and changes nothing in them. A word that is not here, such as "not" or "weekends", may. */
const AROUND = /^(?:from|between|after|starting|з|із|від|після|с|от|после)?$/i;
const BETWEEN = /^(?:-|–|—|to|till|until|and|and before|до|по|і до|и до)$/i;
const BEHIND = /^(?:(?:daily|every day|every night|each day|each night|at night|local time|щодня|щоночі|кожен день|кожного дня|кожної ночі|ежедневно|каждый день|каждую ночь|UTC|GMT|[A-Z][a-z]+\/[A-Z][A-Za-z_]+)[ ,]*)*$/i;
/** Two times of day: 22:00-08:00, 22-8, "from 10pm to 8 am daily". Null where something else stands there too, as in "not before 8, not after 22". */
function readHours(text: string): Hours | null {
  const own = text.trim().replace(/\s+/g, ' ').replace(/[.;]$/, '');
  const times = [...own.matchAll(TIME_OF_DAY)];
  if (times.length !== 2) return null;
  const [a, b] = times as [RegExpExecArray, RegExpExecArray];
  const clear = (part: string): string => part.replace(/[(),]/g, ' ').trim();
  if (!AROUND.test(clear(own.slice(0, a.index))) || !BETWEEN.test(clear(own.slice(a.index + a[0].length, b.index))) || !BEHIND.test(clear(own.slice(b.index + b[0].length)))) return null;
  const [from, to] = times.map(([, hour, minute, half, morning, evening]) => {
    const late = half?.toLowerCase() === 'p' || evening !== undefined;
    const halved = half !== undefined || ((morning !== undefined || evening !== undefined) && Number(hour) <= 12);
    const h = halved ? (Number(hour) % 12) + (late ? 12 : 0) : Number(hour);
    return h > 24 || (half && Number(hour) > 12) || Number(minute ?? 0) > 59 ? NaN : (h % 24) * 60 + Number(minute ?? 0);
  }) as [number, number];
  return Number.isNaN(from) || Number.isNaN(to) || from === to ? null : { from, to };
}
/** The quiet hours that hold now, in minutes since midnight; null where there are none. `unread`: what stands there and is no such thing. */
export function quietHours(facts: Facts, now: number): { hours: Hours | null; unread?: string } {
  const line = facts.lines.find(one => one.subjectNames.some(name => nameKey(name) === QUIET_SUBJECT) && one.propertyNames.some(name => nameKey(name) === QUIET_PROPERTY));
  const held = line && holdsAt(line.rows, now);
  if (held?.kind !== 'value') return { hours: null };
  const hours = readHours(held.values[0]!);
  return hours || /^(?:none|no|ні|немає|нет)$/i.test(held.values[0]!.trim()) ? { hours } : { hours: null, unread: held.values[0]! };
}
const inQuiet = (quiet: Hours | null, minutes: number): boolean =>
  quiet !== null && (quiet.from < quiet.to ? minutes >= quiet.from && minutes < quiet.to : minutes >= quiet.from || minutes < quiet.to);

/** The next time that a clock in the zone shows these minutes, after `at`. */
function nextAt(at: number, minutes: number, zone: string): number {
  const own = atClock(dayNumber(at, zone), minutes, zone);
  return own > at ? own : atClock(dayNumber(at, zone) + 1, minutes, zone);
}
/** When one is to be told: at its time, or at the end of the quiet hours that it falls into. */
const tellAt = ({ at, alarm }: Due, quiet: Hours | null, zone: string): number => !alarm && inQuiet(quiet, clockAt(at, zone)) ? nextAt(at, quiet!.to, zone) : at;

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
  const made = hasRules(facts) ? conclusionsOf(facts, now, 'reminders') : null;
  // Rules that were stopped for the time they took say nothing of what is due: a quieter moment is waited for, and all since the last look is taken up then.
  if (made?.hurried && now - state.seen < SLOW_FOR) return { state, due: [], broken: [], next: now + LOOK_MS };
  // A clock that was put back shows some hours again: what was told in them is known by its key.
  const since = Math.max(Math.min(state.seen, now), now - MISSED_FOR);
  const today = dayNumber(now, facts.zone);
  const ofToday = new Map((made ? dueOf(made) : []).map(one => [one.key, one]));
  // A rule speaks of `today`, so what an earlier day had is worked out as of its end.
  let sure = !made?.hurried;
  const ofDay = (day: number): Map<string, Known> => {
    if (!made) return new Map();
    if (day === today) return ofToday;
    const own = remindersOf(facts, day);
    sure &&= own.sure;
    return own.all;
  };
  /** All that may fall on a day: its own, and what rules count from an hour of the day before and after it. */
  const on = (day: number): Known[] => [...ofDay(day).values(), ...(made?.spilling ? [day - 1, day + 1].flatMap(beside => [...ofDay(beside).values()].filter(one => one.spills)) : [])];
  const follows = new Map<string, Known>();
  for (let day = dayNumber(since, facts.zone); day <= today; day++) for (const one of on(day)) {
    follows.set(one.key, one);
    if (one.at > since && one.at <= now && !(one.key in state.told) && !state.waiting.some(({ key }) => key === one.key)) state.waiting.push(one);
  }
  state.seen = now;
  for (const [key, at] of Object.entries(state.told)) if (at < now - 2 * MISSED_FOR) delete state.told[key];
  for (const { at } of state.waiting) if (at > now - MISSED_FOR && at <= since) for (const one of on(dayNumber(at, facts.zone))) follows.set(one.key, one);
  if (!sure && before && before.seen <= now && now - before.seen < SLOW_FOR) return { state: { ...before }, due: [], broken: [], next: now + LOOK_MS };
  // Where not all was worked out, what waits is not known to hold no longer.
  const stays = (key: string): boolean => !sure || follows.has(key);
  const dropped = new Set(state.waiting.filter(({ key }) => !stays(key)).map(({ at }) => at));
  // In other words now, and at the same time: it is the same reminder.
  for (const one of follows.values()) if (dropped.has(one.at) && !(one.key in state.told) && !state.waiting.some(({ key }) => key === one.key)) state.waiting.push(one);
  state.waiting = state.waiting.filter(({ key, at }) => at > now - MISSED_FOR && stays(key)).map(({ key, at, text, alarm }) => ({ key, at, text, ...(alarm ? { alarm } : {}) })).sort((a, b) => a.at - b.at);
  const { hours: quiet, unread } = quietHours(facts, now);
  const hushed = inQuiet(quiet, clockAt(now, facts.zone));
  const silent = new Map((made?.silent ?? []).map(({ rule, why }) => [digest(`${rule.page}|${rule.text}`), { text: `${rule.text} (${rule.page}): ${why}`.slice(0, 600) }]));
  if (unread !== undefined && made?.reminds) silent.set(digest(`quiet|${unread}`), { text: `The fact "${QUIET_SUBJECT}", "${QUIET_PROPERTY}" says ${JSON.stringify(unread.slice(0, 100))}, which is no pair of times such as 22:00-08:00: so there are no quiet hours` });
  // One that was put right and breaks again is told again.
  for (const key of Object.keys(state.broken)) if (!silent.has(key)) delete state.broken[key];
  const coming = [...on(today)].map(({ at }) => at).filter(at => at > now);
  return {
    state, due: state.waiting.filter(({ alarm }) => alarm || !hushed),
    broken: hushed ? [] : [...silent].filter(([key]) => !(key in state.broken)).map(([key, { text }]) => ({ key, text })),
    next: Math.min(made?.remindersUntil ?? Infinity, ...coming, ...(hushed ? [nextAt(now, quiet!.to, facts.zone)] : [])),
  };
}

/** The state once these are told. */
export const told = (state: ReminderState, { due, broken }: Pick<Look, 'due' | 'broken'>, now: number): ReminderState => ({
  ...state, waiting: state.waiting.filter(({ key }) => !due.some(one => one.key === key)),
  told: { ...state.told, ...Object.fromEntries(due.map(({ key, at }) => [key, at])) }, broken: { ...state.broken, ...Object.fromEntries(broken.map(({ key }) => [key, now])) },
});

/** The lines of the message: what is due, with its time, and apart from it what was due before and is only to be told of. */
export function dueLines(due: readonly Due[], now: number, zone: string, quiet: Hours | null = null): { now: string; late: string } {
  const late = (one: Due): boolean => now - tellAt(one, quiet, zone) > LATE;
  const lines = (of: readonly Due[]): string => [...new Set(of.map(one => `- ${dayOf(one.at, zone) === dayOf(now, zone) ? '' : `${dayOf(one.at, zone)} `}${clockText(clockAt(one.at, zone))}` +
    `${tellAt(one, quiet, zone) === one.at ? '' : ' (waited for the end of the quiet hours)'}: ${one.text}`))].join('\n');
  return { now: lines(due.filter(one => !late(one))), late: lines(due.filter(late)) };
}

/** What the module gives: the facts of the branch as they are now (`known`: the version looked at last), and an ask for onProcess to be called. */
export interface ReminderHost {
  /** The bundle in use, which a session may change. */
  root(): string;
  facts(known: string | undefined): { commit: string; facts?: Facts } | null;
  /** `again`: for a message that is stored already, and no request carried it yet. */
  ask(again: boolean): void;
  /** What became of the message of that ID: `none` where the conversation does not hold it, `unknown` where nothing says. */
  message(id: string): 'read' | 'unread' | 'none' | 'unknown';
  /** No turn runs, waits or is held, and the Host is not paused. */
  idle(): boolean;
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
  /** When a turn was last asked for a message that is stored, and how often in a row it was not read. */
  private reminded = -Infinity;
  private asks = 0;
  private unreadable = false;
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
        const kept = this.state;
        const unread = this.settle(now);
        if (this.state !== kept) wait = 1000;
        const again = unread ? Math.max(this.reminded, unread.at) + Math.min(ASK_AGAIN_MS * 2 ** Math.max(this.asks - 1, 0), ASK_SELDOM_MS) : Infinity;
        wait = Math.min(wait, Math.max(again - now, 1000));
        if (look.due.length || look.broken.length) { if (now - this.asked >= ASK_AGAIN_MS) { this.asked = now; this.host.ask(false); } }
        else if (now >= again && this.host.idle()) {
          this.reminded = now;
          if (++this.asks === 3) console.warn('[bundle-memory] a reminder is stored and no turn came for it: where the agent\'s wake rules skip what they do not name, a rule for source "heartbeat" lets reminders through');
          this.host.ask(true);
        }
      }
    } catch (err) {
      console.error(`[bundle-memory] the reminders were not looked at: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
    }
    this.plan(wait);
  }

  /** Forgets the messages that were read, gives back what one that never arrived was to tell, and returns one that is still unread. */
  private settle(now: number): Sent | undefined {
    const state = this.state!;
    if (!state.sent?.length) { this.asks = 0; return undefined; }
    const [left, back, broken]: [Sent[], Due[], string[]] = [[], [], []];
    for (const one of state.sent) {
      const is = this.host.message(one.id);
      if (is === 'read' || (is === 'none' && one.seen)) continue;
      if (now - one.at > MISSED_FOR) { console.warn('[bundle-memory] a reminder was stored, and in a day no turn read it'); continue; }
      if (is === 'none' && now - one.at > LOST_MS && this.host.idle()) { back.push(...one.due); broken.push(...one.broken ?? []); }
      else left.push(is === 'unread' && !one.seen ? { ...one, seen: true } : one);
    }
    if (left.length !== state.sent.length || left.some((one, i) => one !== state.sent![i])) {
      const keys = new Set(back.map(({ key }) => key));
      this.save({ ...state, sent: left, waiting: [...state.waiting, ...back], told: Object.fromEntries(Object.entries(state.told).filter(([key]) => !keys.has(key))),
        broken: Object.fromEntries(Object.entries(state.broken).filter(([key]) => !broken.includes(key))) });
    }
    return left.find(one => one.seen);
  }
  /** Whether a stored message still has no turn, for onProcess of an ask that was made again. */
  unread(): boolean { return this.host.idle() && (this.state?.sent ?? []).some(({ id }) => this.host.message(id) === 'unread'); }

  private look(): Look | null {
    if (this.host.now() < NO_CLOCK) return null;
    const root = this.host.root();
    if (root !== this.root) { this.root = root; this.held = undefined; this.state = this.load(root); }
    const read = this.host.facts(this.held?.commit);
    // The notes cannot be read now: the next look takes up what fell due meanwhile.
    if (!read) {
      if (!this.unreadable) console.warn('[bundle-memory] the notes cannot be read now, so no reminder is worked out until they can: is a branch checked out?');
      this.unreadable = true;
      return null;
    }
    this.unreadable = false;
    if (read.facts) this.held = { commit: read.commit, facts: read.facts };
    if (!this.held) return null;
    const look = lookAt(this.held.facts, this.state, this.host.now());
    this.save(look.state);
    return look;
  }

  /** What is due, for onProcess: from then on it counts as told, unless the message with this ID never gets to the model. Null where nothing is (any more). */
  take(): { id: string; due: string; late: string; broken: string; zone: string } | null {
    this.asked = -Infinity;
    const all = this.look();
    if (!all || !(all.due.length || all.broken.length)) return null;
    // The rest comes with the next one.
    const look = { ...all, due: all.due.slice(0, MAX_LISTED), broken: all.broken.slice(0, MAX_LISTED) };
    const now = this.host.now();
    const id = digest(`${now}|${look.due.map(({ key }) => key).join('|')}|${look.broken.map(({ key }) => key).join('|')}`);
    // Kept first: one that could not be kept would be told again and again.
    const state = told(look.state, look, now);
    this.save({ ...state, sent: [...(state.sent ?? []), { id, at: now, due: look.due, ...(look.broken.length ? { broken: look.broken.map(({ key }) => key) } : {}) }] });
    this.asked = now;
    const { zone } = this.held!.facts;
    const lines = dueLines(look.due, now, zone, quietHours(this.held!.facts, now).hours);
    return { id, due: lines.now, late: lines.late, broken: look.broken.map(({ text }) => `- ${text}`).join('\n'), zone };
  }

  private load(root: string): ReminderState | null {
    const path = join(root, '.git', STATE_FILE);
    if (!existsSync(path)) return null;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as ReminderState;
      const times = (own: unknown): own is Record<string, number> => typeof own === 'object' && own !== null && Object.values(own).every(at => typeof at === 'number');
      if (raw.version === 1 && typeof raw.seen === 'number' && Array.isArray(raw.waiting) && raw.waiting.every(one => typeof one?.key === 'string' && typeof one.at === 'number' && typeof one.text === 'string') && times(raw.told) && times(raw.broken) &&
        (raw.sent === undefined || (Array.isArray(raw.sent) && raw.sent.every(one => typeof one?.id === 'string' && typeof one.at === 'number' && Array.isArray(one.due))))) return raw;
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
    renamePath(`${path}.new`, path);
    this.state = state;
  }
}
