import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
// @ts-expect-error The page helpers are plain browser modules without types.
import * as clipboard from "../desktop/clipboard-bridge.js";
// @ts-expect-error The page helpers are plain browser modules without types.
import * as touch from "../desktop/mobile-keyboard.js";

const CONTROLS = ["mobile-paste", "mobile-keyboard", "mobile-trackpad", "mobile-key-bar"];

class Element extends EventTarget {
  hidden = true;
  value = "";
  style = { setProperty() {}, removeProperty() {} };
  classList = { add() {}, remove() {}, toggle() {} };
  setAttribute() {}
  removeAttribute() {}
  hasAttribute() { return false; }
  querySelector() { return null; }
  blur() {}
}

/** Runs the page's own module with a fake screen connection on a touch phone. */
async function openPage(search: string) {
  const html = await readFile(new URL("../desktop/embed.html", import.meta.url), "utf8");
  const body = /<script type="module">([\s\S]*?)<\/script>/.exec(html)![1]!.replace(/^\s*import [\s\S]*? from "[^"]+";$/gm, "");
  const elements = new Map<string, Element>();
  const getElementById = (id: string) => elements.get(id) ?? elements.set(id, new Element()).get(id)!;
  const page = Object.assign(new EventTarget(), {
    location: { hash: "", pathname: "/screen/token/embed.html", protocol: "https:", host: "host.example" },
    parent: { postMessage() {} },
  });
  const document = { documentElement: new Element(), getElementById, location: { href: `https://host.example/embed.html${search}` }, defaultView: page };
  let rfb!: EventTarget & { viewOnly: boolean };
  class RFB extends EventTarget { viewOnly = false; constructor() { super(); rfb = this; } sendKey() {} }
  class Keyboard { grab() {} ungrab() {} }
  const scope = {
    ...clipboard, ...touch, isTouchBrowser: () => true, attachHostClipboardPaste() {}, attachRemoteClipboardCopy() {},
    attachMobileKeyboard: (screen: object, options: object) => touch.attachMobileKeyboard(screen, { ...options, documentTarget: document }),
    attachMobileTrackpad: (screen: object, options: object) => touch.attachMobileTrackpad(screen, { ...options, documentTarget: document }),
    RFB, Keyboard, KeyTable: { XK_BackSpace: 0xff08 }, keysyms: { lookup: () => 0 }, window: page, document,
  };
  new Function(...Object.keys(scope), body)(...Object.values(scope));
  return {
    viewOnly: () => rfb.viewOnly,
    shown: () => CONTROLS.filter((id) => !getElementById(id).hidden),
    allowInput: (on: boolean) => page.dispatchEvent(Object.assign(new Event("message"), { source: page.parent, data: { ownbotScreenInput: on } })),
  };
}

test("a phone gets the keyboard, paste and trackpad buttons only while it has control", async () => {
  const page = await openPage("");
  expect([page.viewOnly(), page.shown()]).toEqual([true, []]);
  for (let turn = 0; turn < 2; turn++) {
    page.allowInput(true);
    expect([page.viewOnly(), page.shown()]).toEqual([false, CONTROLS]);
    page.allowInput(false);
    expect([page.viewOnly(), page.shown()]).toEqual([true, []]);
  }
});

test("a view-only screen never accepts input", async () => {
  const page = await openPage("?view_only=1");
  page.allowInput(true);
  expect([page.viewOnly(), page.shown()]).toEqual([true, []]);
});
