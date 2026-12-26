CREATE TABLE "member_request_limits" (
	"user_id" uuid NOT NULL,
	"policy" text NOT NULL,
	"count" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "member_request_limits_user_id_policy_pk" PRIMARY KEY("user_id","policy")
);
--> statement-breakpoint
CREATE TABLE "member_stream_leases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"pool" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_computers" ADD COLUMN "forward_origin" text;--> statement-breakpoint
ALTER TABLE "member_request_limits" ADD CONSTRAINT "member_request_limits_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_stream_leases" ADD CONSTRAINT "member_stream_leases_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "member_stream_leases_pool_idx" ON "member_stream_leases" USING btree ("user_id","pool","expires_at");