ALTER TABLE "run_interrupts" DROP CONSTRAINT "run_interrupts_kind_check";--> statement-breakpoint
ALTER TABLE "run_interrupts" DROP CONSTRAINT "run_interrupts_approval_tool_call_check";--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD COLUMN "remote_interrupt_id" text;--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD COLUMN "subagent_run_id" text;--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD COLUMN "parent_subagent_run_id" text;--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD COLUMN "parent_tool_call_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "run_interrupts_remote_interrupt_unique" ON "run_interrupts" USING btree ("thread_id","run_id","remote_interrupt_id") WHERE "run_interrupts"."remote_interrupt_id" is not null;--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_origin_check" CHECK ("run_interrupts"."origin" in ('ownbot', 'remote'));--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_remote_id_check" CHECK (("run_interrupts"."origin" = 'remote') = ("run_interrupts"."remote_interrupt_id" is not null));--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_remote_no_effect_check" CHECK ("run_interrupts"."kind" <> 'remote_approval' or ("run_interrupts"."origin" = 'remote' and "run_interrupts"."effect_id" is null));--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_kind_check" CHECK ("run_interrupts"."kind" in ('approval_required', 'question', 'remote_approval'));--> statement-breakpoint
ALTER TABLE "run_interrupts" ADD CONSTRAINT "run_interrupts_approval_tool_call_check" CHECK ("run_interrupts"."kind" not in ('approval_required', 'remote_approval') or "run_interrupts"."tool_call_id" is not null);