/**
 * The panels' own search (U-11): the signed-in person's requests, offers and
 * references, matched in this application over lists the API already serves.
 * Nothing is searched that the person could not open from the sidebar.
 */

const FOLDED: Record<string, string> = { ı: 'i', ş: 's', ğ: 'g', ü: 'u', ö: 'o', ç: 'c', â: 'a', î: 'i', û: 'u' };

/** "Boya BADANA", "boya badana" and "Çekmeköy"/"cekmekoy" are one spelling. */
export function foldForSearch(value: string): string {
  return value
    .toLocaleLowerCase('tr-TR')
    .normalize('NFC')
    .replace(/[ışğüöçâîû]/g, (letter) => FOLDED[letter] ?? letter)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Every word typed must appear somewhere in the row; their order does not matter. */
export function matchesSearch(term: string, fields: ReadonlyArray<string | null | undefined>): boolean {
  const words = foldForSearch(term).split(' ').filter(Boolean);
  if (words.length === 0) return false;
  const haystack = foldForSearch(fields.filter(Boolean).join(' '));
  return words.every((word) => haystack.includes(word));
}

/** What is asked is what is shown back, bounded: a pasted page is not a search. */
export const PANEL_SEARCH_MAX = 80;

export function readSearchTerm(value: string | string[] | undefined): string {
  const first = Array.isArray(value) ? value[0] : value;
  return (first ?? '').replace(/\s+/g, ' ').trim().slice(0, PANEL_SEARCH_MAX);
}
