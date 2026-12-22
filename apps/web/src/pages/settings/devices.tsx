import { useUserComputers } from "../../lib/auth/user-computers";
import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { usePageSidebar } from "../../app/use-page-sidebar";
import PageShell from "../../components/layout/page-shell";
import { Button } from "../../components/ui/button";
import { ConfirmDialog } from "../../components/ui/confirm-dialog";
import { Input } from "../../components/ui/input";
import { createDevice, revokeDevice, useDevices } from "../../lib/auth/devices";
import { getAuthConfig, useMe } from "../../lib/auth/queries";

function DeviceDate({ value }: { value?: string | null }) {
  return value ? <time dateTime={value}>{new Date(value).toLocaleString()}</time> : <>Never</>;
}

function DeviceKeys({ userId }: { userId: string }) {
  const { devices, refresh } = useDevices(userId);
  const [name, setName] = useState("");
  const [key, setKey] = useState<string>();
  const [copyStatus, setCopyStatus] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState(false);
  const [selected, setSelected] = useState<{ id: string; name: string | null }>();
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating || key || !name.trim()) return;
    setCreating(true);
    setCreateError(false);
    try {
      const issued = await createDevice(name);
      setKey(issued.key);
      setName("");
      void refresh();
    } catch {
      setCreateError(true);
    } finally {
      setCreating(false);
    }
  }

  async function copy() {
    if (!key) return;
    try {
      await navigator.clipboard.writeText(key);
      setCopyStatus("Device key copied.");
    } catch {
      setCopyStatus("Could not copy. Select the device key and copy it manually.");
    }
  }

  async function revoke() {
    if (!selected || revoking) return;
    setRevoking(true);
    setRevokeError(null);
    try {
      await revokeDevice(selected.id);
      setSelected(undefined);
      void refresh();
    } catch {
      setRevokeError("Could not revoke this device. Try again.");
    } finally {
      setRevoking(false);
    }
  }

  return <div className="grid gap-6">
    {key ? <section aria-label="New device key" className="grid gap-2 rounded-xl border border-border p-4">
      <p className="text-sm">Copy this key into the OwnBot app. It’s shown only once.</p>
      <Input aria-label="New device key" readOnly value={key} autoComplete="off" spellCheck={false} className="font-mono" />
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void copy()}>Copy key</Button>
        <Button variant="outline" onClick={() => { setKey(undefined); setCopyStatus(""); }}>Done</Button>
      </div>
      {copyStatus && <p role="status" className="text-sm">{copyStatus}</p>}
    </section> : <form className="grid gap-2" onSubmit={(event) => void create(event)}>
      <label htmlFor="device-name" className="text-sm font-medium">Device name</label>
      <div className="flex flex-wrap gap-2">
        <Input id="device-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required className="min-w-48 flex-1" />
        <Button type="submit" disabled={creating || !name.trim()}>Create device key</Button>
      </div>
      {createError && <p role="alert" className="text-sm">Could not create a device key. Try again from your signed-in browser.</p>}
    </form>}
    {devices.isPending && <p role="status">Loading devices…</p>}
    {devices.isError && <p role="alert">Could not load devices.</p>}
    {devices.data?.length === 0 && <p className="text-sm text-muted-foreground">No active devices.</p>}
    {!!devices.data?.length && <ul aria-label="Active devices" className="grid divide-y divide-border">
      {devices.data.map((device) => <li key={device.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
        <div className="min-w-0">
          <p className="break-words font-medium">{device.name ?? "Device"}</p>
          <dl className="mt-1 flex flex-wrap gap-x-4 text-sm text-muted-foreground">
            <div><dt className="inline">Created </dt><dd className="inline"><DeviceDate value={device.createdAt} /></dd></div>
            <div><dt className="inline">Last used </dt><dd className="inline"><DeviceDate value={device.lastUsedAt} /></dd></div>
          </dl>
        </div>
        <Button variant="outline" aria-label={`Revoke ${device.name ?? "device"}`} onClick={() => { setRevokeError(null); setSelected(device); }}>Revoke</Button>
      </li>)}
    </ul>}
    {selected && <ConfirmDialog title={`Revoke ${selected.name ?? "device"}?`}
      description="This device will lose access to OwnBot." confirmLabel="Revoke device" busy={revoking} error={revokeError}
      onConfirm={() => void revoke()} onCancel={() => setSelected(undefined)} />}
  </div>;
}

function UserComputers({ userId }: { userId: string }) {
  const { computers, remove } = useUserComputers(userId);
  const [selected, setSelected] = useState<{ id: string; name: string }>();

  return <section aria-labelledby="your-computers" className="mt-6 grid gap-3">
    <h2 id="your-computers" className="font-semibold">Your computers</h2>
    {computers.isPending && <p role="status">Loading computers…</p>}
    {computers.isError && <p role="alert">Could not load computers.</p>}
    {computers.data?.length === 0 && <p className="text-sm text-muted-foreground">No computers linked.</p>}
    {!!computers.data?.length && <ul aria-label="Your computers" className="grid divide-y divide-border">
      {computers.data.map((computer) => <li key={computer.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
        <div className="min-w-0">
          <p className="break-words font-medium">{computer.name}</p>
          <p className="text-sm text-muted-foreground">{computer.platform} · {computer.appVersion} · {computer.connected ? "Connected" : "Offline"}</p>
          <p className="text-sm text-muted-foreground">Last connected <DeviceDate value={computer.lastConnectedAt} /></p>
        </div>
        <Button variant="outline" aria-label={`Remove ${computer.name}`} onClick={() => { remove.reset(); setSelected(computer); }}>
          Remove
        </Button>
      </li>)}
    </ul>}
    {selected && <ConfirmDialog title={`Remove ${selected.name}?`}
      description="This closes the computer connection and signs this desktop device out."
      confirmLabel="Remove computer" busy={remove.isPending}
      error={remove.isError ? "Could not remove this computer. Try again." : null}
      onConfirm={() => remove.mutate(selected.id, { onSuccess: () => setSelected(undefined) })}
      onCancel={() => setSelected(undefined)} />}
  </section>;
}

export default function DevicesPage() {
  const { openSidebar } = usePageSidebar();
  const { data: user } = useMe();
  const config = useQuery({ queryKey: queryKeys.authConfig, queryFn: getAuthConfig });
  return <PageShell title="Devices" description="Manage device keys for your OwnBot account." onOpenSidebar={openSidebar}>
    {config.isPending && <p role="status">Loading devices…</p>}
    {config.isError && <p role="alert">Could not load device settings.</p>}
    {config.data?.mode === "single_user" && <p className="text-sm">Device keys require provider sign-in on this host.</p>}
    {config.data?.mode === "providers" && user && <div key={user.id}>
      <DeviceKeys userId={user.id} />
      <UserComputers userId={user.id} />
    </div>}
  </PageShell>;
}
