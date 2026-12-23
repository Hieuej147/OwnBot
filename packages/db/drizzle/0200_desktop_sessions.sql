CREATE TABLE "desktop_session_codes" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "device_id" uuid;--> statement-breakpoint
ALTER TABLE "desktop_session_codes" ADD CONSTRAINT "desktop_session_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desktop_session_codes" ADD CONSTRAINT "desktop_session_codes_device_id_host_device_keys_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."host_device_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "desktop_session_codes_expiry_idx" ON "desktop_session_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "desktop_session_codes_device_idx" ON "desktop_session_codes" USING btree ("device_id");--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_device_id_host_device_keys_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."host_device_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sessions_device_id_idx" ON "sessions" USING btree ("device_id");