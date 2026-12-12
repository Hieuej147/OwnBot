DROP INDEX "messages_search_idx";--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "rich_ui" text DEFAULT 'auto' NOT NULL;--> statement-breakpoint
CREATE INDEX "messages_search_idx" ON "messages" USING gin (to_tsvector('simple'::regconfig, normalize(coalesce(case jsonb_typeof("content") when 'string' then "content" #>> '{}'
    else coalesce(nullif("content" ->> 'text', ''), "content" #>> '{surfaces,0,summary}') end, ''), NFC)));--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_rich_ui_check" CHECK ("bots"."rich_ui" in ('auto', 'off'));