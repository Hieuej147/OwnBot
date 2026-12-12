CREATE TABLE "bot_builtin_skills" (
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"skill_id" text NOT NULL,
	"revision_id" text NOT NULL,
	"enabled" boolean NOT NULL,
	CONSTRAINT "bot_builtin_skills_pk" PRIMARY KEY("user_id","bot_id","skill_id"),
	CONSTRAINT "bot_builtin_skills_id_check" CHECK ("bot_builtin_skills"."skill_id" ~ '^builtin:[a-z0-9-]{1,64}$'),
	CONSTRAINT "bot_builtin_skills_digest_check" CHECK ("bot_builtin_skills"."revision_id" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "skill_revisions" DROP CONSTRAINT "skill_revisions_source_check";--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD COLUMN "files" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD COLUMN "github" jsonb;--> statement-breakpoint
ALTER TABLE "bot_builtin_skills" ADD CONSTRAINT "bot_builtin_skills_bot_scope_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD CONSTRAINT "skill_revisions_github_check" CHECK (("skill_revisions"."source" = 'github') = ("skill_revisions"."github" is not null));--> statement-breakpoint
ALTER TABLE "skill_revisions" ADD CONSTRAINT "skill_revisions_source_check" CHECK ("skill_revisions"."source" in ('paste', 'upload', 'github', 'bot'));