export type Phase =
  | "signIn" | "waiting" | "working" | "paired" | "loading" | "ready"
  | "open" | "signedOut" | "failed" | "offline" | "updateRequired" | "switching";

export interface DesktopDetails {
  serverOrigin: string | null;
  sessionStatus: string;
  phase: Phase;
  about: boolean;
  visible: boolean;
  version: string;
  updateChecks: boolean;
  updateStatus: string;
  update: { tag: string; url: string } | null;
}

export interface DesktopBridge {
  details(): Promise<DesktopDetails>;
  subscribe(change: () => void): Promise<() => void>;
  checkServer(address: string): Promise<string>;
  saveServer(address: string): Promise<void>;
  openServer(): Promise<void>;
  startSignIn(): Promise<void>;
  cancelSignIn(): Promise<void>;
  retryLoad(automatic: boolean): Promise<void>;
  changeServer(): Promise<void>;
  closeAbout(): Promise<void>;
  openRelease(): Promise<void>;
  setUpdateChecks(enabled: boolean): Promise<void>;
}

declare global {
  interface Window {
    __TAURI__: {
      core: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> };
      event: { listen(event: string, handler: () => void): Promise<() => void> };
    };
  }
}

export function tauriBridge(): DesktopBridge {
  const { core, event } = window.__TAURI__;
  return {
    details: () => core.invoke("desktop_details"),
    subscribe: (change) => event.listen("desktop-state", change),
    checkServer: (address) => core.invoke("check_server", { address }),
    saveServer: (address) => core.invoke("save_server", { address }),
    openServer: () => core.invoke("open_server"),
    startSignIn: () => core.invoke("start_sign_in"),
    cancelSignIn: () => core.invoke("cancel_sign_in"),
    retryLoad: (automatic) => core.invoke("retry_load", { automatic }),
    changeServer: () => core.invoke("change_server"),
    closeAbout: () => core.invoke("close_about"),
    openRelease: () => core.invoke("open_release"),
    setUpdateChecks: (enabled) => core.invoke("set_update_checks", { enabled }),
  };
}
