ALTER TABLE "bots" ADD COLUMN "runtime_secret_id" uuid;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "runtime_secret_header" text;--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_runtime_secret_user_fk" FOREIGN KEY ("runtime_secret_id","user_id") REFERENCES "public"."secrets"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bots_runtime_secret_id_idx" ON "bots" USING btree ("runtime_secret_id");--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_runtime_secret_pair_check" CHECK (("bots"."runtime_secret_id" is null) = ("bots"."runtime_secret_header" is null));--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_runtime_secret_remote_check" CHECK ("bots"."runtime_secret_id" is null or "bots"."runtime_kind" = 'agui_remote');