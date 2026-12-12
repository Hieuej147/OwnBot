import { z } from "zod";

export const SECRETS_PER_USER_MAX = 50;
export const SECRET_NAME_MAX_LENGTH = 64;
/** In UTF-8 bytes. */
export const SECRET_VALUE_MAX_BYTES = 8 * 1024;
const SECRET_VALUE_MIN_LENGTH = 8;

const SecretNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(SECRET_NAME_MAX_LENGTH)
  .regex(/^[A-Za-z0-9 _.-]+$/, "a name holds only letters, digits, spaces and . _ -");

/**
 * A value goes on an HTTP header, so what no header can carry is refused here rather than at the
 * first call. It must also be recognizable when a server echoes it: a header drops outer whitespace,
 * and a short token (alone or after a scheme, as in "Bearer abc") would be left out of redaction or
 * hit ordinary text. Issue messages are fixed: a refusal never quotes the value.
 */
const SecretValueSchema = z
  .string()
  .regex(/^[\t\x20-\x7e\x80-\xff]+$/, "a value must be text an HTTP header can carry")
  .refine((value) => value === value.trim(), "a value must not start or end with whitespace")
  .refine(
    (value) => (value.split(/\s+/).at(-1) ?? "").length >= SECRET_VALUE_MIN_LENGTH,
    `a value, or its token after a scheme, is at least ${SECRET_VALUE_MIN_LENGTH} characters`,
  )
  .refine((value) => new TextEncoder().encode(value).length <= SECRET_VALUE_MAX_BYTES, "a value is at most 8 KiB");

// strict(): the id and the owner come from the server, never from the body.
export const CreateSecretBodySchema = z.object({ name: SecretNameSchema, value: SecretValueSchema }).strict();
export type CreateSecretBody = z.infer<typeof CreateSecretBodySchema>;

export const RotateSecretBodySchema = z.object({ value: SecretValueSchema }).strict();
export type RotateSecretBody = z.infer<typeof RotateSecretBodySchema>;

/** All the API ever says about a secret. `configured` is a fixed marker, not derived from the value. */
export const SecretSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  configured: z.literal(true),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Secret = z.infer<typeof SecretSchema>;

export const SecretsResponseSchema = z.object({ secrets: z.array(SecretSchema) });
export const SecretResponseSchema = z.object({ secret: SecretSchema });
