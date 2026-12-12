CREATE TABLE "channel_members" (
	"channel_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "channel_members_pk" PRIMARY KEY("channel_id","bot_id")
);
--> statement-breakpoint
CREATE TABLE "channel_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"seq" bigint NOT NULL,
	"author_kind" text NOT NULL,
	"author_user_id" uuid,
	"author_bot_id" uuid,
	"author_name" text,
	"text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "channel_messages_channel_seq_unique" UNIQUE("channel_id","seq"),
	CONSTRAINT "channel_messages_author_kind_check" CHECK ("channel_messages"."author_kind" in ('person', 'bot')),
	CONSTRAINT "channel_messages_author_check" CHECK (
    ("channel_messages"."author_kind" = 'person' and "channel_messages"."author_user_id" = "channel_messages"."user_id" and "channel_messages"."author_bot_id" is null) or
    ("channel_messages"."author_kind" = 'bot' and "channel_messages"."author_bot_id" is not null and "channel_messages"."author_user_id" is null and "channel_messages"."author_name" is not null)),
	CONSTRAINT "channel_messages_seq_check" CHECK ("channel_messages"."seq" >= 1),
	CONSTRAINT "channel_messages_text_length" CHECK (char_length("channel_messages"."text") between 1 and 16000)
);
--> statement-breakpoint
CREATE TABLE "channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"next_message_seq" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channels_id_user_id_unique" UNIQUE("id","user_id"),
	CONSTRAINT "channels_name_length" CHECK (char_length("channels"."name") between 1 and 100),
	CONSTRAINT "channels_next_message_seq_check" CHECK ("channels"."next_message_seq" >= 0)
);
--> statement-breakpoint
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_channel_scope_fk" FOREIGN KEY ("channel_id","user_id") REFERENCES "public"."channels"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_bot_scope_fk" FOREIGN KEY ("bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_messages" ADD CONSTRAINT "channel_messages_channel_scope_fk" FOREIGN KEY ("channel_id","user_id") REFERENCES "public"."channels"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_messages" ADD CONSTRAINT "channel_messages_author_bot_scope_fk" FOREIGN KEY ("author_bot_id","user_id") REFERENCES "public"."bots"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "channel_members_user_bot_idx" ON "channel_members" USING btree ("user_id","bot_id");--> statement-breakpoint
CREATE INDEX "channels_user_id_updated_at_idx" ON "channels" USING btree ("user_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);