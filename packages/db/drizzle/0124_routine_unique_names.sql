-- Routine names become unique per bot (case and surrounding spaces ignored). Older duplicates keep
-- the oldest routine's name; each later one gets its id prefix appended so the unique index applies.
UPDATE "schedules" AS s
SET "name" = btrim(s."name") || ' (' || left(s."id"::text, 8) || ')'
FROM (
  SELECT "id", row_number() OVER (PARTITION BY "bot_id", lower(btrim("name")) ORDER BY "created_at", "id") AS position
  FROM "schedules"
) AS ranked
WHERE ranked."id" = s."id" AND ranked.position > 1;
