import { isIsoPageDate } from './frontmatter-dates.js';

/** Ordinary turns only. No store, filesystem or cross-request state: one ranker per bounded read. */
export const MAX_QUERY_TERMS = 48;
/** What a spelling alternation or compound part adds, as a share of an exact stem. */
const ALTERNATE_WEIGHT = 0.25;

// Keep version strings and IDs whole. U+02BC is itself a Unicode letter: normalize before
// tokenizing, using it only inside Ukrainian words. All replacements preserve source offsets.
const WORD = /[\p{L}\p{N}]+(?:(?:[./]|[-_]+)[\p{L}\p{N}]+)*/gu;
function words(text: string) {
  return text.replace(/[’‘ʼʻ`´]/g, "'").replace(/(?<=[а-яіїєґ])'(?=[а-яіїєґ])/giu, 'ʼ').matchAll(WORD);
}

function normalized(word: string) {
  return word.toLowerCase().replaceAll('ʼ', '');
}

export function queryTerms(text: string) {
  const distinct = new Set<string>();
  for (const [word] of words(text)) distinct.add(normalized(word));
  return { terms: [...distinct].slice(0, MAX_QUERY_TERMS), truncated: distinct.size > MAX_QUERY_TERMS };
}

// One common noun/adjective ending, never a sequence of suffixes or a general prefix match.
// Leave short roots, mixed identifiers and non-Ukrainian alphabets alone.
const UKRAINIAN = /^[а-щьюяіїєґ]+$/;
const ENDING = /(?:і?ями|ами|ими|іми|ь?ого|ь?ому|ь?ої|ою|ею|і?єю|ом|ем|єм|ів|їв|ей|ах|і?ях|ам|і?ям|ий|ій|их|іх|им|ім|ія|ію|ії|[аиіїуоеєюяь])$/;
function stem(word: string) {
  if (word.length < 4 || !UKRAINIAN.test(word)) return word;
  const base = word.replace(ENDING, '');
  if (base.length < 3 || base === word) return word;
  // пам’яттю / пам’ять, рішення / рішень
  return base.replace(/([дтзсцлнжчш])\1$/, '$1');
}

// Letter-only compounds and pairs of alternatives. Keep versions, numbered IDs,
// paths (including a one-segment notes/ ID) and machine spellings intact.
function proseCompound(word: string) {
  return /^\p{L}+(?:-\p{L}+)+$/u.test(word) ||
    (/^\p{L}+\/\p{L}+$/u.test(word) && !/^(?:notes|core|dna|meta)\//i.test(word));
}

// WORD stops at the first colon of an ISO timestamp. Check the actual date/time
// before exposing day and month aliases; never prefix-match a longer ID or year.
function isoDay(raw: string, text: string, position: number) {
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2})?$/.test(raw)) return;
  // Allow a sentence period only at a boundary, not in an ID like ...Z.extra.
  // Look past the longest timestamp (35 characters) and a possible final period.
  const value = raw.length === 10 ? raw : /^[\dT:+.Z-]+(?=$|[\s'"`,;)\]!?|])/
    .exec(text.slice(position, position + 37))?.[0].replace(/\.$/, '');
  if (value && isIsoPageDate(value)) return raw.slice(0, 10);
}

// Generate only in the marked direction, on both query and page. Never chain guesses or
// match one guess to another (e.g. о and е are not interchangeable just because both can give і).
function alternates(word: string, base: string): string[] {
  if (base.length < 3 || !UKRAINIAN.test(base)) return [];
  const variants: string[] = [];
  const vowel = /і(?:ст|[бвгґджзклмнпрстфхцчшщ])$/.exec(base);
  if (vowel) {
    const start = base.slice(0, vowel.index);
    const last = base.slice(vowel.index + 1);
    variants.push(start + 'о' + last, start + 'е' + last); // стіл / столу, піч / печі, міст / мосту
  }
  if (base.length > 3 && base.endsWith('ок')) variants.push(base.slice(0, -2) + 'к'); // зв'язок / зв'язку
  if (word.endsWith('зі')) variants.push(base.slice(0, -1) + 'г'); // книга / книзі
  if (word.endsWith('ці')) variants.push(base.slice(0, -1) + 'к');
  if (word.endsWith('сі')) variants.push(base.slice(0, -1) + 'х');
  return variants;
}

