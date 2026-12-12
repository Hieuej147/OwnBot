ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_event_type_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decided_event_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_bot_check";--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_event_type_check" CHECK ("audit_events"."event_type" in ('action.decided', 'action.failed', 'action.approved', 'action.rejected', 'secret.changed', 'mcp.connection_tested'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decided_event_check" CHECK (("audit_events"."event_type" in ('action.decided', 'secret.changed', 'mcp.connection_tested')) = ("audit_events"."decided_event_id" is null));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_bot_check" CHECK ("audit_events"."bot_id" is not null or "audit_events"."event_type" in ('secret.changed', 'mcp.connection_tested'));