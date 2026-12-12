ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_event_type_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decision_source_check";--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "tool_call_id" text;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "target" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_tool_call_has_run_check" CHECK ("audit_events"."tool_call_id" is null or "audit_events"."run_id" is not null);--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_target_object_check" CHECK (jsonb_typeof("audit_events"."target") = 'object');--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_answer_decision_check" CHECK (("audit_events"."event_type" <> 'action.approved' or "audit_events"."decision" = 'allow') and ("audit_events"."event_type" <> 'action.rejected' or "audit_events"."decision" = 'deny'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_event_type_check" CHECK ("audit_events"."event_type" in ('action.decided', 'action.failed', 'action.approved', 'action.rejected'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decision_source_check" CHECK ("audit_events"."decision_source" in ('deny', 'ask', 'allow', 'default', 'no_policy', 'unknown_tool'));