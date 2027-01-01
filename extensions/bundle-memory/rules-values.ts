/**
 * The values that rules (rules.ts) work with: words, numbers with or without a unit, lengths of time, days and instants, and times of the
 * clock. Pure functions over the text of a cell or of a word in a rule.
 */
import { dayOf, factDate, instantAt, nameKey, type FactNames } from './facts.js';

/** `key` is the same for two spellings of one thing; `text` is what is shown. `at`: the instant, where a time was given. */
export type Value = { kind: 'text'; key: string; text: string } | { kind: 'number'; key: string; text: string; number: number; unit?: string }
  | { kind: 'day'; key: string; text: string; day: number; at?: number } | { kind: 'clock'; key: string; text: string; minutes: number };
export type NumberValue = Extract<Value, { kind: 'number' }>;
export type DayValue = Extract<Value, { kind: 'day' }>;

export const DAY = 86_400_000;
export const MINUTE = 60_000;
/** An empty cell. */
export const NONE: Value = { kind: 'text', key: '', text: '' };

// ---------------------------------------------------------------- numbers
// `1,000` and `1 000` are a thousand, `2.5` and `2,5` two and a half.
const DIGITS = String.raw`(\d{1,3}(?:[, \u00a0]\d{3})+|\d+)(?:\.(\d+)|,(\d{1,2}))?`;
const SIGNED = new RegExp(String.raw`^([-+]?)\s?([$€£₴]?)\s?${DIGITS}\s?(%|[$€£₴]|[\p{L}°][\p{L}\p{M}°./²³ʼ'-]{0,11})?$`, 'u');
const UNITS: Record<string, string> = { usd: '$', eur: '€', uah: '₴', грн: '₴', 'грн.': '₴', gbp: '£' };
/** The unit of a length of time, kept in minutes. Minutes of one word, as people write them. */
export const MINUTES = 'min';
const LENGTHS: Record<string, number> = Object.fromEntries([
  ...['h', 'hr', 'hrs', 'hour', 'hours', 'г', 'год', 'год.', 'година', 'години', 'годин', 'годину', 'ч', 'час', 'часа', 'часов'].map(word => [word, 60]),
  ...['min', 'min.', 'mins', 'minute', 'minutes', 'хв', 'хв.', 'хвилина', 'хвилини', 'хвилин', 'хвилину', 'мин', 'мин.', 'минут', 'минута', 'минуты'].map(word => [word, 1]),
]);
/** Numbers are kept as they come out, and shown and compared without the last digits, where 0.1 + 0.2 is not 0.3. */
export const tidy = (n: number): number => Number(n.toPrecision(12));

function lengthText(minutes: number): string {
  const [whole, rest] = [Math.floor(Math.abs(minutes) / 60), tidy(Math.abs(minutes) % 60)];
  return `${minutes < 0 ? '-' : ''}${whole ? `${whole} h` : ''}${whole && rest ? ' ' : ''}${rest || !whole ? `${rest} min` : ''}`;
}
/** `unit`: a currency, a percent sign, a word such as km, or MINUTES. $100 and €100 are two numbers; 100 without a unit goes with either. */
export const numberValue = (exact: number, unit?: string, shown?: string): NumberValue => {
  const number = tidy(exact);
  const text = shown ?? (unit === undefined ? String(number) : unit === MINUTES ? lengthText(number) : unit === '%' ? `${number}%`
    : /^[$€£₴]$/.test(unit) ? `${number < 0 ? '-' : ''}${unit}${Math.abs(number)}` : `${number} ${unit}`);
  return { kind: 'number', key: `n${number}${unit ?? ''}`, text, number: exact, ...(unit === undefined ? {} : { unit }) };
};
/** The unit that two numbers have together, or null where they have two: a length of time goes with no plain number, which could mean hours or days. */
export const unitOf = (a: NumberValue, b: NumberValue): string | undefined | null => a.unit === b.unit ? a.unit
  : a.unit === MINUTES || b.unit === MINUTES ? null : a.unit === undefined || b.unit === undefined ? a.unit ?? b.unit : null;
function readNumber(text: string): NumberValue | null {
  const m = SIGNED.exec(text);
  if (!m) return null;
  const [, sign, before, whole, dot, comma, after] = m;
  if (before && after) return null;
  const n = Number(`${whole!.replace(/[, \u00a0]/g, '')}.${dot ?? comma ?? '0'}`) * (sign === '-' ? -1 : 1);
  const word = (before || after || '').toLowerCase();
  const length = LENGTHS[word];
  if (length !== undefined) return numberValue(n * length, MINUTES, text);
  return numberValue(n, word ? UNITS[word] ?? word : undefined, text);
}

