CREATE TABLE "approval_preferences" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"ask_before_changes" boolean DEFAULT false NOT NULL,
	"auto_review" boolean DEFAULT false NOT NULL,
	"sandbox_commands" text DEFAULT 'ask' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_preferences_sandbox_commands_check" CHECK ("approval_preferences"."sandbox_commands" in ('allow', 'ask', 'never'))
);
--> statement-breakpoint
CREATE TABLE "policy_boundaries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"label" text NOT NULL,
	"expression" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_boundaries_label_check" CHECK (char_length("policy_boundaries"."label") between 1 and 200),
	CONSTRAINT "policy_boundaries_expression_check" CHECK (char_length("policy_boundaries"."expression") between 1 and 2000)
);
--> statement-breakpoint
CREATE TABLE "policy_settings" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"boundary_mode" text DEFAULT 'enforce' NOT NULL,
	"member_rules" boolean DEFAULT true NOT NULL,
	"require_auto_review" boolean DEFAULT false NOT NULL,
	"sandbox_commands_cap" text DEFAULT 'allow' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_settings_singleton_check" CHECK ("policy_settings"."id"),
	CONSTRAINT "policy_settings_boundary_mode_check" CHECK ("policy_settings"."boundary_mode" in ('enforce', 'trial')),
	CONSTRAINT "policy_settings_sandbox_commands_cap_check" CHECK ("policy_settings"."sandbox_commands_cap" in ('allow', 'ask', 'never'))
);
--> statement-breakpoint
CREATE TABLE "team_policy_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid,
	"effect" text NOT NULL,
	"match" jsonb NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_policy_rules_effect_check" CHECK ("team_policy_rules"."effect" in ('allow', 'pre_approved', 'ask', 'hand_off', 'deny'))
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_event_type_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decision_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decision_source_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decided_event_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_bot_check";--> statement-breakpoint
ALTER TABLE "policy_rules" DROP CONSTRAINT "policy_rules_effect_check";--> statement-breakpoint
ALTER TABLE "run_interrupts" DROP CONSTRAINT "run_interrupts_kind_check";--> statement-breakpoint
ALTER TABLE "run_interrupts" DROP CONSTRAINT "run_interrupts_approval_tool_call_check";--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "trial_rule_id" uuid;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "trial_rule_label" text;--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD COLUMN "hand_off_reason" text;--> statement-breakpoint
ALTER TABLE "approval_preferences" ADD CONSTRAINT "approval_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_boundaries" ADD CONSTRAINT "policy_boundaries_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_settings" ADD CONSTRAINT "policy_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_policy_rules" ADD CONSTRAINT "team_policy_rules_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_policy_rules" ADD CONSTRAINT "team_policy_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "team_policy_rules_bot_id_idx" ON "team_policy_rules" USING btree ("bot_id");--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_trial_rule_check" CHECK (("audit_events"."trial_rule_id" is null) = ("audit_events"."trial_rule_label" is null));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_event_type_check" CHECK ("audit_events"."event_type" in ('action.decided', 'action.failed', 'action.approved', 'action.rejected', 'secret.changed', 'mcp.connection_tested', 'composio.connection_changed', 'routine.webhook_received', 'sandbox.egress_changed', 'sandbox.computer_stopped', 'audit.exported', 'session.signed_in', 'session.refused', 'person.admin_by_configuration', 'person.role_changed', 'person.access_revoked', 'person.access_restored'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decision_check" CHECK ("audit_events"."decision" in ('allow', 'deny', 'ask', 'hand_off'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decision_source_check" CHECK ("audit_events"."decision_source" in ('boundary', 'safety', 'sandbox_commands', 'team_rule', 'rule', 'auto_review', 'ask_before_changes', 'default', 'deny', 'ask', 'allow', 'no_policy', 'unknown_tool', 'approval', 'user_request', 'lifecycle', 'configuration'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decided_event_check" CHECK (("audit_events"."event_type" in ('action.decided', 'secret.changed', 'mcp.connection_tested', 'composio.connection_changed', 'audit.exported', 'routine.webhook_received', 'sandbox.egress_changed', 'sandbox.computer_stopped', 'session.signed_in', 'session.refused', 'person.admin_by_configuration', 'person.role_changed', 'person.access_revoked', 'person.access_restored')) = ("audit_events"."decided_event_id" is null));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_bot_check" CHECK ("audit_events"."bot_id" is not null or "audit_events"."event_type" in ('secret.changed', 'mcp.connection_tested', 'composio.connection_changed', 'audit.exported', 'session.signed_in', 'session.refused', 'person.admin_by_configuration', 'person.role_changed', 'person.access_revoked', 'person.access_restored'));--> statement-breakpoint
ALTER TABLE "policy_rules" ADD CONSTRAINT "policy_rules_effect_check" CHECK ("policy_rules"."effect" in ('allow', 'pre_approved', 'ask', 'hand_off', 'deny'));--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_hand_off_reason_check" CHECK (("run_interrupts"."kind" = 'hand_off') = ("run_interrupts"."hand_off_reason" is not null));--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_kind_check" CHECK ("run_interrupts"."kind" in ('approval_required', 'question', 'remote_approval', 'hand_off'));--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_approval_tool_call_check" CHECK ("run_interrupts"."kind" not in ('approval_required', 'remote_approval', 'hand_off') or "run_interrupts"."tool_call_id" is not null);