/**
 * Rows as a CSV file a Turkish spreadsheet opens correctly: semicolons between
 * cells (the comma is the decimal separator there), a byte-order mark so the
 * letters survive, and every cell quoted.
 *
 * A cell that starts with a formula character is prefixed with an apostrophe:
 * the text came from a database, and a spreadsheet must show it, not run it.
 */
export function toCsv(rows: ReadonlyArray<ReadonlyArray<string | number>>): string {
  const cell = (value: string | number) => {
    const text = String(value);
    const safe = typeof value === 'string' && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  return `﻿${rows.map((row) => row.map(cell).join(';')).join('\r\n')}\r\n`;
}
