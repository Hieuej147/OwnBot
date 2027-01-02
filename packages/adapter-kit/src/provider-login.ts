// Provider sign-in wire types and prompt rules for sandbox providers that run the sign-in themselves.
export {
  AGENT_NAMED_KEY, PERSONAL_PROVIDER_LOGIN_TTL_MS, PERSONAL_SIGN_IN_PROVIDERS, PersonalProviderExecutorCommandSchema, PersonalProviderHomeSchema,
  ProviderCommandSchema, ProviderIdSchema, ProviderModelsSchema,
  loginPrompt, parseNamedAgentKey, personalLoginPrompt, terminalText,
} from "@ownbot/contracts";
export type {
  LoginPromptRelease, PersonalProviderExecutorCommand, PersonalProviderExecutorResult, PersonalProviderHome,
  ProviderCommand, ProviderLoginChallenge, ProviderModels, ProviderSetting,
} from "@ownbot/contracts";
