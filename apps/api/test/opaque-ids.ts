/**
 * A record id (`cuid()`): a "c" and 24 lower-case letters or digits, standing
 * alone — in quotes, or as one segment of a URL.
 */
const CUID = /(?<![A-Za-z0-9])c[a-z0-9]{24}(?![A-Za-z0-9])/g;

/**
 * `value` as JSON text with every record id taken out, for a scan that looks
 * for personal data.
 *
 * An id is drawn from letters and digits, its counter block included, so it
 * spells "0555" or "1500" sooner or later, and a leak scan over the raw body
 * then fails on a body that leaks nothing (#185). Only the id itself goes: a
 * phone number stored in an `id` field, or carried in a link next to one, is
 * still there for the scan to find.
 */
export function withoutRecordIds(value: unknown): string {
  return (typeof value === 'string' ? value : (JSON.stringify(value) ?? '')).replace(CUID, '');
}
