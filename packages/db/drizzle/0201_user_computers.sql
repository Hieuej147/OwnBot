CREATE TABLE "user_computer_grants" (
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	CONSTRAINT "user_computer_grants_user_id_bot_id_pk" PRIMARY KEY("user_id","bot_id")
);
--> statement-breakpoint
CREATE TABLE "user_computers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"name" text NOT NULL,
	"platform" text NOT NULL,
	"app_version" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"api_instance_id" uuid,
	"connection_id" uuid,
	"last_connected_at" timestamp with time zone,
	"presence_until" timestamp with time zone,
	CONSTRAINT "user_computers_device_id_unique" UNIQUE("device_id")
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_event_type_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_decided_event_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_bot_check";--> statement-breakpoint
ALTER TABLE "user_computer_grants" ADD CONSTRAINT "user_computer_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_computer_grants" ADD CONSTRAINT "user_computer_grants_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_computers" ADD CONSTRAINT "user_computers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_computers" ADD CONSTRAINT "user_computers_device_id_host_device_keys_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."host_device_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_computers_user_idx" ON "user_computers" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_event_type_check" CHECK ("audit_events"."event_type" in ('action.decided', 'action.failed', 'action.approved', 'action.hand_off_requested', 'action.hand_off_settled', 'action.rejected', 'action.observed', 'question.answered', 'secret.changed', 'mcp.credential_changed', 'mcp.connection_tested', 'composio.connection_changed', 'routine.webhook_received', 'routine.created', 'routine.updated', 'routine.paused', 'bot.restriction_lifted', 'sandbox.egress_changed', 'sandbox.computer_started', 'sandbox.computer_stopped', 'sandbox.screen_mode_changed', 'sandbox.terminal_opened', 'sandbox.terminal_closed', 'sandbox.file_downloaded', 'audit.exported', 'user_computer.paired', 'user_computer.enabled', 'user_computer.disabled', 'user_computer.removed', 'user_computer.revoked', 'user_computer.requested', 'user_computer.grant_enabled', 'user_computer.grant_disabled', 'session.signed_in', 'session.refused', 'person.admin_by_configuration', 'person.role_changed', 'person.access_revoked', 'person.access_restored', 'person.owner_bootstrapped', 'person.owner_identity_linked', 'person.invitation_created', 'person.invitation_revoked', 'person.invitation_accepted', 'person.bot_access_changed', 'person.member_provider_changed', 'person.mcp_access_changed', 'session.revoked', 'session.device_key_created', 'session.mobile_sign_in_approved', 'session.mobile_sign_in_cancelled'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_decided_event_check" CHECK (("audit_events"."event_type" in ('action.decided', 'action.observed', 'secret.changed', 'mcp.credential_changed', 'mcp.connection_tested', 'composio.connection_changed', 'audit.exported', 'routine.webhook_received', 'routine.created', 'routine.updated', 'routine.paused', 'bot.restriction_lifted', 'sandbox.egress_changed', 'sandbox.computer_started', 'sandbox.computer_stopped', 'sandbox.screen_mode_changed', 'sandbox.terminal_opened', 'sandbox.terminal_closed', 'sandbox.file_downloaded', 'session.signed_in', 'session.refused', 'person.admin_by_configuration', 'person.role_changed', 'person.access_revoked', 'person.access_restored', 'person.owner_bootstrapped', 'person.owner_identity_linked', 'person.invitation_created', 'person.invitation_revoked', 'person.invitation_accepted', 'person.bot_access_changed', 'person.member_provider_changed', 'person.mcp_access_changed', 'session.revoked', 'session.device_key_created', 'session.mobile_sign_in_approved', 'session.mobile_sign_in_cancelled', 'user_computer.paired', 'user_computer.enabled', 'user_computer.disabled', 'user_computer.removed', 'user_computer.revoked', 'user_computer.requested', 'user_computer.grant_enabled', 'user_computer.grant_disabled', 'question.answered')) = ("audit_events"."decided_event_id" is null));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_bot_check" CHECK ("audit_events"."bot_id" is not null or "audit_events"."event_type" in ('secret.changed', 'mcp.credential_changed', 'mcp.connection_tested', 'composio.connection_changed', 'audit.exported', 'user_computer.paired', 'user_computer.enabled', 'user_computer.disabled', 'user_computer.removed', 'user_computer.revoked', 'session.signed_in', 'session.refused', 'person.admin_by_configuration', 'person.role_changed', 'person.access_revoked', 'person.access_restored', 'person.owner_bootstrapped', 'person.owner_identity_linked', 'person.invitation_created', 'person.invitation_revoked', 'person.invitation_accepted', 'person.bot_access_changed', 'person.member_provider_changed', 'person.mcp_access_changed', 'session.revoked', 'session.device_key_created', 'session.mobile_sign_in_approved', 'session.mobile_sign_in_cancelled'));