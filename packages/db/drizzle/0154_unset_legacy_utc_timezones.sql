-- The old default and an explicit UTC choice were stored identically.
UPDATE "users" SET "timezone" = NULL WHERE "timezone" = 'UTC';
