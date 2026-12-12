ALTER TABLE "bots" DROP CONSTRAINT "bots_runtime_kind_check";--> statement-breakpoint
ALTER TABLE "bots" DROP CONSTRAINT "bots_runtime_endpoint_check";--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "provider" text;--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_provider_runtime_check" CHECK (("bots"."runtime_kind" = 'cli') = ("bots"."provider" is not null));--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_provider_id_check" CHECK ("bots"."provider" in ('claude', 'codex', 'opencode', 'antigravity', 'cursor', 'cline', 'kimi', 'devin', 'copilot', 'mistral', 'hermes', 'grok', 'acp', 'pi', 'inception', 'deepseek', 'openrouter', 'muse'));--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_runtime_kind_check" CHECK ("bots"."runtime_kind" in ('local', 'agui_remote', 'cli'));--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_runtime_endpoint_check" CHECK (("bots"."runtime_kind" = 'agui_remote') = ("bots"."runtime_endpoint_url" is not null));