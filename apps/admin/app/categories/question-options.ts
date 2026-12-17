import type { QuestionOption } from '../../lib/api';

/**
 * A question's options as an operator writes them (A-05): one per line, the
 * label the customer reads, and after a `|` the key the answers are stored
 * under. The key is optional on a new option — it is made from the label —
 * and is written out for a stored one, because changing it would orphan the
 * answers and rules that name it.
 */

const KEY_PATTERN = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;

const FOLD: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' };

export function optionKeyFromLabel(label: string): string {
  return label
    .toLocaleLowerCase('tr-TR')
    .replace(/[çğıöşüâîû]/g, (letter) => FOLD[letter]!)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function formatOptionLines(options: QuestionOption[] | null | undefined): string {
  return (options ?? []).map((option) => `${option.label} | ${option.key}`).join('\n');
}

export type ParsedOptions = { ok: true; options: QuestionOption[] } | { ok: false; message: string };

export function parseOptionLines(text: string): ParsedOptions {
  const options: QuestionOption[] = [];
  const lineOfKey = new Map<string, number>();

  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === '') continue;
    const number = index + 1;

    // The last bar, so a label may contain one.
    const bar = line.lastIndexOf('|');
    const label = (bar < 0 ? line : line.slice(0, bar)).trim();
    const typedKey = bar < 0 ? '' : line.slice(bar + 1).trim();
    if (label === '') {
      return { ok: false, message: `${number}. satırda seçeneğin adı yok. Önce müşterinin göreceği metni yazın.` };
    }

    const key = typedKey || optionKeyFromLabel(label);
    if (!KEY_PATTERN.test(key)) {
      return {
        ok: false,
        message: typedKey
          ? `${number}. satırdaki anahtar geçersiz: “${typedKey}”. Yalnız küçük harf, rakam, tire ve alt çizgi kullanın; Türkçe harf ve boşluk olmaz.`
          : `${number}. satırdaki seçenekten anahtar üretilemedi. Sonuna “| anahtar” ekleyin.`,
      };
    }
    const earlier = lineOfKey.get(key);
    if (earlier !== undefined) {
      return {
        ok: false,
        message: `${earlier}. ve ${number}. satırlar aynı seçenek (“${key}”). Birini silin ya da birine farklı bir anahtar verin.`,
      };
    }

    lineOfKey.set(key, number);
    options.push({ key, label });
  }

  return options.length > 0
    ? { ok: true, options }
    : { ok: false, message: 'Seçimli bir soru en az bir seçenek ister. Her satıra bir seçenek yazın.' };
}
