CREATE TABLE "bot_skills" (
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"skill_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"enabled" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "bot_skills_pk" PRIMARY KEY("user_id","bot_id","skill_id")
);
--> statement-breakpoint
CREATE TABLE "skill_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"skill_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"content" text NOT NULL,
	"content_digest" text NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "skill_revisions_scope_id_unique" UNIQUE("user_id","skill_id","id"),
	CONSTRAINT "skill_revisions_number_unique" UNIQUE("user_id","skill_id","number"),
	CONSTRAINT "skill_revisions_number_check" CHECK ("skill_revisions"."number" >= 1),
	CONSTRAINT "skill_revisions_content_check" CHECK (octet_length("skill_revisions"."content") between 1 and 262144),
	CONSTRAINT "skill_revisions_digest_check" CHECK ("skill_revisions"."content_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "skill_revisions_source_check" CHECK ("skill_revisions"."source" in ('paste', 'upload'))
);
--> statement-breakpoint
CREATE TABLE "skills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"latest_revision_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "skills_user_slug_unique" UNIQUE("user_id","slug"),
	CONSTRAINT "skills_scope_id_unique" UNIQUE("user_id","id"),
	CONSTRAINT "skills_name_check" CHECK ("skills"."name" = "skills"."slug" and "skills"."slug" ~ '^[a-z0-9-]{1,64}$'),
	CONSTRAINT "skills_description_check" CHECK (char_length("skills"."description") between 1 and 1024)
);
--> statement-breakpoint
ALTER TABLE "bot_skills" ADD CONSTRAINT "bot_skills_bot_scope_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_skills" ADD CONSTRAINT "bot_skills_revision_scope_fk" FOREIGN KEY ("user_id","skill_id","revision_id") REFERENCES "public"."skill_revisions"("user_id","skill_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD CONSTRAINT "skill_revisions_skill_fk" FOREIGN KEY ("user_id","skill_id") REFERENCES "public"."skills"("user_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_latest_revision_fk" FOREIGN KEY ("user_id","id","latest_revision_id") REFERENCES "public"."skill_revisions"("user_id","skill_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_skills_revision_idx" ON "bot_skills" USING btree ("user_id","skill_id","revision_id");