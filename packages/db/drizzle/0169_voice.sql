CREATE TABLE "voice_settings" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"endpoint" text NOT NULL,
	"transcription_model" text NOT NULL,
	"speech_model" text NOT NULL,
	"voice" text NOT NULL,
	"language" text,
	"ciphertext" text,
	CONSTRAINT "voice_settings_singleton" CHECK ("voice_settings"."id")
);
--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "voice" text;--> statement-breakpoint
ALTER TABLE "chat_queue" ADD COLUMN "voice" boolean;