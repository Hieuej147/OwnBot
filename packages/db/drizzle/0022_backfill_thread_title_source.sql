-- Custom SQL migration file, put your code below! --
-- A title set before title_source existed may have been typed by the user: it is never replaced.
UPDATE "threads" SET "title_source" = 'user' WHERE "title" IS NOT NULL AND "title_source" IS NULL;
