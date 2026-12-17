/**
 * The public category search (U-06).
 *
 * The catalogue is a few dozen rows, so the listing reads the public ones and
 * filters here, where "Elektrikçi", "ELEKTRİKÇİ" and "elektrikci" can be one
 * word. The database's `contains … insensitive` cannot do that: it compares
 * letters, and Turkish has six that people leave out when they type.
 */

/** What a category is searched by. Only text the public listing already shows. */
export type SearchableCategory = {
  name: string;
  slug: string;
  description: string | null;
  parent: { name: string } | null;
};

/** Case and Turkish letters set aside: "Işık", "IŞIK" and "isik" all read "isik". */
export function foldCategoryText(value: string): string {
  return value
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .normalize('NFD')
    .replace(/\p{M}/gu, '');
}

function words(value: string): string[] {
  return foldCategoryText(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Consonants that soften before an ending: "temizlik" and "temizliği", "dolap" and "dolabı". */
const SOFTENED: Readonly<Record<string, string>> = { g: 'k', b: 'p', d: 't' };

/** Longest ending a word may carry past the stem it shares with another. */
const MAX_ENDING = 4;
/** The shortest stem two words may share and be one word. */
const MIN_STEM = 5;
/** From this stem length both words may carry a short ending of their own. */
const LONG_STEM = 7;

/**
 * Whether a typed word and a catalogue word are the same word.
 *
 * - one is the start of the other — how a word looks half typed ("kli"), or
 *   with an ending ("klimacı"); one and two letter words must be exact, so
 *   "su" does not find "süpürme" and "ev" does not find "evden";
 * - or they share a stem and differ only in their endings: "temizlikçi" and
 *   "temizliği". The stem has to be most of the shorter word, so "elektronik"
 *   is not "elektrik".
 */
export function isSameWord(typed: string, known: string): boolean {
  if (typed === known) return true;
  if (typed.length < 3 || known.length < 3) return false;
  if (known.startsWith(typed)) return true;
  if (known.length >= 4 && typed.startsWith(known)) return true;

  const soft = (letter: string | undefined) => (letter === undefined ? undefined : (SOFTENED[letter] ?? letter));
  let shared = 0;
  while (shared < typed.length && shared < known.length && soft(typed[shared]) === soft(known[shared])) shared += 1;

  const [shorter, longer] = [typed.length - shared, known.length - shared].sort((a, b) => a - b) as [number, number];
  return shared >= MIN_STEM && longer <= MAX_ENDING && shorter <= (shared >= LONG_STEM ? 2 : 1);
}

/**
 * Words a customer types for a job, and the word the catalogue uses for it.
 *
 * Keyed by words, not by slugs or ids: a category may be renamed or re-slugged
 * by an operator, and a category released later is found by the same list.
 * Every entry is folded, lower-case and without Turkish letters.
 */
const SYNONYMS: ReadonlyArray<{ find: string; typed: readonly string[] }> = [
  {
    find: 'tesisatci',
    typed: ['musluk', 'batarya', 'sifon', 'lavabo', 'klozet', 'rezervuar', 'gider', 'tikaniklik', 'kacak', 'sihhi', 'boru'],
  },
  {
    find: 'elektrikci',
    typed: ['priz', 'avize', 'sigorta', 'salter', 'kablo', 'aydinlatma', 'lamba', 'anahtar', 'kacak'],
  },
  { find: 'klima', typed: ['sogutma', 'split'] },
  { find: 'kombi', typed: ['petek', 'kalorifer', 'radyator', 'isitma', 'dogalgaz'] },
  { find: 'boya', typed: ['boyaci', 'badanaci', 'alci'] },
  { find: 'temizlik', typed: ['temizlikci', 'gundelikci', 'hijyen'] },
  { find: 'tasima', typed: ['nakliye', 'nakliyat', 'nakliyeci', 'tasinma'] },
  { find: 'tadilat', typed: ['renovasyon', 'dekorasyon', 'yenileme'] },
  { find: 'fotograf', typed: ['fotografci'] },
];

/**
 * Words that describe any job at all. "Klima tamiri" means the klima
 * categories, so these are dropped — but only when the search as typed finds
 * nothing, so "klima servisi" still prefers the category called that.
 */
const GENERIC_WORDS = [
  'tamir', 'tamiri', 'tamirci', 'tamircisi', 'onarim', 'onarimi', 'bakim', 'bakimi', 'servis', 'servisi',
  'usta', 'ustasi', 'hizmet', 'hizmeti', 'fiyat', 'fiyati', 'fiyatlari', 'ucret', 'ucreti', 'isleri', 'degisimi',
  // "Petek temizliği" is a kombi job; "temizlik" on its own is still answered above.
  'temizlik', 'temizligi', 'temizleme',
];

const NAME_MATCH = 3;
const TEXT_MATCH = 2;
const SYNONYM_MATCH = 1;

type Indexed<T> = { category: T; name: string[]; text: string[] };

/** How well every typed word is answered; 0 when one of them is not. */
function score<T>(entry: Indexed<T>, typed: readonly string[]): number {
  let weakest = NAME_MATCH;
  for (const word of typed) {
    let best = 0;
    if (entry.name.some((known) => isSameWord(word, known))) {
      best = NAME_MATCH;
    } else if (entry.text.some((known) => isSameWord(word, known))) {
      best = TEXT_MATCH;
    } else if (
      SYNONYMS.some(
        (synonym) =>
          synonym.typed.some((alias) => isSameWord(word, alias)) &&
          entry.name.some((known) => isSameWord(synonym.find, known)),
      )
    ) {
      best = SYNONYM_MATCH;
    }
    if (best === 0) return 0;
    weakest = Math.min(weakest, best);
  }
  return weakest;
}

/**
 * The categories a search finds, the closest first; the incoming order decides
 * between equals. A search with no letters or digits in it finds nothing.
 */
export function searchCategories<T extends SearchableCategory>(categories: readonly T[], q: string): T[] {
  const typed = words(q);
  if (typed.length === 0) return [];

  const index: Indexed<T>[] = categories.map((category) => ({
    category,
    name: [...words(category.name), ...words(category.slug)],
    text: [...words(category.description ?? ''), ...words(category.parent?.name ?? '')],
  }));

  const find = (wanted: readonly string[]) =>
    index
      .map((entry) => ({ category: entry.category, score: score(entry, wanted) }))
      .filter((hit) => hit.score > 0)
      // Stable, so the catalogue's own order holds within one score.
      .sort((left, right) => right.score - left.score)
      .map((hit) => hit.category);

  const exact = find(typed);
  if (exact.length > 0) return exact;

  const specific = typed.filter((word) => !GENERIC_WORDS.includes(word));
  return specific.length > 0 && specific.length < typed.length ? find(specific) : [];
}
