import { useId, useState, type FormEvent } from "react";
import {
  type CreateMcpServerBody,
  CreateMcpServerBodySchema,
  MCP_TRANSPORTS,
  type McpServer,
  McpServerSlugSchema,
  type McpTransport,
  type Secret,
  type UpdateMcpServerBody,
  UpdateMcpServerBodySchema,
} from "@ownbot/contracts";
import { Button } from "../../ui/button";
import { Input, fieldClassName } from "../../ui/input";
import { cn } from "../../../lib/utils";
import { connectorErrorMessage, ENDPOINT_CREDENTIALS_ERROR, SLUG_RULES } from "../../../lib/bots/connector-text";
import { Field } from "../bot-editor";
import { useDraftState } from "../../account/draft-guard";

const TRANSPORT_LABELS: Readonly<Record<McpTransport, string>> = { streamable_http: "Streamable HTTP", sse: "SSE (legacy)" };
const DEFAULT_SECRET_HEADER = "Authorization";
const SECRET_PAIR_ERROR = "Give the header the secret is sent on.";
const HEADER_ERROR = "This header cannot carry a secret: use a valid name OwnBot does not set itself.";

type McpServerFormProps = {
  secrets: readonly Secret[];
  onCancel: () => void;
} & ({ server: null; onCreate: (body: CreateMcpServerBody) => Promise<void> } | { server: McpServer; onUpdate: (body: UpdateMcpServerBody) => Promise<void> });

