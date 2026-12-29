/**
 * The file name of a subject's page of facts (facts-write.ts): its name in lower case Latin letters, digits and single hyphens, which is
 * what OKFy takes as an ID. Ukrainian goes by the official table (Cabinet of Ministers, 2010, no. 55). A file name only helps a person to
 * find the page; whose page it is, its title says, so two subjects of one file name are told apart (the second gets `-2`).
 */
import { createHash } from 'node:crypto';
import { nameKey } from './facts.js';

const LETTERS: Record<string, string> = Object.fromEntries(('а=a б=b в=v г=h ґ=g д=d е=e є=ie ж=zh з=z и=y і=i ї=i й=i к=k л=l м=m н=n о=o п=p р=r с=s т=t у=u ф=f х=kh ц=ts ч=ch ш=sh щ=shch ь= ю=iu я=ia ' +
  // Not in the table: Russian and Belarusian letters; Latin ones that are more than a letter with a mark.
  'ы=y э=e ё=io ъ= ў=u ß=ss ł=l ø=o đ=d ð=d æ=ae œ=oe þ=th ı=i').split(' ').map(pair => pair.split('=') as [string, string]));
const FIRST: Record<string, string> = { є: 'ye', ї: 'yi', й: 'y', ю: 'yu', я: 'ya' };
const MAX_LENGTH = 60;
/** Names that OKFy or the Host keeps for another page. */
const TAKEN = new Set(['index', 'log', 'names']);

export function factSlug(subject: string): string {
  const slug = nameKey(subject).replace(/ʼ/g, '').replace(/зг/g, 'zgh').replace(/(?<!\p{L})[єїйюя]/gu, letter => FIRST[letter]!)
    .replace(/[\u0400-\u04ffßłøđðæœþı]/g, letter => LETTERS[letter] ?? letter).normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, MAX_LENGTH).replace(/-+$/, '');
  // Nothing of the name can be written so: a short sign of it, the same each time.
  const lost = slug === '' || (/\p{L}/u.test(subject) && !/[a-z]/.test(slug));
  return lost || TAKEN.has(slug) ? `${slug || 'subject'}-${createHash('sha256').update(nameKey(subject)).digest('hex').slice(0, 6)}` : slug;
}
