import { Ajv, type CodeOptions, type ValidateFunction } from "ajv";
import { z } from "zod";
import { MCP_TOOL_SCHEMA_MAX_BYTES } from "@ownbot/contracts";

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const REGEX_KEYWORDS: ReadonlySet<string> = new Set(["pattern", "patternProperties"]);
const REF_KEYWORDS: ReadonlySet<string> = new Set(["$ref", "$dynamicRef", "$recursiveRef"]);

/** Keywords holding a subschema, a list of them, or a map of them, where a stricter part only narrows. */
const SUBSCHEMA_KEYWORDS = ["additionalItems", "additionalProperties", "contains", "else", "items", "propertyNames", "then"];
const SUBSCHEMA_LIST_KEYWORDS = ["allOf", "anyOf", "items", "prefixItems"];
const SUBSCHEMA_MAP_KEYWORDS = ["$defs", "definitions", "dependencies", "dependentSchemas", "properties"];

/** Whether `keys` appear anywhere in `value`. Over-counts a parameter so named, which only loosens more. */
function mentions(value: unknown, keys: ReadonlySet<string>): boolean {
  if (Array.isArray(value)) return value.some((item) => mentions(item, keys));
  if (!isObject(value)) return false;
  return Object.entries(value).some(([key, item]) => keys.has(key) || mentions(item, keys));
}

/**
 * `root` with no regular expression left, accepting at least what `root` accepts: local validation
 * may only be looser than the server's schema, and the server enforces what is skipped here.
 * Dropping a keyword only loosens where its result counts positively. Under `not`, `if` and `oneOf`
 * a dropped keyword could turn into a rejection, so those go or widen when they depend on a regex,
 * also through a $ref, which may lead to one.
 */
function withoutRegex(root: JsonObject): JsonObject {
  const rootHasRegex = mentions(root, REGEX_KEYWORDS);
  const dependsOnRegex = (value: unknown) => mentions(value, REGEX_KEYWORDS) || (rootHasRegex && mentions(value, REF_KEYWORDS));

  const loosen = (value: unknown): unknown => {
    if (!isObject(value)) return value;
    const schema = { ...value };
    for (const key of SUBSCHEMA_KEYWORDS) if (key in schema) schema[key] = loosen(schema[key]);
    for (const key of SUBSCHEMA_LIST_KEYWORDS) {
      const list = schema[key];
      if (Array.isArray(list)) schema[key] = list.map(loosen);
    }
    for (const key of SUBSCHEMA_MAP_KEYWORDS) {
      const map = schema[key];
      if (isObject(map)) schema[key] = Object.fromEntries(Object.entries(map).map(([name, item]) => [name, loosen(item)]));
    }

    delete schema.pattern;
    if (isObject(schema.patternProperties)) {
      // A key the patterns would take no longer stands out, so additionalProperties takes it: its
      // value must pass every pattern that matches it, so it passes this anyOf.
      const taken = Object.values(schema.patternProperties).map(loosen);
      const additional = schema.additionalProperties;
      if (taken.length > 0 && additional !== undefined && additional !== true) {
        schema.additionalProperties = { anyOf: [...taken, ...(isObject(additional) ? [additional] : [])] };
      }
    }
    delete schema.patternProperties;

    if (dependsOnRegex(schema.not)) delete schema.not;
    if (dependsOnRegex(schema.if)) {
      delete schema.if;
      delete schema.then;
      delete schema.else;
    }
    if (Array.isArray(schema.oneOf) && dependsOnRegex(schema.oneOf)) {
      const earlier = Array.isArray(schema.allOf) ? schema.allOf : [];
      schema.allOf = [...earlier, { anyOf: schema.oneOf.map(loosen) }];
      delete schema.oneOf;
    }
    return schema;
  };

  return loosen(root) as JsonObject;
}

/**
 * A backstop for a regex withoutRegex cannot see, one a $ref reaches under an unknown keyword. Such a
 * regex is never run: ReDoS on a crafted argument would stall the event loop.
 */
const noRegExp: NonNullable<CodeOptions["regExp"]> = Object.assign(() => ({ test: () => true }), { code: "undefined" });

/**
 * Compiled once per schema object. The listing cache holds one object per (user, server, revision,
 * tool), so a validator is shared exactly as far as its listing is, and goes with it.
 */
const validators = new WeakMap<JsonObject, ValidateFunction | null>();

/** The remote's schema compiled, or null when it cannot be. */
function validatorFor(schema: JsonObject): ValidateFunction | null {
  const known = validators.get(schema);
  if (known !== undefined) return known;
  let validate: ValidateFunction | null;
  try {
    // A larger schema is not compiled either: compiling runs on the event loop, and the schema is the remote's.
    if (Buffer.byteLength(JSON.stringify(schema), "utf8") > MCP_TOOL_SCHEMA_MAX_BYTES) throw new RangeError("schema too large");
    // As the SDK's AjvJsonSchemaValidator (strict: false, validateSchema: false), so any draft a server
    // declares compiles; a new instance per schema, since two tools may declare one $id.
    const ajv = new Ajv({ strict: false, validateSchema: false, validateFormats: false, logger: false, code: { regExp: noRegExp } });
    ajv.removeKeyword("patternProperties");
    validate = ajv.compile(withoutRegex(schema));
  } catch {
    validate = null;
  }
  validators.set(schema, validate);
  return validate;
}

/** Whether a listed tool can be offered at all: discovery drops one whose arguments could never be checked. */
export function mcpSchemaCompiles(schema: JsonObject): boolean {
  return validatorFor(schema) !== null;
}

/**
 * An MCP tool's input as the governed layer checks it: a JSON object its server's
 * schema, without its regular expressions, accepts; returned untouched.
 */
export function mcpInputSchema(schema: JsonObject): z.ZodTypeAny {
  return z.custom<JsonObject>((value) => {
    if (!isObject(value)) return false;
    return validatorFor(schema)?.(value) === true;
  });
}
