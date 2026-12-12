UPDATE bots SET runtime_kind = 'cli', provider = NULL WHERE runtime_kind = 'local';
--> statement-breakpoint
UPDATE runs
SET execution_intent = jsonb_set(
  execution_intent,
  '{bot}',
  (execution_intent->'bot') || '{"runtimeKind":"cli","provider":null}'::jsonb
)
WHERE execution_intent #>> '{bot,runtimeKind}' = 'local';
