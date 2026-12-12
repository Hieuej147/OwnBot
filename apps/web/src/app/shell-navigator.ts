import { chatPath, computerPanelOpen, readShellUrl, withComputerPanel } from "./routes";

export interface NavigatorLocation { pathname: string; search: string; key: string; state: unknown }
/** A URL to go to in place of the current entry. */
export type NavigateFn = (to: string, options: { replace: boolean; state: unknown }) => void;

/**
 * Remembers the URL a chat page last saw or wrote, so asynchronous callbacks build the next URL
 * from it. Once the owning page is detached (unmounted), its callbacks may no longer navigate.
 */
export class ShellNavigator {
  private current: NavigatorLocation;
  private attached = true;
  /**
   * `browserPath` is the address bar's path. The router commits a page change inside a transition,
   * so until the next page has rendered, this page stays mounted and still sees its old location.
   */
  constructor(location: NavigatorLocation, private readonly navigate: NavigateFn, private readonly browserPath: () => string) { this.current = location; }
  observe(location: NavigatorLocation): void {
    if (location.key !== this.current.key) this.current = location;
  }
  attach(): void { this.attached = true; }
  detach(): void { this.attached = false; }
  /** A new chat got its stored thread: its URL becomes the thread's, in place (no new history entry). */
  writeThread(threadId: string): void {
    // Only a new chat still on screen takes the id: a late callback must not rewrite another chat or page.
    if (!this.attached) return;
    if (readShellUrl(this.current.pathname, this.current.search).chat?.kind !== "new" || readShellUrl(this.browserPath(), "").chat?.kind !== "new") return;
    const next = chatPath(threadId);
    const to = computerPanelOpen(this.current.search) ? withComputerPanel(next) : next;
    this.current = { ...this.current, pathname: next, search: to.slice(next.length) };
    this.navigate(to, { replace: true, state: this.current.state });
  }
}
