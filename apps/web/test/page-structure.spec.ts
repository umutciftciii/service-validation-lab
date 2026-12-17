import { readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONTENT_ID } from '../app/skip-link';

/**
 * U-12, over the source: a screen added later keeps the frame the existing ones
 * have. What a browser sees is e2e/tests/web-accessibility.spec.ts's job.
 */

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'app');

const files = readdirSync(appDir, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.tsx'))
  .map((file) => ({ file: relative(appDir, resolve(appDir, file)), source: readFileSync(resolve(appDir, file), 'utf8') }));

describe('page structure', () => {
  it('every page names itself', () => {
    const untitled = files
      .filter(({ file }) => file.endsWith('page.tsx'))
      .filter(({ source }) => !/export (const metadata|(async )?function generateMetadata)/.test(source))
      .map(({ file }) => file);
    expect(untitled).toEqual([]);
  });

  it('every <main> is the skip link’s target', () => {
    const mains = files.flatMap(({ file, source }) =>
      [...source.matchAll(/<main\b[^>]*>/g)].map((match) => ({ file, tag: match[0] })),
    );
    expect(mains.length).toBeGreaterThan(10);
    const missed = mains.filter(({ tag }) => !tag.includes(`id="${CONTENT_ID}"`) && !tag.includes('id={CONTENT_ID}'));
    expect(missed).toEqual([]);
  });

  it('nothing on screen is announced as coming soon instead of working (U-11)', () => {
    const placeholders = files
      .filter(({ source }) => /title="Yakında"|\(yakında\)|href="#"/.test(source))
      .map(({ file }) => file);
    expect(placeholders).toEqual([]);
  });
});
