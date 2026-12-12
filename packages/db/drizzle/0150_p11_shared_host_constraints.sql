ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_event_type_check";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_bot_check";--> statement-breakpoint
ALTER TABLE "user_roles" DROP CONSTRAINT "user_roles_role_check";--> statement-breakpoint
ALTER TABLE "bot_computers" DROP CONSTRAINT "bot_computers_bot_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "bot_mcp_servers" DROP CONSTRAINT "bot_mcp_servers_server_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "threads" DROP CONSTRAINT "threads_bot_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "bot_computers" ADD CONSTRAINT "bot_computers_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_computers" ADD CONSTRAINT "bot_computers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_mcp_servers" ADD CONSTRAINT "bot_mcp_servers_server_id_mcp_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."mcp_servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "threads" ADD CONSTRAINT "threads_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_roles_one_host_owner" ON "user_roles" USING btree ("role") WHERE "user_roles"."role" = 'owner';--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_one_per_person" UNIQUE("user_id");--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_event_type_check" CHECK ("audit_events"."event_type" in ('action.decided', 'action.failed', 'action.approved', 'action.hand_off_requested', 'action.hand_off_settled', 'action.rejected', 'action.observed', 'question.answered', 'secret.changed', 'mcp.connection_tested', 'composio.connection_changed', 'routine.webhook_received', 'sandbox.egress_changed', 'sandbox.computer_started', 'sandbox.computer_stopped', 'sandbox.screen_mode_changed', 'sandbox.terminal_opened', 'sandbox.terminal_closed', 'sandbox.file_downloaded', 'audit.exported', 'session.signed_in', 'session.refused', 'person.admin_by_configuration', 'person.role_changed', 'person.access_revoked', 'person.access_restored', 'person.owner_bootstrapped', 'person.invitation_created', 'person.invitation_revoked', 'person.invitation_accepted', 'person.bot_access_changed', 'person.mcp_access_changed', 'session.revoked', 'session.device_key_created'));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_bot_check" CHECK ("audit_events"."bot_id" is not null or "audit_events"."event_type" in ('secret.changed', 'mcp.connection_tested', 'composio.connection_changed', 'audit.exported', 'session.signed_in', 'session.refused', 'person.admin_by_configuration', 'person.role_changed', 'person.access_revoked', 'person.access_restored', 'person.owner_bootstrapped', 'person.invitation_created', 'person.invitation_revoked', 'person.invitation_accepted', 'person.bot_access_changed', 'person.mcp_access_changed', 'session.revoked', 'session.device_key_created'));--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_check" CHECK ("user_roles"."role" in ('owner', 'admin', 'member'));