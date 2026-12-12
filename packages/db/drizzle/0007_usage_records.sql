CREATE TABLE "usage_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"source" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"cost_usd" numeric,
	"usage_missing" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_records_source_check" CHECK ("usage_records"."source" in ('llm_call', 'run')),
	CONSTRAINT "usage_records_non_negative_check" CHECK ("usage_records"."input_tokens" >= 0 and "usage_records"."output_tokens" >= 0 and "usage_records"."cost_usd" >= 0),
	CONSTRAINT "usage_records_missing_has_no_tokens_check" CHECK (not "usage_records"."usage_missing" or ("usage_records"."input_tokens" is null and "usage_records"."output_tokens" is null))
);
--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "usage_records_user_id_created_at_idx" ON "usage_records" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "usage_records_user_id_bot_id_created_at_idx" ON "usage_records" USING btree ("user_id","bot_id","created_at");