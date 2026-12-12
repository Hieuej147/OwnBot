ALTER TABLE "external_effects" DROP CONSTRAINT "external_effects_executed_run_fk";
--> statement-breakpoint
ALTER TABLE "run_interrupts" DROP CONSTRAINT "run_interrupts_resolved_by_run_fk";
--> statement-breakpoint
ALTER TABLE "external_effects" ADD CONSTRAINT "external_effects_executed_run_fk" FOREIGN KEY ("thread_id","executed_run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_resolved_by_run_fk" FOREIGN KEY ("thread_id","resolved_by_run_id") REFERENCES "public"."runs"("thread_id","id") ON DELETE cascade ON UPDATE no action;