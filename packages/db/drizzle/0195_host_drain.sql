CREATE TABLE "host_drain" (
	"id" integer PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"owner" uuid NOT NULL,
	CONSTRAINT "host_drain_singleton_check" CHECK ("host_drain"."id" = 1),
	CONSTRAINT "host_drain_reason_check" CHECK ("host_drain"."reason" in ('backup', 'update'))
);
