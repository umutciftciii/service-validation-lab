import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ServiceCategoryKind, ServiceCategoryStatus, ServiceRequestQuestionType } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { foldCategoryText, isSameWord, searchCategories } from '../src/modules/categories/category-search';
import { createCategory, createTestApp, resetDatabase, type TestContext } from './harness';

/**
 * U-05 and U-06: the catalogue reads as Turkish, and is found by what people
 * type — with or without Turkish letters, half a word, or another word for it.
 */

const catalogue = [
  { slug: 'klima-servisi', name: 'Klima Servisi', description: 'Klima bakım, arıza ve servis talepleri.', parent: null },
  { slug: 'klima-montaji', name: 'Klima Montajı', description: 'Yeni veya mevcut klima montajı talepleri.', parent: null },
  { slug: 'kombi-servisi', name: 'Kombi Servisi', description: 'Kombi bakım, arıza ve servis talepleri.', parent: null },
  { slug: 'elektrikci', name: 'Elektrikçi', description: 'Elektrik arıza, montaj ve onarım talepleri.', parent: null },
  { slug: 'su-tesisatcisi', name: 'Su Tesisatçısı', description: 'Su tesisatı arıza ve onarım talepleri.', parent: null },
  { slug: 'boya-badana', name: 'Boya Badana', description: 'İç mekân boya ve badana talepleri.', parent: null },
  { slug: 'ev-temizligi', name: 'Ev Temizliği', description: 'Ev temizliği talepleri.', parent: null },
];

const found = (q: string) => searchCategories(catalogue, q).map((category) => category.slug);

describe('the search', () => {
  it.each([
    // The popular searches on the category page.
    ['Klima', ['klima-servisi', 'klima-montaji']],
    ['Kombi', ['kombi-servisi']],
    ['Elektrikçi', ['elektrikci']],
    ['Su tesisatı', ['su-tesisatcisi']],
    ['Boya badana', ['boya-badana']],
    ['Ev temizliği', ['ev-temizligi']],
    // Letters and case.
    ['ELEKTRİKÇİ', ['elektrikci']],
    ['ELEKTRIKCI', ['elektrikci']],
    ['elektrikci', ['elektrikci']],
    ['KLİMA', ['klima-servisi', 'klima-montaji']],
    ['ev temizligi', ['ev-temizligi']],
    // Endings, half words and extra spaces.
    ['elektrik', ['elektrikci']],
    ['temizlik', ['ev-temizligi']],
    ['temizlikçi', ['ev-temizligi']],
    ['tesisatçı', ['su-tesisatcisi']],
    ['tesisat', ['su-tesisatcisi']],
    ['  klimacı ', ['klima-servisi', 'klima-montaji']],
    ['kom', ['kombi-servisi']],
    ['klima servisi', ['klima-servisi']],
    ['klima montajı', ['klima-montaji']],
    // Other words for the same job.
    ['musluk', ['su-tesisatcisi']],
    ['musluk tamiri', ['su-tesisatcisi']],
    ['su kaçağı', ['su-tesisatcisi']],
    ['avize', ['elektrikci']],
    ['petek temizliği', ['kombi-servisi']],
    ['boyacı', ['boya-badana']],
    ['klima tamircisi', ['klima-servisi', 'klima-montaji']],
  ])('%s', (q, slugs) => {
    expect(found(q)).toEqual(slugs);
  });

  it.each(['danışmanlık', 'ders', 'fotoğraf', 'nakliye', 'elektronik', 'x', '%', '_', '???', 'tamirci'])(
    'finds nothing for %s',
    (q) => {
      expect(found(q)).toEqual([]);
    },
  );

  it('folds and compares words', () => {
    expect(foldCategoryText('IŞIK Işık ışık ÇĞÖŞÜ')).toBe('isik isik isik cgosu');
    expect(isSameWord('temizlik', 'temizligi')).toBe(true);
    expect(isSameWord('elektronik', 'elektrikci')).toBe(false);
    expect(isSameWord('su', 'supurme')).toBe(false);
  });
});

describe('over the API', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });
  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
  });

  const search = async (query: string) => {
    const response = await request(ctx.server).get(`/categories?${query}`).expect(200);
    return (response.body as { name: string }[]).map((category) => category.name.replace(/ \d+$/, ''));
  };

  it('answers the public search, keeps drafts out, and limits what it found', async () => {
    await createCategory(ctx.prisma, 'Boya Badana', { kind: ServiceCategoryKind.LEAF });
    await createCategory(ctx.prisma, 'Elektrikçi', { kind: ServiceCategoryKind.LEAF });
    await createCategory(ctx.prisma, 'Elektrik Panosu', { kind: ServiceCategoryKind.LEAF });
    const draft = await createCategory(ctx.prisma, 'Elektrik Taslağı', { kind: ServiceCategoryKind.LEAF });
    await ctx.prisma.serviceCategory.update({
      where: { id: draft.id },
      data: { status: ServiceCategoryStatus.DRAFT, isActive: false },
    });

    expect((await search('q=ELEKTRIKCI')).sort()).toEqual(['Elektrik Panosu', 'Elektrikçi']);
    // The limit counts matches, not the rows read before them.
    expect(await search('q=boyac%C4%B1&limit=1')).toEqual(['Boya Badana']);
    expect(await search('q=elektrik&limit=1')).toHaveLength(1);
    expect(await search('q=ta%C5%9Fla%C4%9F%C4%B1')).toEqual([]);
  });

  it('corrects the seeded texts only, and leaves slugs and keys alone', async () => {
    const sql = readFileSync(
      resolve(process.cwd(), '../../prisma/migrations/20261217150000_turkish_catalog_texts/migration.sql'),
      'utf8',
    );
    const run = async () => {
      for (const statement of sql.split(/;\s*\n/).filter((part) => part.replace(/--.*$/gm, '').trim())) {
        await ctx.prisma.$executeRawUnsafe(statement);
      }
    };

    const seeded = await ctx.prisma.serviceCategory.create({
      data: {
        slug: 'elektrikci',
        name: 'Elektrikci',
        description: 'Operatörün kendi metni.',
        questions: {
          create: {
            key: 'is_turu',
            label: 'Hangi elektrikci hizmetine ihtiyaciniz var?',
            type: ServiceRequestQuestionType.SELECT,
            options: [
              { key: 'ariza', label: 'Ariza' },
              { key: 'tesisat', label: 'Tesisat' },
              { key: 'avize_montaji', label: 'Avize ve lamba' },
            ],
          },
        },
      },
    });
    const other = await ctx.prisma.serviceCategory.create({ data: { slug: 'baska', name: 'Elektrikci' } });

    await run();
    const read = () =>
      ctx.prisma.serviceCategory.findUniqueOrThrow({ where: { id: seeded.id }, include: { questions: true } });
    const first = await read();
    expect(first).toMatchObject({ slug: 'elektrikci', name: 'Elektrikçi', description: 'Operatörün kendi metni.' });
    expect(first.questions[0]).toMatchObject({
      key: 'is_turu',
      label: 'Hangi elektrikçi hizmetine ihtiyacınız var?',
      options: [
        { key: 'ariza', label: 'Arıza' },
        { key: 'tesisat', label: 'Tesisat' },
        { key: 'avize_montaji', label: 'Avize ve lamba' },
      ],
    });
    expect((await ctx.prisma.serviceCategory.findUniqueOrThrow({ where: { id: other.id } })).name).toBe('Elektrikci');

    await run();
    expect(await read()).toEqual(first);
  });
});
