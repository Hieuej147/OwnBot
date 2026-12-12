import { type FormEvent, useEffect, useState } from "react";
import { WebsiteLoginInputSchema, type WebsiteLogin } from "@ownbot/contracts";
import { deleteWebsiteLogin, getWebsiteLogins, saveWebsiteLogin, withWebsiteLogin } from "../../../lib/bots/website-logins";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";

export default function WebsiteLogins({ botId }: { botId: string }) {
  const [logins, setLogins] = useState<WebsiteLogin[]>();
  const [editing, setEditing] = useState<WebsiteLogin | "new">();
  const [deleting, setDeleting] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    void getWebsiteLogins(botId).then((value) => { if (active) setLogins(value); })
      .catch(() => { if (active) setError("Could not load website logins."); });
    return () => { active = false; };
  }, [botId]);

  async function remove(id: string) {
    setBusy(true);
    setError(undefined);
    try {
      await deleteWebsiteLogin(botId, id);
      setLogins((current) => current?.filter((entry) => entry.id !== id));
      setDeleting(undefined);
    } catch {
      setError("Could not delete the website login.");
    } finally {
      setBusy(false);
    }
  }

  return <section id="website-logins" aria-label="Website logins" className="grid gap-3 border-t border-border pt-4">
    <h3 className="font-medium">Website logins</h3>
    <p className="text-sm text-muted-foreground">Saving a login lets this bot fill its fields on the HTTPS origin you specify.</p>
    {error && <p role="alert" className="text-sm">{error}</p>}
    {!logins && !error && <p role="status" className="text-sm">Loading website logins…</p>}
    {logins && <ul className="grid gap-2">{logins.map((login) => <li key={login.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-3">
      <div className="min-w-0 flex-1 break-all text-sm"><p className="font-medium">{login.name}</p><p className="text-muted-foreground">{login.origin}</p></div>
      {deleting === login.id ? <>
        <Button size="sm" variant="destructive" disabled={busy} onClick={() => void remove(login.id)}>Confirm delete</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDeleting(undefined)}>Cancel</Button>
      </> : <>
        <Button size="sm" variant="outline" disabled={busy || editing !== undefined || deleting !== undefined} onClick={() => setEditing(login)}>Replace values</Button>
        <Button size="sm" variant="ghost" disabled={busy || editing !== undefined || deleting !== undefined} onClick={() => setDeleting(login.id)}>Delete</Button>
      </>}
    </li>)}</ul>}
    {editing ? <WebsiteLoginForm key={editing === "new" ? editing : editing.id} botId={botId} login={editing === "new" ? undefined : editing}
      onCancel={() => setEditing(undefined)} onUpdated={(login) => {
        setLogins((current) => withWebsiteLogin(current, login));
        setEditing(undefined);
      }} /> : logins && <div><Button variant="outline" disabled={busy || deleting !== undefined} onClick={() => setEditing("new")}>Add website login</Button></div>}
  </section>;
}

export function WebsiteLoginForm({ botId, login, onCancel, onUpdated }: {
  botId: string; login?: WebsiteLogin; onCancel(): void; onUpdated(login: WebsiteLogin): void;
}) {
  const [fields, setFields] = useState(() => (login?.fields ?? [{ label: "Username", hidden: false }, { label: "Password", hidden: true }])
    .map((field) => ({ ...field, key: crypto.randomUUID() })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const parsed = WebsiteLoginInputSchema.safeParse({
      name: login?.name ?? String(data.get("name") ?? "").trim(),
      origin: login?.origin ?? String(data.get("origin") ?? "").trim(),
      fields: fields.map(({ key, label, hidden }) => ({ label, hidden, value: data.get(key) })),
    });
    if (!parsed.success) {
      setError("Use an HTTPS origin, a lowercase login name, and distinct field labels with values.");
      return;
    }
    for (const { key } of fields) {
      const input = form.elements.namedItem(key);
      if (input instanceof HTMLInputElement) input.value = "";
    }
    setBusy(true);
    setError(undefined);
    try {
      onUpdated(await saveWebsiteLogin(botId, parsed.data, login?.id));
    } catch {
      setError("Could not save the website login. Enter the values to try again.");
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={(event) => void submit(event)} aria-label={login ? `Replace values for ${login.name}` : "New website login"} autoComplete="off" className="grid gap-3 rounded-lg border border-border p-3">
    {login ? <p className="text-sm font-medium">{login.name} · {login.origin}</p> : <div className="grid gap-2 sm:grid-cols-2">
      <label className="grid gap-1 text-sm">Login name<Input name="name" placeholder="example_login" required maxLength={64} disabled={busy} /></label>
      <label className="grid gap-1 text-sm">HTTPS origin<Input name="origin" type="url" placeholder="https://login.example.com" required maxLength={2048} disabled={busy} /></label>
    </div>}
    {fields.map((field) => <fieldset key={field.key} className="grid gap-2 rounded-md bg-muted/30 p-2" disabled={busy}>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">Field label<Input value={field.label} required maxLength={64}
          onChange={(event) => setFields(fields.map((entry) => entry.key === field.key ? { ...entry, label: event.currentTarget.value } : entry))} /></label>
        <label className="grid gap-1 text-sm">Value<Input name={field.key} type="password" required maxLength={1024} autoComplete="new-password" /></label>
      </div>
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={field.hidden}
          onChange={(event) => setFields(fields.map((entry) => entry.key === field.key ? { ...entry, hidden: event.currentTarget.checked } : entry))} />Fill only password inputs</label>
        <Button type="button" size="sm" variant="ghost" disabled={fields.length < 2} onClick={() => setFields(fields.filter(({ key }) => key !== field.key))}>Remove field</Button>
      </div>
    </fieldset>)}
    {error && <p role="alert" className="text-sm">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" disabled={busy || fields.length >= 8} onClick={() => setFields([...fields, { key: crypto.randomUUID(), label: "", hidden: true }])}>Add field</Button>
      <Button type="submit" disabled={busy}>Save login</Button><Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
    </div>
  </form>;
}