/** Source ranges of top-level title/description values in a closed frontmatter block. */
function boostedRanges(text: string) {
  if (!/^---\r?\n/.test(text)) return [];
  const end = text.indexOf('\n---', 3);
  if (end < 0 || !/^---\r?(?:\n|$)/.test(text.slice(end + 1))) return [];
  const ranges = [];
  for (const match of text.slice(0, end).matchAll(/^(title|description):[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*/gm)) {
    ranges.push({ from: match.index + match[1]!.length + 1, to: match.index + match[0].length });
  }
  return ranges;
}

function snippet(text: string, start: number, length: number, chars: number) {
  if (text.length <= chars) return text;
  const left = Math.max(0, Math.floor((chars - length) / 2));
  let from = Math.max(0, Math.min(start - left, text.length - chars));
  let to = from + chars;
  // Don't return half a surrogate pair at a budget boundary.
  if (/[\uDC00-\uDFFF]/.test(text.charAt(from))) from++;
  if (/[\uD800-\uDBFF]/.test(text.charAt(to - 1))) to--;
  return text.slice(from, to);
}

type Page = {
  id: string;
  description: string;
  length: number;
  exact: Uint32Array;
  alternate: Uint32Array;
};

export function noteSearch(terms: string[], chars: number) {
  const strong = new Map<string, number>();
  const weak = new Map<string, number>();
  const compoundIndices = new Set<number>();
  const parentsByPart = new Map<string, Set<number>>();
  for (const term of terms) {
    const base = stem(term);
    if (!strong.has(base)) strong.set(base, strong.size);
    const index = strong.get(base)!;
    for (const other of alternates(term, base)) weak.set(other, index);
    // Parts are a fallback for one query slot, not additional terms.
    // A part can belong to several compounds but never generates further guesses.
    if (proseCompound(term)) {
      compoundIndices.add(index);
      for (const part of term.split(/[-/]/)) {
        const key = stem(part);
        if (!parentsByPart.has(key)) parentsByPart.set(key, new Set());
        parentsByPart.get(key)!.add(index);
      }
    }
  }
  const dates = terms.some(term => /^\d{4}-\d{2}(?:-\d{2})?$/.test(term));

  function alternateIndex(word: string, base: string) {
    const queryGuess = weak.get(base);
    if (queryGuess !== undefined) return queryGuess;
    for (const other of alternates(word, base)) {
      const index = strong.get(other);
      if (index !== undefined) return index;
    }
    return undefined;
  }

  const df = new Uint32Array(strong.size);
  const partDf = new Uint32Array(strong.size);
  const hits: Page[] = [];
  let pages = 0;
  let totalLength = 0;

  // Collect just the query frequencies and one bounded snippet per hit. Non-hits also
  // contribute to the slice's document count and mean length. No second read for scoring.
  function add(id: string, text: string) {
    const exact = new Uint32Array(strong.size);
    const alternate = new Uint32Array(strong.size);
    const ranges = boostedRanges(text);
    let range = 0;
    let length = 0;
    let best = 0;
    let start = 0;
    let width = 0;
    function hit(index: number, direct: boolean, position: number, size: number) {
      while (range < ranges.length && position >= ranges[range]!.to) range++;
      const weight = range < ranges.length && position >= ranges[range]!.from ? 3 : 1;
      const counts = direct ? exact : alternate;
      counts[index] += weight;
      // Center on a direct hit before a guess; within each group prefer a boosted field.
      const priority = (direct ? 3 : 0) + weight;
      if (priority > best) {
        best = priority;
        start = position;
        width = size;
      }
    }
    function count(raw: string, position: number, prose = true, whole?: number) {
      const word = normalized(raw);
      const base = stem(word);
      const direct = strong.get(base);
      const index = direct ?? alternateIndex(word, base);
      if (index !== undefined) hit(index, direct !== undefined, position, raw.length);
      const parts = prose && parentsByPart.get(base);
      if (parts) {
        for (const parent of parts) {
          // Don't credit a whole match again via its parts.
          if (parent !== whole) hit(parent, false, position, raw.length);
        }
      }
      return direct;
    }
    for (const token of words(text)) {
      length++;
      const raw = token[0];
      const whole = count(raw, token.index);
      // Also allow a plain keyword in a compound (e.g. "call" in "on-call"), but
      // never split a query ID into OR terms. A release tag can follow a semver.
      if (/[._/-]/.test(raw)) {
        const prose = parentsByPart.size > 0 && proseCompound(raw);
        for (const part of raw.matchAll(/[\p{L}\p{N}]+/gu)) count(part[0], token.index + part.index, prose, whole);
        // A path component or Markdown basename can itself be a whole term.
        // Plain words were counted above; don't split dotted IDs at arbitrary dots.
        for (const component of raw.matchAll(/[^/]+/g)) {
          const name = component[0].replace(/\.md$/i, '');
          const position = token.index + component.index;
          if (name !== raw && /[._-]/.test(name)) count(name, position, false);
          const tag = /-rc\.\d+$/i.exec(name);
          if (tag) count(tag[0].slice(1), position + tag.index + 1);
        }
        if (dates) {
          const day = isoDay(raw, text, token.index);
          if (day) {
            if (raw !== day) count(day, token.index);
            count(day.slice(0, 7), token.index);
          }
        }
      }
    }
    pages++;
    totalLength += length;
    if (best) {
      // Only after the whole page do we know whether a part was the only hit.
      // Spelling alternations still share their exact stem's document frequency.
      for (let i = 0; i < df.length; i++) {
        if (!exact[i] && !alternate[i]) continue;
        if (!exact[i] && compoundIndices.has(i)) partDf[i]++;
        else df[i]++;
      }
      hits.push({ id, description: snippet(text, start, width, chars), length, exact, alternate });
    }
  }

  function results(limit: number) {
    if (!hits.length) return [];
    const rarity = (count: number) => Math.log(1 + (pages - count + 0.5) / (count + 0.5));
    const idf = Array.from(df, rarity);
    // Discount common parts independently, but never give rare parts a higher IDF than the whole.
    const partIdf = Array.from(partDf, (count, i) => rarity(Math.max(count, df[i])));
    const average = totalLength / pages;
    const k1 = 1.2;
    const b = 0.75;
    return hits.map(({ id, description, length, exact, alternate }) => {
      const norm = k1 * (1 - b + b * length / average);
      const tf = (count: number) => count * (k1 + 1) / (count + norm);
      let score = 0;
      for (let i = 0; i < idf.length; i++) {
        if (compoundIndices.has(i)) {
          score += exact[i] ? idf[i] * tf(exact[i]) : partIdf[i] * ALTERNATE_WEIGHT * tf(alternate[i]);
          continue;
        }
        // Discount the marginal contribution after saturation: repeating only an
        // alternation can't earn the full weight of repeated exact stems.
        const direct = tf(exact[i]);
        score += idf[i] * (direct + ALTERNATE_WEIGHT * (tf(exact[i] + alternate[i]) - direct));
      }
      return { id, score, description };
    }).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, limit);
  }

  return { add, results };
}
