import { useState } from "react";
import { IconChevronLeft } from "@tabler/icons-react";
import { CLI_APPROVAL_LIMIT, KUBERNETES_CLI_SIGNIN_UNAVAILABLE, DEFAULT_PROVIDER_NATIVE_TOOL_MODE, NATIVE_TOOL_APPROVAL_NOTICE, OWNBOT_ONLY_UNAVAILABLE_NOTICE, PROVIDER_NAMES, PROVIDER_NATIVE_APPROVALS, supportsOwnBotOnly, type ProviderCommand, type ProviderId, type ProviderNativeToolMode, type ProviderSetting } from "@ownbot/contracts";
import { Link } from "react-router-dom";
import { providerAnchor, settingsPath } from "../../app/routes";
import { isConnected, providerStatus } from "@ownbot/client-core";
import { useProviderCommand, useProviderNativeTools } from "../../lib/providers/queries";
import { Button } from "../ui/button";
import { Select } from "../ui/select";
import { Switch } from "../ui/switch";
import { Badge, SettingsGroup, SettingsRow } from "../ui/settings-rows";
import { PlanLimitBars } from "./plan-limit-bars";
import { ProviderApiKey, ProviderConnection } from "./provider-connection";
import { ProviderMark } from "./provider-mark";
import { ProviderModelList } from "./provider-model-list";

const commandErrors: Record<ProviderCommand["action"], string> = {
  install: "Could not install the runtime.",
  update: "Could not update the runtime.",
  rollback: "Could not roll back the runtime.",
  skip: "Could not skip this version.",
  check: "Could not start an update check.",
  refresh_models: "Could not refresh models.",
  connect: "Could not start sign-in.",
  answer: "Could not submit the sign-in code.",
  key: "Could not save the API key.",
  disconnect: "Could not end the connection.",
};

const stageLabels: Record<NonNullable<ProviderSetting["installTask"]>["stage"], string> = {
  download: "Download", verify: "Checksum verification", install: "Offline installation", version: "Version probe",
  isolation: "Configuration isolation probe", initialize: "Protocol initialization", session: "Session handshake",
  activate: "Activation", interrupted: "Supervisor restarted during installation",
};

