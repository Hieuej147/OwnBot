UPDATE "threads"
SET "read_seq" = COALESCE((
  SELECT max("events"."seq") FROM "events" WHERE "events"."thread_id" = "threads"."id"
), 0);
