DROP INDEX "schedules_bot_name_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "schedules_channel_name_unique" ON "schedules" USING btree ("channel_id",lower(btrim("name"))) WHERE "schedules"."channel_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "schedules_bot_name_unique" ON "schedules" USING btree ("bot_id",lower(btrim("name"))) WHERE "schedules"."channel_id" is null;