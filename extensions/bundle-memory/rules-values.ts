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
// `1,000` and `1 000` are a thousand, `2.5` and `2,5` two and a half, `0,125` an eighth.
const DIGITS = String.raw`([1-9]\d{0,2}(?:[, \u00a0]\d{3})+|\d+)(?:\.(\d+)|,(\d{1,2}|(?<=\D0,|^0,)\d+))?`;
const SIGNED = new RegExp(String.raw`^([-+]?)\s?([$€£₴]?)\s?${DIGITS}\s?(%|[$€£₴]|[\p{L}°][\p{L}\p{M}°./²³ʼ'-]{0,11})?$`, 'u');
const UNITS: Record<string, string> = { usd: '$', eur: '€', uah: '₴', грн: '₴', 'грн.': '₴', gbp: '£' };
/** The units of a length of time: what has hours is kept in minutes, days and weeks in days, months and years in months, which have no fixed length. */
export const MINUTES = 'min';
export const DAYS = 'days';
export const MONTHS = 'months';
/** Each with its size in the unit, as people write them. `г` is none, which may be a gram. */
const LENGTHS: Record<string, { unit: string; size: number }> = Object.fromEntries(([
  [MINUTES, 60, 'h hr hrs hour hours год год. година години годин годину ч час часа часов'],
  [MINUTES, 1, 'min min. mins minute minutes хв хв. хвилина хвилини хвилин хвилину мин мин. минут минута минуты минуту'],
  [MINUTES, 1 / 60, 'sec secs second seconds сек сек. секунда секунди секунд секунду секунды'],
  [DAYS, 1, 'day days день дні днів дня доба доби діб добу дн дн. дни дней сутки суток'],
  [DAYS, 7, 'week weeks wk wks тиждень тижні тижнів тижня тиж тиж. неделя недели недель неделю нед нед.'],
  [MONTHS, 1, 'month months місяць місяці місяців місяця міс міс. месяц месяца месяцев мес мес.'],
  [MONTHS, 12, 'year years yr yrs рік роки років року лет года'],
] as const).flatMap(([unit, size, words]) => words.split(' ').map(word => [word, { unit, size }])));
const isLength = (unit: string | undefined): boolean => unit === MINUTES || unit === DAYS || unit === MONTHS;
/** Numbers are kept as they come out, and shown and compared without the last digits, where 0.1 + 0.2 is not 0.3. */
export const tidy = (n: number): number => Number(n.toPrecision(12));

function lengthText(minutes: number): string {
  const [whole, rest] = [Math.floor(Math.abs(minutes) / 60), tidy(Math.abs(minutes) % 60)];
  return `${minutes < 0 ? '-' : ''}${whole ? `${whole} h` : ''}${whole && rest ? ' ' : ''}${rest || !whole ? `${rest} min` : ''}`;
}
/** `unit`: a currency, a percent sign, a word such as km, or MINUTES. $100 and €100 are two numbers; 100 without a unit goes with either. */
export const numberValue = (exact: number, unit?: string, shown?: string): NumberValue => {
  const number = tidy(exact);
  const text = shown ?? (unit === undefined ? String(number) : unit === MINUTES ? lengthText(number) : unit === DAYS || unit === MONTHS ? `${number} ${Math.abs(number) === 1 ? unit.slice(0, -1) : unit}` : unit === '%' ? `${number}%`
    : /^[$€£₴]$/.test(unit) ? `${number < 0 ? '-' : ''}${unit}${Math.abs(number)}` : `${number} ${unit}`);
  return { kind: 'number', key: `n${number}${unit ?? ''}`, text, number: exact, ...(unit === undefined ? {} : { unit }) };
};
/**
 * The unit that two numbers have together, or null where they have two. A plain number goes with any unit but hours, minutes and months: 3 beside
 * a length of time could mean hours or days, and beside days it is a count of them, as between two days. Zero is nothing of whatever it is.
 */
