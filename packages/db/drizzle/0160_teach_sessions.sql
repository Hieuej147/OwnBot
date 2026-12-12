CREATE TABLE "teach_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"goal" text NOT NULL,
	"status" text DEFAULT 'recording' NOT NULL,
	"recording" jsonb,
	"draft" jsonb,
	"truncated" boolean DEFAULT false NOT NULL,
	"lease_id" uuid,
	"generation" integer,
	"instance" text,
	"skill_id" uuid,
	"skill_name" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "teach_session_status_check" CHECK ("teach_sessions"."status" in ('recording', 'drafting', 'draft', 'saved', 'discarded', 'expired')),
	CONSTRAINT "teach_session_recording_check" CHECK ("teach_sessions"."recording" is null or (
    "teach_sessions"."status" in ('recording', 'drafting') and jsonb_typeof("teach_sessions"."recording") = 'object' and
    octet_length("teach_sessions"."recording"::text) <= 8192
  )),
	CONSTRAINT "teach_session_draft_check" CHECK (("teach_sessions"."status" = 'draft') = ("teach_sessions"."draft" is not null)),
	CONSTRAINT "teach_session_lease_check" CHECK (("teach_sessions"."lease_id" is null) = ("teach_sessions"."generation" is null) and
    ("teach_sessions"."lease_id" is null) = ("teach_sessions"."instance" is null) and
    ("teach_sessions"."lease_id" is null or "teach_sessions"."status" in ('recording', 'drafting'))),
	CONSTRAINT "teach_session_saved_check" CHECK (("teach_sessions"."status" = 'saved') = ("teach_sessions"."skill_id" is not null)
    and ("teach_sessions"."skill_id" is null) = ("teach_sessions"."skill_name" is null))
);
--> statement-breakpoint
ALTER TABLE "teach_sessions" ADD CONSTRAINT "teach_session_bot_scope_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "teach_sessions_user_bot_idx" ON "teach_sessions" USING btree ("user_id","bot_id");--> statement-breakpoint
CREATE INDEX "teach_sessions_expiry_idx" ON "teach_sessions" USING btree ("expires_at");