import { configureApiClient } from "../../../api/client.ts";
import { JSDOM } from "jsdom";
import { type ComponentType, type ReactElement, act, createElement } from "react";

/** A real DOM for form tests, set up before react-dom loads (it looks for `window` once, on load). */
const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
configureApiClient({ origin: dom.window.location.origin });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  // Base UI positions popups with floating-ui, which checks nodes against these constructors.
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// Browsers have the Web Animations API; jsdom does not, and Base UI scroll areas query it.
if (!("getAnimations" in dom.window.Element.prototype)) Object.defineProperty(dom.window.Element.prototype, "getAnimations", { value: () => [], configurable: true });
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });

const { createRoot } = await import("react-dom/client");

/**
 * Runs `work`, then lets every promise it started settle: one task runs only once the microtask queue
 * is empty. So the fakes in these tests must answer in microtasks alone (no real Response, whose body
 * takes tasks), which makes this a barrier and not a wait for time to pass.
 */
export async function settled(work: () => void): Promise<void> {
  await act(async () => {
    work();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export interface Mounted {
  container: HTMLElement;
  rerender(element: ReactElement): Promise<void>;
  unmount(): void;
}

export async function mount(element: ReactElement): Promise<Mounted> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await settled(() => root.render(element));
  return {
    container,
    rerender: (next) => settled(() => root.render(next)),
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

/** mount() for callers outside the web package, which cannot import react themselves. */
export async function mountComponent<P extends object>(component: ComponentType<P>, props: P): Promise<Mounted> {
  // Forms that read server data (the provider model list) need a query client; a failed read is final.
  // Loaded here, not at the top: tests that configure react-query's managers do it before any import.
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return mount(createElement(QueryClientProvider, { client }, createElement(component, props)));
}

/** The form control a label names, as a screen reader would find it. */
export function field<T extends HTMLElement = HTMLInputElement>(container: HTMLElement, label: string): T {
  const found = [...container.querySelectorAll("label")].find((candidate) => candidate.textContent?.trim() === label);
  const control = found?.htmlFor ? container.querySelector<T>(`[id="${found.htmlFor}"]`) : found?.querySelector<T>("input");
  if (!control) throw new Error(`no field labelled ${label}`);
  return control;
}

export function button(container: HTMLElement, name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent?.trim()) === name);
  if (!found) throw new Error(`no button named ${name}`);
  return found;
}

/** Types into a controlled input the way a browser does: through the native setter, then an input event. */
export async function type(control: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
  const prototype = control.tagName === "SELECT" ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!;
  await settled(() => {
    setter.call(control, value);
    control.dispatchEvent(new dom.window.Event(control.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}

export async function click(element: HTMLElement): Promise<void> {
  await settled(() => element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })));
}

/** Submits the first form as its submit button would; `required` is the browser's check, not checked here. */
export async function submit(container: HTMLElement): Promise<void> {
  await settled(() => container.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
}

export const alerts = (container: HTMLElement): string[] => [...container.querySelectorAll('[role="alert"]')].map((node) => node.textContent ?? "");
