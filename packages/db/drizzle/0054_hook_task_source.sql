DROP INDEX "bot_hook_delivery_user_task_idx";--> statement-breakpoint
ALTER TABLE "bot_hook_deliveries" ADD CONSTRAINT "bot_hook_delivery_user_task_unique" UNIQUE("user_id","task_id");