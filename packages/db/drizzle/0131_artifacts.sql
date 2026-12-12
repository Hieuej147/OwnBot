CREATE TABLE "artifacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"family_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"bot_id" uuid,
	"channel_id" uuid,
	"name" text NOT NULL,
	"media_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"storage_key" text NOT NULL,
	"source_thread_id" uuid,
	"source_run_id" uuid,
	"source_tool_call_id" text,
	"operation_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifacts_user_id_id_unique" UNIQUE("user_id","id"),
	CONSTRAINT "artifacts_family_version_unique" UNIQUE("family_id","version"),
	CONSTRAINT "artifacts_user_operation_unique" UNIQUE("user_id","operation_key"),
	CONSTRAINT "artifacts_version_check" CHECK ("artifacts"."version" >= 1),
	CONSTRAINT "artifacts_root_check" CHECK (("artifacts"."version" = 1) = ("artifacts"."family_id" = "artifacts"."id")),
	CONSTRAINT "artifacts_size_check" CHECK ("artifacts"."size_bytes" between 0 and 26214400),
	CONSTRAINT "artifacts_sha256_check" CHECK ("artifacts"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "artifacts_name_check" CHECK (char_length("artifacts"."name") between 1 and 255),
	CONSTRAINT "artifacts_media_type_check" CHECK ("artifacts"."media_type" in ('image/png', 'image/jpeg', 'image/webp', 'image/gif', 'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/mp4', 'video/mp4', 'application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'text/html', 'application/json', 'application/zip', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.presentationml.presentation')),
	CONSTRAINT "artifacts_source_check" CHECK (("artifacts"."source_run_id" is null) = ("artifacts"."source_thread_id" is null))
);
--> statement-breakpoint
ALTER TABLE "bot_deliveries" ADD COLUMN "attachments" jsonb;--> statement-breakpoint
ALTER TABLE "channel_messages" ADD COLUMN "attachments" jsonb;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_family_fk" FOREIGN KEY ("user_id","family_id") REFERENCES "public"."artifacts"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_channel_fk" FOREIGN KEY ("channel_id","user_id") REFERENCES "public"."channels"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_source_run_fk" FOREIGN KEY ("source_thread_id","source_run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_family_name_unique" ON "artifacts" USING btree ("user_id",coalesce("bot_id", '00000000-0000-0000-0000-000000000000'::uuid),coalesce("channel_id", '00000000-0000-0000-0000-000000000000'::uuid),lower("name")) WHERE "artifacts"."version" = 1;--> statement-breakpoint
CREATE INDEX "artifacts_list_idx" ON "artifacts" USING btree ("user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "artifacts_bot_list_idx" ON "artifacts" USING btree ("user_id","bot_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "artifacts_family_idx" ON "artifacts" USING btree ("family_id","version" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "artifacts_channel_idx" ON "artifacts" USING btree ("user_id","channel_id");