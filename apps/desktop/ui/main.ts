interface DesktopDetails {
  serverOrigin: string | null;
  sessionStatus: string;
  phase: "signIn" | "waiting" | "working" | "open" | "signedOut" | "retry";
  version: string;
  updateChecks: boolean;
  updateStatus: string;
  update: { tag: string; url: string } | null;
}

declare global {
  interface Window {
    __TAURI__: {
      core: {
        invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
      };
    };
  }
}

const { invoke } = window.__TAURI__.core;
const choose = document.querySelector<HTMLElement>("#choose")!;
const session = document.querySelector<HTMLElement>("#session")!;
const address = document.querySelector<HTMLInputElement>("#address")!;
const form = document.querySelector<HTMLFormElement>("#server-form")!;
const check = document.querySelector<HTMLButtonElement>("#check")!;
const open = document.querySelector<HTMLButtonElement>("#open")!;
const signIn = document.querySelector<HTMLButtonElement>("#sign-in")!;
const cancel = document.querySelector<HTMLButtonElement>("#cancel")!;
const checks = document.querySelector<HTMLInputElement>("#update-checks")!;
const connection = document.querySelector<HTMLElement>("#connection-status")!;
const updateStatus = document.querySelector<HTMLElement>("#update-status")!;
const release = document.querySelector<HTMLAnchorElement>("#release")!;
const error = document.querySelector<HTMLElement>("#error")!;

let saving = false;
let changingUpdates = false;

function message(failure: unknown): string {
  return typeof failure === "string" ? failure : "OwnBot could not complete the request.";
}

function showError(failure?: unknown) {
  error.textContent = failure === undefined ? "" : message(failure);
  error.hidden = failure === undefined;
}

async function refresh() {
  const details = await invoke<DesktopDetails>("desktop_details");
  choose.hidden = Boolean(details.serverOrigin);
  session.hidden = !details.serverOrigin;
  document.querySelector("#server")!.textContent = details.serverOrigin ?? "";
  const status = document.querySelector("#session-status")!;
  if (status.textContent !== details.sessionStatus) status.textContent = details.sessionStatus;
  document.querySelector("#session-heading")!.textContent =
    details.phase === "signedOut" ? "Signed out" : details.phase === "open" ? "OwnBot session" : "Sign in";
  signIn.hidden = !["signIn", "retry", "signedOut"].includes(details.phase);
  cancel.hidden = details.phase !== "waiting";
  open.hidden = details.phase !== "open";
  document.querySelector("#version")!.textContent = `Version ${details.version}`;
  if (!changingUpdates) {
    checks.checked = details.updateChecks;
    checks.disabled = false;
  }
  const notice = details.update ? "A desktop update is available." : details.updateStatus;
  if (updateStatus.textContent !== notice) updateStatus.textContent = notice;
  release.hidden = !details.update;
  if (details.update) {
    release.href = details.update.url;
    release.textContent = `View ${details.update.tag} on GitHub`;
  } else {
    release.removeAttribute("href");
  }
}

async function connect(command: "check_server" | "save_server") {
  if (saving || !form.reportValidity()) return;
  saving = true;
  showError();
  const input = address.value.trim();
  for (const button of form.querySelectorAll("button")) button.disabled = true;
  address.disabled = true;
  connection.textContent = command === "check_server" ? "Checking connection…" : "Checking and saving the server…";
  try {
    if (command === "check_server") {
      address.value = await invoke<string>(command, { address: input });
      connection.textContent = "OwnBot is reachable.";
    } else {
      await invoke(command, { address: input });
      await refresh();
    }
  } catch (failure) {
    connection.textContent = message(failure);
  } finally {
    address.disabled = false;
    for (const button of form.querySelectorAll("button")) button.disabled = false;
    saving = false;
  }
}

address.addEventListener("input", () => { connection.textContent = ""; });
check.addEventListener("click", () => { void connect("check_server"); });
form.addEventListener("submit", (event) => {
  event.preventDefault();
  void connect("save_server");
});
open.addEventListener("click", () => {
  showError();
  void invoke("open_server").catch(showError);
});
signIn.addEventListener("click", () => {
  showError();
  void invoke("start_sign_in").then(refresh).catch(showError);
});
cancel.addEventListener("click", () => {
  showError();
  void invoke("cancel_sign_in").then(refresh).catch(showError);
});
checks.addEventListener("change", async () => {
  changingUpdates = true;
  checks.disabled = true;
  showError();
  try {
    await invoke("set_update_checks", { enabled: checks.checked });
  } catch (failure) {
    showError(failure);
  } finally {
    changingUpdates = false;
    await refresh().catch(showError);
  }
});

void refresh().catch(showError);
window.setInterval(() => { void refresh().catch(showError); }, 1500);

export {};
