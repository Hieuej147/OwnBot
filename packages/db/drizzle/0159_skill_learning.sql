CREATE TABLE "skill_learning_settings" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"mode" text DEFAULT 'automatic' NOT NULL,
	CONSTRAINT "skill_learning_singleton" CHECK ("skill_learning_settings"."singleton"),
	CONSTRAINT "skill_learning_mode" CHECK ("skill_learning_settings"."mode" in ('automatic', 'ask', 'off'))
);
--> statement-breakpoint
CREATE TABLE "skill_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"dedupe_key" text NOT NULL,
	"kind" text NOT NULL,
	"draft" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"target_skill_id" uuid,
	"target_revision_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_question_dedupe" UNIQUE("user_id","bot_id","dedupe_key"),
	CONSTRAINT "skill_question_status" CHECK ("skill_questions"."status" in ('pending', 'saved', 'dismissed')),
	CONSTRAINT "skill_question_target" CHECK (("skill_questions"."kind" = 'create' and "skill_questions"."target_skill_id" is null and "skill_questions"."target_revision_id" is null)
    or ("skill_questions"."kind" = 'update' and "skill_questions"."target_skill_id" is not null and "skill_questions"."target_revision_id" is not null)),
	CONSTRAINT "skill_question_draft_size" CHECK (octet_length("skill_questions"."draft"::text) <= 16384)
);
--> statement-breakpoint
ALTER TABLE "skill_questions" ADD CONSTRAINT "skill_question_thread_scope_fk" FOREIGN KEY ("thread_id","user_id","bot_id") REFERENCES "public"."threads"("id","user_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "skill_question_thread_idx" ON "skill_questions" USING btree ("user_id","thread_id","created_at" DESC NULLS LAST);