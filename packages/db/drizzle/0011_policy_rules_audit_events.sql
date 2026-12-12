CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"thread_id" uuid,
	"run_id" uuid,
	"initiator_kind" text NOT NULL,
	"event_type" text NOT NULL,
	"action" text NOT NULL,
	"intent" text NOT NULL,
	"decision" text NOT NULL,
	"decision_source" text NOT NULL,
	"rule_id" uuid,
	"rule_label" text,
	"carried_out" boolean NOT NULL,
	"decided_event_id" uuid,
	"error_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_events_initiator_kind_check" CHECK ("audit_events"."initiator_kind" in ('person', 'routine', 'bot')),
	CONSTRAINT "audit_events_event_type_check" CHECK ("audit_events"."event_type" in ('action.decided', 'action.failed')),
	CONSTRAINT "audit_events_decision_check" CHECK ("audit_events"."decision" in ('allow', 'deny', 'ask')),
	CONSTRAINT "audit_events_decision_source_check" CHECK ("audit_events"."decision_source" in ('deny', 'ask', 'allow', 'default', 'no_policy')),
	CONSTRAINT "audit_events_carried_out_allowed_check" CHECK (not "audit_events"."carried_out" or "audit_events"."decision" = 'allow'),
	CONSTRAINT "audit_events_decided_event_check" CHECK (("audit_events"."event_type" = 'action.decided') = ("audit_events"."decided_event_id" is null)),
	CONSTRAINT "audit_events_run_has_thread_check" CHECK ("audit_events"."run_id" is null or "audit_events"."thread_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "policy_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid,
	"effect" text NOT NULL,
	"match" jsonb NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_rules_effect_check" CHECK ("policy_rules"."effect" in ('deny', 'ask', 'allow'))
);
--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decided_event_id_fk" FOREIGN KEY ("decided_event_id") REFERENCES "public"."audit_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_rules" ADD CONSTRAINT "policy_rules_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_rules" ADD CONSTRAINT "policy_rules_bot_id_user_id_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_user_id_created_at_idx" ON "audit_events" USING btree ("user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_events_thread_id_run_id_idx" ON "audit_events" USING btree ("thread_id","run_id") WHERE "audit_events"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "policy_rules_user_id_bot_id_idx" ON "policy_rules" USING btree ("user_id","bot_id");