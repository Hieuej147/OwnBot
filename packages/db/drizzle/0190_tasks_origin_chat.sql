ALTER TABLE "tasks" ADD COLUMN "origin_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "origin_thread_user_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_origin_thread_scope_fk" FOREIGN KEY ("origin_thread_id","origin_thread_user_id") REFERENCES "public"."threads"("id","user_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tasks_origin_thread_idx" ON "tasks" USING btree ("origin_thread_id","origin_thread_user_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_origin_owner_check" CHECK (("tasks"."origin_thread_id" is null and "tasks"."origin_thread_user_id" is null)
    or ("tasks"."origin_thread_id" is not null and "tasks"."origin_thread_user_id" is not null and "tasks"."origin_thread_user_id" = "tasks"."user_id"));