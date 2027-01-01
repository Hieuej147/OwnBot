DROP INDEX "runs_thread_id_idx";--> statement-breakpoint
CREATE INDEX "runs_thread_id_created_at_idx" ON "runs" USING btree ("thread_id","created_at","id");--> statement-breakpoint
CREATE INDEX "runs_thread_id_status_idx" ON "runs" USING btree ("thread_id","status");