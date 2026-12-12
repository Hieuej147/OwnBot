CREATE TABLE "external_effects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"tool_call_id" text NOT NULL,
	"tool" text NOT NULL,
	"intent" text NOT NULL,
	"args_fingerprint" text NOT NULL,
	"status" text NOT NULL,
	"decided_audit_id" uuid NOT NULL,
	"executed_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_effects_tool_call_unique" UNIQUE("thread_id","run_id","tool_call_id"),
	CONSTRAINT "external_effects_status_check" CHECK ("external_effects"."status" in ('intended', 'approved', 'denied', 'expired', 'executing', 'completed', 'failed', 'uncertain')),
	CONSTRAINT "external_effects_args_fingerprint_check" CHECK ("external_effects"."args_fingerprint" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "run_interrupts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"tool_call_id" text,
	"anchor_message_id" text NOT NULL,
	"effect_id" uuid,
	"status" text NOT NULL,
	"decision" text,
	"resolved_by_run_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "run_interrupts_kind_check" CHECK ("run_interrupts"."kind" in ('approval_required', 'question')),
	CONSTRAINT "run_interrupts_status_check" CHECK ("run_interrupts"."status" in ('pending', 'resolved', 'cancelled', 'expired')),
	CONSTRAINT "run_interrupts_decision_check" CHECK ("run_interrupts"."decision" in ('approved', 'rejected')),
	CONSTRAINT "run_interrupts_resolved_decision_check" CHECK (("run_interrupts"."status" = 'resolved') = ("run_interrupts"."decision" is not null)),
	CONSTRAINT "run_interrupts_resolved_at_check" CHECK (("run_interrupts"."status" = 'pending') = ("run_interrupts"."resolved_at" is null)),
	CONSTRAINT "run_interrupts_pending_unanswered_check" CHECK ("run_interrupts"."status" <> 'pending' or "run_interrupts"."resolved_by_run_id" is null),
	CONSTRAINT "run_interrupts_approval_tool_call_check" CHECK ("run_interrupts"."kind" <> 'approval_required' or "run_interrupts"."tool_call_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "external_effects" ADD CONSTRAINT "external_effects_run_fk" FOREIGN KEY ("thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_effects" ADD CONSTRAINT "external_effects_executed_run_fk" FOREIGN KEY ("thread_id","executed_run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_run_fk" FOREIGN KEY ("thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_resolved_by_run_fk" FOREIGN KEY ("thread_id","resolved_by_run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_anchor_message_fk" FOREIGN KEY ("anchor_message_id","thread_id") REFERENCES "public"."messages"("id","thread_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_effect_id_fk" FOREIGN KEY ("effect_id") REFERENCES "public"."external_effects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "run_interrupts_user_id_status_created_at_idx" ON "run_interrupts" USING btree ("user_id","status","created_at");--> statement-breakpoint
CREATE INDEX "run_interrupts_thread_id_status_idx" ON "run_interrupts" USING btree ("thread_id","status");