export function unitOf(a: NumberValue, b: NumberValue): string | undefined | null {
  if (a.unit === b.unit) return a.unit;
  if (a.unit !== undefined && b.unit !== undefined) return null;
  const [own, bare] = a.unit === undefined ? [b, a] : [a, b];
  return isLength(own.unit) && own.unit !== DAYS && bare.number !== 0 ? null : own.unit;
}
/** Days beside hours are 24 of them. */
export function inOneUnit(a: NumberValue, b: NumberValue): [NumberValue, NumberValue] {
  const hours = (one: NumberValue): NumberValue => one.unit === DAYS ? { ...one, number: one.number * 1440, unit: MINUTES } : one;
  return a.unit === MINUTES && b.unit === DAYS ? [a, hours(b)] : a.unit === DAYS && b.unit === MINUTES ? [hours(a), b] : [a, b];
}
/** Whether two numbers cannot be compared because one is a length of time and the other is not, or not such a one. */
export const mixesTime = (a: NumberValue, b: NumberValue): boolean => unitOf(a, b) === null && (isLength(a.unit) || isLength(b.unit));
/** The day so many months later; the last of the month where it has no such day. Null for a part of a month. */
export function addMonths(day: number, months: number): number | null {
  if (!Number.isInteger(months)) return null;
  const from = new Date(day * DAY);
  const first = Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + months, 1);
  const last = new Date(Date.UTC(new Date(first).getUTCFullYear(), new Date(first).getUTCMonth() + 1, 0)).getUTCDate();
  return first / DAY + Math.min(from.getUTCDate(), last) - 1;
}
function readNumber(text: string): NumberValue | null {
  const m = SIGNED.exec(text);
  if (!m) return null;
  const [, sign, before, whole, dot, comma, after] = m;
  if (before && after) return null;
  const n = Number(`${whole!.replace(/[, \u00a0]/g, '')}.${dot ?? comma ?? '0'}`) * (sign === '-' ? -1 : 1);
  const word = (before || after || '').toLowerCase();
  const length = LENGTHS[word];
  if (length !== undefined) return numberValue(n * length.size, length.unit, text);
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
/** The instant at which clocks of the zone show `minutes` on a day; where they leap over it, as much later as they leap. */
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
const sameNumber = (a: NumberValue, b: NumberValue): boolean => { const [x, y] = inOneUnit(a, b); return tidy(x.number) === tidy(y.number) && unitOf(x, y) !== null; };
/** Whether two values are one thing: 100 is $100, a day is any time on it, and 24 hours are a day. */
export const same = (a: Value, b: Value): boolean => a.key === b.key || (a.kind === 'number' && b.kind === 'number' && sameNumber(a, b)) ||
  (a.kind === 'day' && b.kind === 'day' && a.day === b.day && (a.at === undefined || b.at === undefined));
/** The key without a unit. */
export const plainKey = (own: Value): string => own.kind === 'number' ? `n${tidy(own.number)}` : own.key;
/** Below, at or above zero; null where the two have no order. A day and a time on it have none but "the same". */
export function order(a: Value, b: Value): number | null {
  if (a.kind === 'number' && b.kind === 'number') {
    const [x, y] = inOneUnit(a, b);
    return unitOf(x, y) === null ? null : tidy(x.number) - tidy(y.number);
  }
  if (a.kind === 'day' && b.kind === 'day') return a.at !== undefined && b.at !== undefined ? a.at - b.at : a.day - b.day;
  if (a.kind === 'clock' && b.kind === 'clock') return a.minutes - b.minutes;
  return null;
}
/** One order for all values of a kind, equal ones included, so that what is picked among them rests on no order of rows: a day comes before the times on it. */
export const firmOrder = (a: Value, b: Value): number => order(a, b) || (a.kind === 'day' && b.kind === 'day' ? instant(a) - instant(b) : 0) || Number(a.key > b.key) - Number(a.key < b.key);
/** A day, with or without a time, as a number that grows with time. */
export const instant = (value: Value): number => value.kind === 'day' ? value.day * 2 * DAY + (value.at === undefined ? 0 : value.at - value.day * DAY + DAY / 2) : 0;
/** Of two values that are the same, the one that says more: the day with its time, the number with its unit, and days before hours. */
export const fuller = (a: Value, b: Value): Value => a.kind === 'number' && a.unit === DAYS && b.kind === 'number' ? a : (b.kind === 'day' && b.at !== undefined) || (b.kind === 'number' && b.unit !== undefined) ? b : a;
/** Whole days that are written in hours. */
const wholeDays = (own: Value): boolean => own.kind === 'number' && own.unit === MINUTES && tidy(own.number) % 1440 === 0;
/** What `same` values have in common: for a list by value. */
export const looseKey = (own: Value): string => own.kind === 'day' ? `d${own.day}` : own.kind === 'number' && wholeDays(own) ? `n${tidy(own.number) / 1440}` : plainKey(own);
/** Whether a value may be the same as one with another key. */
export const isOpen = (own: Value): boolean => own.kind === 'day' ? own.at === undefined : own.kind === 'number' && (own.unit === undefined || own.unit === DAYS || wholeDays(own));
