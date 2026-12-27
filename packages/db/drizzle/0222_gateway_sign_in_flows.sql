CREATE TABLE "gateway_sign_in_flows" (
	"deployment" text NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"id" uuid NOT NULL,
	"session" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"generation" integer NOT NULL,
	"expires_at" bigint NOT NULL,
	"interval_ms" bigint,
	"next_poll_at" bigint,
	"device_secret" text,
	"key_id" uuid,
	"lease_id" uuid,
	"lease_until" bigint,
	CONSTRAINT "gateway_sign_in_flows_user_id_provider_deployment_pk" PRIMARY KEY("user_id","provider","deployment"),
	CONSTRAINT "gateway_sign_in_flows_id_unique" UNIQUE("id")
);
--> statement-breakpoint
ALTER TABLE "gateway_sign_in_flows" ADD CONSTRAINT "gateway_sign_in_flows_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gateway_sign_in_flows_expiry_idx" ON "gateway_sign_in_flows" USING btree ("deployment","expires_at");