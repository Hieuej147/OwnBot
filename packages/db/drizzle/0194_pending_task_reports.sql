CREATE TABLE "pending_task_reports" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"thread_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pending_task_reports" ADD CONSTRAINT "pending_task_reports_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_task_reports" ADD CONSTRAINT "pending_task_reports_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pending_task_reports_thread_id_idx" ON "pending_task_reports" USING btree ("thread_id");