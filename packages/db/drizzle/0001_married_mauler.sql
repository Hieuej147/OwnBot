ALTER TABLE "messages" DROP CONSTRAINT "messages_pkey";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_pkey";--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_thread_id_id_pk" PRIMARY KEY("thread_id","id");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_thread_id_id_pk" PRIMARY KEY("thread_id","id");--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_parent_id_thread_id_fk" FOREIGN KEY ("parent_id","thread_id") REFERENCES "public"."messages"("id","thread_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "threads" ADD CONSTRAINT "threads_head_message_id_thread_id_fk" FOREIGN KEY ("head_message_id","id") REFERENCES "public"."messages"("id","thread_id") ON DELETE no action ON UPDATE no action;