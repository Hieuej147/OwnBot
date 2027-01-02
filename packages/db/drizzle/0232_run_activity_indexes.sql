DROP INDEX "events_thread_id_run_id_idx";--> statement-breakpoint
CREATE INDEX "runs_thread_id_finished_at_idx" ON "runs" USING btree ("thread_id","finished_at") WHERE "runs"."finished_at" is not null;--> statement-breakpoint
CREATE INDEX "events_thread_id_run_id_idx" ON "events" USING btree ("thread_id","run_id","seq");