function checkAge(checkedAt: number) {
  const minutes = Math.max(0, Math.floor((Date.now() - checkedAt) / 60_000));
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago`
    : minutes < 1440 ? `${Math.floor(minutes / 60)} hr ago` : `${Math.floor(minutes / 1440)} days ago`;
}

function ProviderRuntime({ setting, pendingAction, onCommand, owner, checksEnabled }: {
  setting: ProviderSetting;
  pendingAction: ProviderCommand["action"] | undefined;
  onCommand: (command: ProviderCommand) => void;
  owner: boolean;
  checksEnabled?: boolean | undefined;
}) {
  const [selectedVersion, setSelectedVersion] = useState("");
  const { id, status, version, versions, updateVersion, update, previousVersion, installTask } = setting;
  const working = installTask && !installTask.failed;
  const pending = pendingAction !== undefined || working;
  const canChange = owner && status !== "connecting";
  const installVersion = versions.find((candidate) => candidate === selectedVersion) ?? versions[0];
  const notes = update?.notesUrl && (updateVersion || (!version && installVersion === versions[0])) ? update : undefined;
  return (
    <SettingsGroup title="Runtime">
      {status === "not_installed" ? (
        <SettingsRow label="Runtime not installed" control={canChange && installVersion && <>
          <Select aria-label={`${PROVIDER_NAMES[id]} version`} value={installVersion} disabled={pending}
            onChange={(event) => setSelectedVersion(event.target.value)}>
            {versions.map((candidate) => <option key={candidate} value={candidate}>v{candidate}</option>)}
          </Select>
          <Button size="sm" disabled={pending} onClick={() => onCommand({ action: "install", version: installVersion })}>
            {pendingAction === "install" ? "Installing…" : "Install"}
          </Button>
        </>} />
      ) : version && (
        <SettingsRow label={<>
          <span className="font-medium">Installed version</span>
          <span className="block text-muted-foreground tabular-nums">v{version}</span>
          {updateVersion && <span className="block text-muted-foreground">Update available · v{updateVersion}</span>}
        </>} control={canChange && updateVersion && (
          <Button size="sm" disabled={pending} onClick={() => onCommand({ action: "update", version: updateVersion })}>
            {pendingAction === "update" ? "Updating…" : "Update"}
          </Button>
        )} />
      )}
      {(update || previousVersion || installTask) && <SettingsRow label={<>
        {notes && <div className="flex flex-wrap gap-x-2 text-muted-foreground">
          {notes.publishedAt
            ? <time dateTime={notes.publishedAt}>{new Date(notes.publishedAt).toLocaleDateString()}</time>
            : <span>Publish date unavailable</span>}
          <a className="underline underline-offset-2" href={notes.notesUrl} target="_blank" rel="noreferrer">
            {notes.notesUrl?.startsWith("https://github.com/") ? "Release notes" : "Publisher manifest"}
          </a>
        </div>}
        {update?.reason && <p className="text-muted-foreground">{update.reason}</p>}
        {update?.unverified && <p className="text-muted-foreground">The publisher did not provide verifiable downloads for both architectures.</p>}
        {update?.checking && <p role="status">Checking for updates…</p>}
        {update?.failed && <p role="status">Update check failed. {update.checkedAt === undefined
          ? "No successful check yet." : `Last successful check ${checkAge(update.checkedAt)}.`}</p>}
        {update?.checkedAt !== undefined && !update.failed && <p className="text-muted-foreground">Checked {checkAge(update.checkedAt)}.</p>}
        {working && <p role="status">{stageLabels[installTask.stage]}…</p>}
        {installTask?.failed && <p role="alert" className="text-destructive">
          {installTask.stage === "interrupted" ? stageLabels.interrupted : `${stageLabels[installTask.stage]} failed.`}
        </p>}
      </>} control={canChange && <div className="flex flex-wrap gap-2">
        {checksEnabled && update && !update.reason && <Button size="sm" variant="outline" disabled={pending || update.checking}
          onClick={() => onCommand({ action: "check" })}>Check for updates</Button>}
        {previousVersion && <Button size="sm" variant="outline" disabled={pending}
          onClick={() => onCommand({ action: "rollback", version: previousVersion })}>Roll back to v{previousVersion}</Button>}
        {updateVersion && <Button size="sm" variant="outline" disabled={pending}
          onClick={() => onCommand({ action: "skip", version: updateVersion })}>Skip this version</Button>}
      </div>} />}
    </SettingsGroup>
  );
}

function ProviderNativeTools({ id, mode }: { id: ProviderId; mode: ProviderNativeToolMode }) {
  const preference = useProviderNativeTools(id);
  return <SettingsGroup label="Provider tools">
    <SettingsRow label="Native tools for members" control={
      <Switch label="Native tools for members" checked={mode === "native_on"} disabled={preference.isPending}
        onChange={(checked) => preference.mutate(checked ? "native_on" : "ownbot_only")} />
    }>
      <div className="text-sm text-muted-foreground">{NATIVE_TOOL_APPROVAL_NOTICE}</div>
      {!supportsOwnBotOnly(id) && <div className="text-sm text-muted-foreground">{OWNBOT_ONLY_UNAVAILABLE_NOTICE}</div>}
      {preference.isError && <p role="alert" className="text-sm text-destructive">Could not save the native tool preference.</p>}
    </SettingsRow>
  </SettingsGroup>;
}

export function ProviderDetails({ setting, owner, checksEnabled, nativeTools }: {
  setting: ProviderSetting;
  owner: boolean;
  checksEnabled?: boolean | undefined;
  nativeTools?: ProviderNativeToolMode | undefined;
}) {
  const { id, status, usage, acceptsKey, signInOptional, installTask } = setting;
  const name = PROVIDER_NAMES[id];
  const { mutateAsync, reset } = useProviderCommand(id);
  const [error, setError] = useState<string>();
  const [pendingAction, setPendingAction] = useState<ProviderCommand["action"]>();
  const pending = pendingAction !== undefined || Boolean(installTask && !installTask.failed);
  const installed = status !== "not_installed";
  const ready = status === "ready";

  async function act(command: ProviderCommand) {
    setError(undefined);
    setPendingAction(command.action);
    try {
      const result = await mutateAsync(command);
      if ((command.action === "install" || command.action === "update") && result.version !== command.version && !result.installTask?.failed) {
        setError(commandErrors[command.action]);
      }
    } catch {
      setError(commandErrors[command.action]);
    } finally {
      setPendingAction(undefined);
      reset();
    }
  }
  const onCommand = (command: ProviderCommand) => { void act(command); };

  return (
    <section id={providerAnchor(id)} tabIndex={-1} aria-labelledby="provider-detail-name" className="grid scroll-mt-4 gap-5">
      <Link to={settingsPath("providers")} className="flex w-fit items-center gap-1 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
        <IconChevronLeft aria-hidden="true" className="size-4" /> All providers
      </Link>
      <div className="flex flex-wrap items-center gap-3">
        <span className="grid size-10 place-items-center rounded-lg bg-muted"><ProviderMark id={id} /></span>
        <h2 id="provider-detail-name" className="text-lg font-semibold">{name}</h2>
        <Badge>{providerStatus(setting)}</Badge>
      </div>
      {owner && <ProviderNativeTools id={id} mode={nativeTools ?? DEFAULT_PROVIDER_NATIVE_TOOL_MODE} />}
      {PROVIDER_NATIVE_APPROVALS[id] !== "enforced" && <p className="text-sm text-muted-foreground">{CLI_APPROVAL_LIMIT}</p>}
      {setting.gatewaySignIn && <Link to={settingsPath("workspace-providers")} className="w-fit text-sm underline underline-offset-4">
        Manage gateway sign-in
      </Link>}
      {setting.signInUnavailableReason ? <p className="text-sm text-muted-foreground">{KUBERNETES_CLI_SIGNIN_UNAVAILABLE}</p>
        : installed && status !== "unavailable" && <ProviderConnection setting={setting} pending={pending} onCommand={onCommand} />}
      {acceptsKey && (status === "signed_out" || (ready && (signInOptional || (owner && (id === "copilot" || id === "antigravity"))))) && (
        <ProviderApiKey setting={setting} pending={pending} onCommand={onCommand} />
      )}
      {(status === "not_installed" || setting.version) && <ProviderRuntime setting={setting} pendingAction={pendingAction} onCommand={onCommand} owner={owner} checksEnabled={checksEnabled} />}
      {isConnected(setting) && usage?.length ? (
        <SettingsGroup title="Plan limits"><div className="px-4 py-3"><PlanLimitBars windows={usage} /></div></SettingsGroup>
      ) : null}
      {(ready || setting.gatewaySignIn?.state === "ready") && <ProviderModelList id={id} paused={pending && pendingAction !== "refresh_models"}
        refreshing={pendingAction === "refresh_models"} onRefresh={owner && ready && setting.gatewaySignIn?.state !== "ready" ? () => onCommand({ action: "refresh_models" }) : undefined} />}
      {pending && <p role="status" className="text-sm text-muted-foreground">Applying changes to {name}…</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </section>
  );
}
