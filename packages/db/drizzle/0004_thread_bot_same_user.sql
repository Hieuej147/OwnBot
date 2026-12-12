ALTER TABLE "threads" DROP CONSTRAINT "threads_bot_id_bots_id_fk";
--> statement-breakpoint
ALTER TABLE "threads" ADD CONSTRAINT "threads_bot_id_user_id_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE no action ON UPDATE no action;