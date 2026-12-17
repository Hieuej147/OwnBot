CREATE TABLE "task_updates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"execution_thread_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_updates_kind_check" CHECK ("task_updates"."kind" in ('note', 'decision', 'proposed_done', 'reopened')),
	CONSTRAINT "task_updates_text_check" CHECK (char_length("task_updates"."text") between 1 and 20000)
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"bot_owner_id" uuid NOT NULL,
	"title" text NOT NULL,
	"brief" text NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"source" text NOT NULL,
	"execution_thread_id" uuid NOT NULL,
	"schedule_id" uuid,
	"summary" text,
	"seen_at" timestamp with time zone,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "tasks_execution_thread_id_unique" UNIQUE("execution_thread_id"),
	CONSTRAINT "tasks_update_scope_unique" UNIQUE("id","user_id","execution_thread_id"),
	CONSTRAINT "tasks_state_check" CHECK ("tasks"."state" in ('open', 'review', 'done', 'cancelled')),
	CONSTRAINT "tasks_source_check" CHECK ("tasks"."source" in ('person', 'bot', 'routine')),
	CONSTRAINT "tasks_title_check" CHECK (char_length("tasks"."title") between 1 and 200),
	CONSTRAINT "tasks_brief_check" CHECK (char_length("tasks"."brief") between 1 and 20000),
	CONSTRAINT "tasks_summary_check" CHECK (char_length("tasks"."summary") <= 2000)
);
--> statement-breakpoint
ALTER TABLE "task_updates" ADD CONSTRAINT "task_updates_task_scope_fk" FOREIGN KEY ("task_id","user_id","execution_thread_id") REFERENCES "public"."tasks"("id","user_id","execution_thread_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_updates" ADD CONSTRAINT "task_updates_run_scope_fk" FOREIGN KEY ("execution_thread_id","run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_bot_scope_fk" FOREIGN KEY ("bot_id","bot_owner_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_thread_scope_fk" FOREIGN KEY ("execution_thread_id","user_id","bot_id") REFERENCES "public"."threads"("id","user_id","bot_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_updates_task_created_idx" ON "task_updates" USING btree ("user_id","task_id","created_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "tasks_user_activity_idx" ON "tasks" USING btree ("user_id","last_activity_at" DESC NULLS LAST,"id");