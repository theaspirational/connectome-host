/**
 * Which words of a search name a fact (facts-read.ts): two forms of one word are the same word. OKFy finds pages by the same
 * rules for Ukrainian (okfy words.py: one ending off, the vowel of a closed syllable, the consonant of a dative), and the same
 * words should find a page and a fact; these are its rules once more, since OKFy offers no call that gives a word's forms. For
 * other languages only the English plural and possessive are known here.
 */
const APOSTROPHE = /(?<=[а-щьюяіїєґ])['’‘ʼʻ`´](?=[а-щьюяіїєґ])/giu;
const UKRAINIAN = /^[а-щьюяіїєґ]+$/u;
const ENDING = /(?:і?ями|ами|ими|іми|ь?ого|ь?ому|ь?ої|ою|ею|і?єю|ом|ем|єм|ів|їв|ей|ах|і?ях|ам|і?ям|ий|ій|их|іх|им|ім|ія|ію|ії|[аиіїуоеєюяь])$/u;
const DOUBLED = /([дтзсцлнжчш])\1$/u;
const CLOSED_I = /і(?=(?:ст|[бвгґджзклмнпрстфхцчшщ])$)/u;

/** Words that say nothing of what is asked for. */
const COMMON = new Set(('a an and are as at be been by did do does for from had has have how i in is it its me my now of on or our so that the ' +
  'their them then there these they this to us was we were what when where which who whom whose why will with you your current currently today ' +
  'а але без був була були було в вже від він вона вони воно де для до є же за з зараз зі і із й його її їх має ми на наш не ні нині о по при про ' +
  'саме свій та так там те ти то того той у усе хто це цей ця час чи чий чия чому що щоб як яка яке який які якого якої якому якій').split(' '));

function stem(word: string): string {
  if (!UKRAINIAN.test(word)) {
    return /^[a-z]{4,}$/.test(word) ? word.replace(/ies$/, 'y').replace(/(?<=(?:s|x|z|ch|sh))es$/, '').replace(/(?<=[^s])s$/, '') : word;
  }
  if (word.length < 4) return word;
  const base = word.replace(ENDING, '');
  return base.length < 3 || base === word ? word : base.replace(DOUBLED, '$1');
}

function alternates(word: string): string[] {
  const base = stem(word);
  if (base.length < 3 || !UKRAINIAN.test(base)) return [];
  const out = CLOSED_I.test(base) ? [base.replace(CLOSED_I, 'о'), base.replace(CLOSED_I, 'е')] : [];
  if (base.length > 3 && base.endsWith('ок')) out.push(`${base.slice(0, -2)}к`);
  for (const [ending, consonant] of [['зі', 'г'], ['ці', 'к'], ['сі', 'х']] as const) {
    if (word.endsWith(ending)) out.push(base.slice(0, -1) + consonant);
  }
  return out;
}

/** The words of a text, each as the stems it may have. */
export function wordForms(text: string): string[][] {
  const plain = text.normalize('NFC').toLowerCase().replace(APOSTROPHE, '').replace(/['’]s(?![\p{L}\p{N}])/gu, '');
  return (plain.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).map(word => [stem(word), ...alternates(word)]);
}

/** The words of a search that say what is asked for; all of them where there are no others. */
export function askedForms(text: string): string[][] {
  const plain = text.normalize('NFC').toLowerCase().replace(APOSTROPHE, '').replace(/['’]s(?![\p{L}\p{N}])/gu, '');
  const said = (plain.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).filter(word => !COMMON.has(word));
  return said.length ? wordForms(said.join(' ')) : wordForms(text);
}

export const sameWord = (a: readonly string[], b: readonly string[]): boolean => a.some(form => b.includes(form));
