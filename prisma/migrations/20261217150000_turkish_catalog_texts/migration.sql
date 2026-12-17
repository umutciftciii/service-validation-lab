-- U-05: the seven founding categories were seeded without Turkish letters.
--
-- Corrects their names, descriptions, question labels and option labels, and
-- only where the text is still exactly the seeded one: anything an operator
-- has reworded stays as it is. Slugs, question keys and option keys do not
-- change, so no address, stored answer or rule moves. Running it on a database
-- that never had these rows, or twice, changes nothing.

UPDATE "ServiceCategory" c
SET "name" = t.new_text, "updatedAt" = CURRENT_TIMESTAMP
FROM (VALUES
    ('klima-montaji', 'Klima Montaji', 'Klima Montajı'),
    ('elektrikci', 'Elektrikci', 'Elektrikçi'),
    ('su-tesisatcisi', 'Su Tesisatcisi', 'Su Tesisatçısı'),
    ('ev-temizligi', 'Ev Temizligi', 'Ev Temizliği')
) AS t(slug, old_text, new_text)
WHERE c."slug" = t.slug AND c."name" = t.old_text;

UPDATE "ServiceCategory" c
SET "description" = t.new_text, "updatedAt" = CURRENT_TIMESTAMP
FROM (VALUES
    ('klima-servisi', 'Klima bakim, ariza ve servis talepleri.', 'Klima bakım, arıza ve servis talepleri.'),
    ('klima-montaji', 'Yeni veya mevcut klima montaji talepleri.', 'Yeni veya mevcut klima montajı talepleri.'),
    ('kombi-servisi', 'Kombi bakim, ariza ve servis talepleri.', 'Kombi bakım, arıza ve servis talepleri.'),
    ('elektrikci', 'Elektrik ariza, montaj ve onarim talepleri.', 'Elektrik arıza, montaj ve onarım talepleri.'),
    ('su-tesisatcisi', 'Su tesisati ariza ve onarim talepleri.', 'Su tesisatı arıza ve onarım talepleri.'),
    ('boya-badana', 'Ic mekan boya ve badana talepleri.', 'İç mekân boya ve badana talepleri.'),
    ('ev-temizligi', 'Ev temizligi talepleri.', 'Ev temizliği talepleri.')
) AS t(slug, old_text, new_text)
WHERE c."slug" = t.slug AND c."description" = t.old_text;

UPDATE "ServiceRequestQuestion" q
SET "label" = t.new_text, "updatedAt" = CURRENT_TIMESTAMP
FROM (VALUES
    ('klima-montaji', 'montaj_yeri_hazir_mi', 'Montaj yeri hazir mi?', 'Montaj yeri hazır mı?'),
    ('klima-montaji', 'kat_bilgisi', 'Montaj yapilacak kat bilgisi', 'Montaj yapılacak kat bilgisi'),
    ('kombi-servisi', 'servis_turu', 'Hangi kombi hizmetine ihtiyaciniz var?', 'Hangi kombi hizmetine ihtiyacınız var?'),
    ('kombi-servisi', 'marka', 'Kombi markasi', 'Kombi markası'),
    ('elektrikci', 'is_turu', 'Hangi elektrikci hizmetine ihtiyaciniz var?', 'Hangi elektrikçi hizmetine ihtiyacınız var?'),
    ('elektrikci', 'detay', 'Isin detaylarini kisaca anlatin', 'İşin detaylarını kısaca anlatın'),
    ('elektrikci', 'gorsel_var_mi', 'Gorsel eklemek ister misiniz?', 'Görsel eklemek ister misiniz?')
) AS t(slug, question_key, old_text, new_text), "ServiceCategory" c
WHERE q."categoryId" = c."id" AND c."slug" = t.slug AND q."key" = t.question_key AND q."label" = t.old_text;

-- Option labels live in a JSON array; each element is corrected on its own and
-- the array keeps its order and every other field.
WITH corrections(slug, question_key, option_key, old_text, new_text) AS (
  VALUES
    ('kombi-servisi', 'servis_turu', 'bakim', 'Bakim', 'Bakım'),
    ('kombi-servisi', 'servis_turu', 'ariza', 'Ariza', 'Arıza'),
    ('kombi-servisi', 'servis_turu', 'petek_temizligi', 'Petek temizligi', 'Petek temizliği'),
    ('kombi-servisi', 'aciliyet', 'bugun', 'Bugun', 'Bugün'),
    ('elektrikci', 'is_turu', 'ariza', 'Ariza', 'Arıza'),
    ('elektrikci', 'is_turu', 'avize_montaji', 'Avize montaji', 'Avize montajı')
), corrected AS (
  SELECT q."id", jsonb_agg(
    CASE WHEN t.new_text IS NULL THEN e.option ELSE jsonb_set(e.option, '{label}', to_jsonb(t.new_text)) END
    ORDER BY e.position
  ) AS options
  FROM "ServiceRequestQuestion" q
  JOIN "ServiceCategory" c ON c."id" = q."categoryId"
  CROSS JOIN LATERAL jsonb_array_elements(q."options") WITH ORDINALITY AS e(option, position)
  LEFT JOIN corrections t
    ON t.slug = c."slug" AND t.question_key = q."key"
   AND t.option_key = e.option->>'key' AND t.old_text = e.option->>'label'
  WHERE jsonb_typeof(q."options") = 'array'
    AND (c."slug", q."key") IN (SELECT slug, question_key FROM corrections)
  GROUP BY q."id"
  HAVING bool_or(t.new_text IS NOT NULL)
)
UPDATE "ServiceRequestQuestion" q
SET "options" = corrected.options, "updatedAt" = CURRENT_TIMESTAMP
FROM corrected
WHERE q."id" = corrected."id";
