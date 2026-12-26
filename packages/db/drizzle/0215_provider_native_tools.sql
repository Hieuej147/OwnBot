CREATE TABLE "provider_native_tool_settings" (
	"provider" text PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	CONSTRAINT "provider_native_tool_settings_provider_check" CHECK ("provider_native_tool_settings"."provider" in ('claude', 'codex', 'opencode', 'antigravity', 'cursor', 'cline', 'kimi', 'devin', 'copilot', 'mistral', 'hermes', 'grok', 'acp', 'pi', 'inception', 'deepseek', 'openrouter', 'muse')),
	CONSTRAINT "provider_native_tool_settings_mode_check" CHECK ("provider_native_tool_settings"."mode" in ('ownbot_only', 'native_on'))
);