/** Create or edit an MCP server. The slug is fixed once created: rules and tool names are written with it. */
export default function McpServerForm(props: McpServerFormProps) {
  const { server, secrets } = props;
  const id = useId();
  const [slug, setSlug] = useState(server?.slug ?? "");
  const [name, setName] = useState(server?.name ?? "");
  const [transport, setTransport] = useState<McpTransport>(server?.transport === "sse" ? "sse" : "streamable_http");
  const [endpoint, setEndpoint] = useState(server?.endpoint ?? "");
  const [secretId, setSecretId] = useState(server?.secretId ?? "");
  const [secretHeader, setSecretHeader] = useState(server?.secretHeader ?? DEFAULT_SECRET_HEADER);
  const [memberCredentialHeader, setMemberCredentialHeader] = useState(server?.memberCredentialHeader ?? "");
  const [saving, setSaving] = useState(false);
  const [slugError, setSlugError] = useState<string | null>(null);
  const [endpointError, setEndpointError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** The fields that differ from the saved server; a secret and its header always go together. */
  function changes(saved: McpServer): UpdateMcpServerBody {
    const secret = secretId === "" ? { secretId: null, secretHeader: null } : { secretId, secretHeader: secretHeader.trim() };
    const secretChanged = secret.secretId !== saved.secretId || secret.secretHeader !== saved.secretHeader;
    return {
      ...(name.trim() !== saved.name ? { name: name.trim() } : {}),
      ...(transport !== saved.transport ? { transport } : {}),
      ...(endpoint.trim() !== saved.endpoint ? { endpoint: endpoint.trim() } : {}),
      ...(secretChanged ? secret : {}),
      ...((memberCredentialHeader.trim() || null) !== (saved.memberCredentialHeader ?? null)
        ? { memberCredentialHeader: memberCredentialHeader.trim() || null } : {}),
    };
  }

  const unchanged = server !== null && Object.keys(changes(server)).length === 0;
  useDraftState(server ? !unchanged : !!(slug || name || endpoint || secretId || memberCredentialHeader), saving);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSlugError(null);
    setEndpointError(null);
    if (!server && !McpServerSlugSchema.safeParse(slug).success) {
      setSlugError(SLUG_RULES);
      return;
    }
    if (secretId !== "" && secretHeader.trim() === "") {
      setError(SECRET_PAIR_ERROR);
      return;
    }
    const parsed = server
      ? UpdateMcpServerBodySchema.safeParse(changes(server))
      : CreateMcpServerBodySchema.safeParse({
          slug,
          name: name.trim(),
          transport,
          endpoint: endpoint.trim(),
          ...(secretId !== "" ? { secretId, secretHeader: secretHeader.trim() } : {}),
          ...(memberCredentialHeader.trim() ? { memberCredentialHeader: memberCredentialHeader.trim() } : {}),
        });
    if (!parsed.success) {
      const about = (field: string) => parsed.error.issues.some((issue) => issue.path[0] === field);
      if (about("endpoint")) setEndpointError(ENDPOINT_CREDENTIALS_ERROR);
      else setError(about("secretHeader") || about("memberCredentialHeader") ? HEADER_ERROR : "These values cannot be used.");
      return;
    }
    setSaving(true);
    try {
      if (props.server) await props.onUpdate(parsed.data as UpdateMcpServerBody);
      else await props.onCreate(parsed.data as CreateMcpServerBody);
      props.onCancel();
    } catch (error) {
      setError(connectorErrorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-3 rounded-xl border border-border p-3" aria-label={server ? `Edit ${server.name}` : "New MCP server"}>
      <Field label="Slug" htmlFor={`${id}-slug`}>
        <Input
          id={`${id}-slug`}
          value={slug}
          onChange={(event) => {
            setSlug(event.target.value);
            setSlugError(null);
          }}
          disabled={server !== null}
          autoComplete="off"
          spellCheck={false}
          required
          aria-invalid={slugError !== null}
        />
        {slugError && (
          <p role="alert" className="text-sm font-medium">
            {slugError}
          </p>
        )}
      </Field>
      <Field label="Server name" htmlFor={`${id}-name`}>
        <Input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" required />
      </Field>
      <Field label="Transport" htmlFor={`${id}-transport`}>
        <select
          id={`${id}-transport`}
          value={transport}
          onChange={(event) => setTransport(event.target.value as McpTransport)}
          className={cn(fieldClassName, "h-10 py-1")}
        >
          {MCP_TRANSPORTS.map((option) => (
            <option key={option} value={option}>
              {TRANSPORT_LABELS[option]}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Endpoint URL" htmlFor={`${id}-endpoint`}>
        {/* Plain text, not type=url: the server's checks decide, and say why. */}
        <Input
          id={`${id}-endpoint`}
          value={endpoint}
          onChange={(event) => {
            setEndpoint(event.target.value);
            setEndpointError(null);
          }}
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="https://mcp.example.com/mcp"
          required
          aria-invalid={endpointError !== null}
        />
        {endpointError && (
          <p role="alert" className="text-sm font-medium">
            {endpointError}
          </p>
        )}
      </Field>
      <Field label="Secret" htmlFor={`${id}-secret`}>
        <select id={`${id}-secret`} value={secretId} onChange={(event) => setSecretId(event.target.value)} className={cn(fieldClassName, "h-10 py-1")}>
          <option value="">No secret</option>
          {secrets.map((secret) => (
            <option key={secret.id} value={secret.id}>
              {secret.name}
            </option>
          ))}
        </select>
      </Field>
      {secretId !== "" && (
        <Field label="Secret header" htmlFor={`${id}-header`}>
          <Input id={`${id}-header`} value={secretHeader} onChange={(event) => setSecretHeader(event.target.value)} autoComplete="off" spellCheck={false} required />
        </Field>
      )}
      <Field label="Personal credential header (optional)" htmlFor={`${id}-member-credential-header`}>
        <Input id={`${id}-member-credential-header`} value={memberCredentialHeader}
          onChange={(event) => setMemberCredentialHeader(event.target.value)} autoComplete="off" spellCheck={false} placeholder="Authorization" />
        <p className="text-xs text-muted-foreground">Use this for personal credentials when no secret is configured or when they need a different header.</p>
      </Field>
      {server && <p className="text-xs text-muted-foreground">Changing the endpoint, transport or secret removes this server's Always allow rules.</p>}
      {error && (
        <p role="alert" className="text-sm font-medium">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving || unchanged}>
          {server ? "Save server" : "Add server"}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={props.onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