// ---------------------------------------------------------------- days, instants and clocks
const pad = (n: number): string => String(n).padStart(2, '0');
export const clockText = (minutes: number): string => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
export const clockValue = (minutes: number): Value => ({ kind: 'clock', key: `c${minutes}`, text: clockText(minutes), minutes });
/** Minutes since midnight of `08:00` or `8:00`, or null. */
export function readClock(text: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
}
const isoDay = (day: number): string => new Date(day * DAY).toISOString().slice(0, 10);
/** A day; one with `at` is shown with the time that clocks of the zone had. */
export const dayValue = (day: number, at?: number, zone = 'UTC'): DayValue => ({
  kind: 'day', key: `d${day}${at === undefined ? '' : `t${at}`}`, day, ...(at === undefined ? {} : { at }),
  text: at === undefined ? isoDay(day) : `${isoDay(day)} ${clockText(clockAt(at, zone))}`,
});
export const dayNumber = (at: number, zone: string): number => Date.parse(dayOf(at, zone)) / DAY;
/** An instant, on its day of the zone. */
export const instantValue = (at: number, zone: string): DayValue => dayValue(dayNumber(at, zone), at, zone);
/** What the clocks of the zone show, in minutes since midnight. */
const clockFormats = new Map<string, Intl.DateTimeFormat>();
export function clockAt(at: number, zone: string): number {
  let format = clockFormats.get(zone);
  if (!format) clockFormats.set(zone, format = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }));
  const [hour, minute] = format.format(at).split(':').map(Number) as [number, number];
  return hour * 60 + minute;
}
/** The instant at which clocks of the zone show `minutes` on a day; where they leap over it, as far after the leap. */
export const atClock = (day: number, minutes: number, zone: string): number => instantAt(day * DAY + minutes * MINUTE, zone);
/** The days that a date can name: years 1 to 9999. */
export const isDay = (day: number): boolean => Number.isInteger(day) && day >= -719_162 && day <= 2_932_896;
/** A day of the zone, or null. */
export function readDay(text: string, zone: string): DayValue | null {
  const span = factDate(text, zone);
  if (typeof span === 'string') return null;
  return dayValue(dayNumber(span.start, zone), span.end > span.start ? undefined : span.start, zone);
}

// ---------------------------------------------------------------- days of the week
const WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const weekdays = new Map<string, number>();
for (let i = 0; i < 7; i++) {
  // 2024-01-01 was a Monday.
  const day = new Date(Date.UTC(2024, 0, 1 + i));
  for (const language of ['en', 'uk', 'ru', 'be', 'pl', 'cs', 'de', 'fr', 'es', 'it', 'pt']) {
    const word = nameKey(new Intl.DateTimeFormat(language, { weekday: 'long', timeZone: 'UTC' }).format(day));
    if (!weekdays.has(word)) weekdays.set(word, i);
  }
}
for (const [i, words] of ['mon пн', 'tue вт', 'wed ср середу среду', 'thu чт', 'fri пт п\'ятницю пятницу', 'sat сб суботу субботу', 'sun нд вс неділю'].entries()) {
  for (const word of words.split(' ')) weekdays.set(nameKey(word), i);
}
/** The day of the week as a value: it is the same as the word for it in a cell, in any language above. */
export const weekdayValue = (day: number): Value => { const i = (((day + 3) % 7) + 7) % 7; return { kind: 'text', key: `w${i + 1}`, text: WEEK[i]! }; };

// ---------------------------------------------------------------- reading and comparing
export const textValue = (text: string, names?: FactNames): Value => {
  const key = names ? names.key(text) : nameKey(text);
  const week = weekdays.get(key);
  return { kind: 'text', key: week === undefined ? `s${key}` : `w${week + 1}`, text };
};
export function readValue(text: string, zone: string, names?: FactNames): Value {
  const minutes = readClock(text);
  return readNumber(text) ?? (minutes === null ? null : clockValue(minutes)) ?? readDay(text, zone) ?? textValue(text, names);
}
export const same = (a: Value, b: Value): boolean => a.key === b.key || (a.kind === 'number' && b.kind === 'number' && tidy(a.number) === tidy(b.number) && unitOf(a, b) !== null) ||
  (a.kind === 'day' && b.kind === 'day' && a.day === b.day && (a.at === undefined || b.at === undefined));
/** The key without a unit. */
export const plainKey = (own: Value): string => own.kind === 'number' ? `n${tidy(own.number)}` : own.key;
/** Below, at or above zero; null where the two have no order. A day and a time on it have none but "the same". */
export function order(a: Value, b: Value): number | null {
  if (a.kind === 'number' && b.kind === 'number') return unitOf(a, b) === null ? null : tidy(a.number) - tidy(b.number);
  if (a.kind === 'day' && b.kind === 'day') return a.at !== undefined && b.at !== undefined ? a.at - b.at : a.day - b.day;
  if (a.kind === 'clock' && b.kind === 'clock') return a.minutes - b.minutes;
  return null;
}
