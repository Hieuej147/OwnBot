CREATE TABLE "owner_provider_grants" (
	"owner_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"mode" text NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"terms_version" integer NOT NULL,
	"daily_run_limit" integer,
	"concurrent_run_limit" integer,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "owner_provider_grants_owner_id_user_id_provider_pk" PRIMARY KEY("owner_id","user_id","provider"),
	CONSTRAINT "owner_provider_grant_provider" CHECK ("owner_provider_grants"."provider" in ('claude', 'codex')),
	CONSTRAINT "owner_provider_grant_mode" CHECK ("owner_provider_grants"."mode" in ('owner_subscription', 'owner_api_key')),
	CONSTRAINT "owner_provider_grant_quota" CHECK ("owner_provider_grants"."daily_run_limit" between 1 and 10000 and "owner_provider_grants"."concurrent_run_limit" between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "owner_provider_runs" (
	"thread_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"mode" text NOT NULL,
	"grant_revision" uuid,
	"credential_revision" uuid NOT NULL,
	"admitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "owner_provider_runs_thread_id_run_id_pk" PRIMARY KEY("thread_id","run_id")
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_event_type_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decided_event_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_bot_check";--> statement-breakpoint
ALTER TABLE "owner_provider_grants" ADD CONSTRAINT "owner_provider_grants_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_provider_grants" ADD CONSTRAINT "owner_provider_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_provider_runs" ADD CONSTRAINT "owner_provider_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_provider_runs" ADD CONSTRAINT "owner_provider_runs_thread_id_run_id_runs_thread_id_id_fk" FOREIGN KEY ("thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "owner_provider_runs_usage_idx" ON "owner_provider_runs" USING btree ("user_id","provider","admitted_at");--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_event_type_check" CHECK ("audit_events"."event_type" in ('action.decided', 'action.failed', 'action.approved', 'action.hand_off_requested', 'action.hand_off_settled', 'action.rejected', 'action.observed', 'question.answered', 'secret.changed', 'mcp.credential_changed', 'mcp.connection_tested', 'composio.connection_changed', 'routine.webhook_received', 'routine.created', 'routine.updated', 'routine.paused', 'bot.restriction_lifted', 'sandbox.egress_changed', 'sandbox.computer_started', 'sandbox.computer_stopped', 'sandbox.screen_mode_changed', 'sandbox.terminal_opened', 'sandbox.terminal_closed', 'sandbox.file_downloaded', 'audit.exported', 'user_computer.paired', 'user_computer.enabled', 'user_computer.disabled', 'user_computer.removed', 'user_computer.revoked', 'user_computer.requested', 'user_computer.grant_enabled', 'user_computer.grant_disabled', 'user_computer.command_preference_changed', 'provider.owner_credential_used', 'session.signed_in', 'session.refused', 'person.admin_by_configuration', 'person.role_changed', 'person.access_revoked', 'person.access_restored', 'person.owner_bootstrapped', 'person.owner_identity_linked', 'person.invitation_created', 'person.invitation_revoked', 'person.invitation_accepted', 'person.bot_access_changed', 'person.member_provider_changed', 'person.owner_provider_granted', 'person.owner_provider_revoked', 'person.mcp_access_changed', 'session.revoked', 'session.device_key_created', 'session.mobile_sign_in_approved', 'session.mobile_sign_in_cancelled'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decided_event_check" CHECK (("audit_events"."event_type" in ('action.decided', 'action.observed', 'secret.changed', 'mcp.credential_changed', 'mcp.connection_tested', 'composio.connection_changed', 'audit.exported', 'provider.owner_credential_used', 'routine.webhook_received', 'routine.created', 'routine.updated', 'routine.paused', 'bot.restriction_lifted', 'sandbox.egress_changed', 'sandbox.computer_started', 'sandbox.computer_stopped', 'sandbox.screen_mode_changed', 'sandbox.terminal_opened', 'sandbox.terminal_closed', 'sandbox.file_downloaded', 'session.signed_in', 'session.refused', 'person.admin_by_configuration', 'person.role_changed', 'person.access_revoked', 'person.access_restored', 'person.owner_bootstrapped', 'person.owner_identity_linked', 'person.invitation_created', 'person.invitation_revoked', 'person.invitation_accepted', 'person.bot_access_changed', 'person.member_provider_changed', 'person.owner_provider_granted', 'person.owner_provider_revoked', 'person.mcp_access_changed', 'session.revoked', 'session.device_key_created', 'session.mobile_sign_in_approved', 'session.mobile_sign_in_cancelled', 'user_computer.paired', 'user_computer.enabled', 'user_computer.disabled', 'user_computer.removed', 'user_computer.revoked', 'user_computer.requested', 'user_computer.grant_enabled', 'user_computer.grant_disabled', 'user_computer.command_preference_changed', 'question.answered')) = ("audit_events"."decided_event_id" is null));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_bot_check" CHECK ("audit_events"."bot_id" is not null or "audit_events"."event_type" in ('secret.changed', 'mcp.credential_changed', 'mcp.connection_tested', 'composio.connection_changed', 'audit.exported', 'user_computer.paired', 'user_computer.enabled', 'user_computer.disabled', 'user_computer.removed', 'user_computer.revoked', 'session.signed_in', 'session.refused', 'person.admin_by_configuration', 'person.role_changed', 'person.access_revoked', 'person.access_restored', 'person.owner_bootstrapped', 'person.owner_identity_linked', 'person.invitation_created', 'person.invitation_revoked', 'person.invitation_accepted', 'person.bot_access_changed', 'person.member_provider_changed', 'person.owner_provider_granted', 'person.owner_provider_revoked', 'person.mcp_access_changed', 'session.revoked', 'session.device_key_created', 'session.mobile_sign_in_approved', 'session.mobile_sign_in_cancelled'));