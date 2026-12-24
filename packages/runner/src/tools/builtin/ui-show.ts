import { providerMcpToolSchema } from "@ownbot/adapters";
import { HTML_RENDER_TOOL, HtmlRenderInputSchema, UI_CLOSE_TOOL, UI_SHOW_TOOL, UI_UPDATE_TOOL, UiCloseInputSchema, UiShowHelpSchema, UiShowInputSchema, UiUpdateInputSchema } from "@ownbot/contracts";
import { z } from "zod";
import { defineTool } from "../define-tool.ts";
import { ToolRefusedError } from "../types.ts";

export const uiShow = {
  ...defineTool({
    surfaces: ["chat", "routine", "group"],
    area: "ui",
    name: UI_SHOW_TOOL,
    description: 'Show data to read or compare: a sortable comparison, chart (including combo), stats with trends, itinerary, or composed visual. Use html_render instead to explain how something works. Mix catalog layouts, alerts, steps, collapsibles, code and sandboxed Custom HTML blocks. Button events submit bound form values. Local Button functions and computed values update on the device. Custom clicks can suggest an editable chat draft with ownbot.suggestReply(text). Call with {"help":true} for fields and examples.',
    // The governed execution checks the strict schema and returns bounded repair feedback.
    inputSchema: z.unknown(),
    intent: "read",
    describe: () => ({}),
    async execute(input, permit, context) {
      context.redeem(permit);
      if (!context.showUi) throw new ToolRefusedError("Rich UI is unavailable in this run.");
      return context.showUi(input);
    },
  }),
  // The visual still has a durable result and an exact argument fingerprint.
  recordsEffect: true,
  jsonSchema: providerMcpToolSchema(z.union([UiShowHelpSchema, UiShowInputSchema])),
};

export const htmlRender = {
  ...defineTool({
    surfaces: ["chat", "routine", "group"],
    area: "ui",
    name: HTML_RENDER_TOOL,
    description: 'Show an HTML page with a title and plain-text summary. Use it to explain how systems, flows, and algorithms work with an SVG diagram, animation, or small simulation instead of ASCII art, and for calculators, quizzes, and custom layouts. For an explanation in several parts, show a small diagram for each part and place it after the text of that part with a [[visual:<surfaceId>]] line. Use ui_show instead for tables, charts, and metrics. Pages inherit the live chat theme. In a click handler, ownbot.suggestReply(text) fills an empty composer with up to 2000 characters for the person to review and send. Use replace: {surfaceId, expectedRevision} to replace a page in this thread. Use artifact:<artifactId> in image, video, audio or source src attributes, or video posters, for available files attached to this thread (10 files, 25 MiB total). Remote files in pages enables HTTPS images, media, fonts, styles and scripts. Iframe embeds and network fetches are blocked.',
    inputSchema: z.unknown(),
    intent: "read",
    describe: () => ({}),
    async execute(input, permit, context) {
      context.redeem(permit);
      if (!context.renderHtml) throw new ToolRefusedError("Rich UI is unavailable in this run.");
      return context.renderHtml(input);
    },
  }),
  recordsEffect: true,
  jsonSchema: providerMcpToolSchema(HtmlRenderInputSchema),
};

export const uiUpdate = {
  ...defineTool({
    surfaces: ["chat", "routine", "group"],
    area: "ui",
    name: UI_UPDATE_TOOL,
    description: "Update an open visual using its surfaceId and expectedRevision. Replace components or data, set or remove components by ID with componentUpdates, or set, append, or remove values at absolute JSON Pointers with dataUpdates. Use ui_show help for examples.",
    inputSchema: z.unknown(),
    intent: "read",
    describe: () => ({}),
    async execute(input, permit, context) {
      context.redeem(permit);
      if (!context.updateUi) throw new ToolRefusedError("Rich UI is unavailable in this run.");
      return context.updateUi(input);
    },
  }),
  recordsEffect: true,
  jsonSchema: providerMcpToolSchema(UiUpdateInputSchema),
};

export const uiClose = {
  ...defineTool({
    surfaces: ["chat", "routine", "group"],
    area: "ui",
    name: UI_CLOSE_TOOL,
    description: "Close an open visual in this thread using its surfaceId and expectedRevision. Its summary stays in the conversation.",
    inputSchema: z.unknown(),
    intent: "read",
    describe: () => ({}),
    async execute(input, permit, context) {
      context.redeem(permit);
      if (!context.closeUi) throw new ToolRefusedError("Rich UI is unavailable in this run.");
      return context.closeUi(input);
    },
  }),
  recordsEffect: true,
  jsonSchema: providerMcpToolSchema(UiCloseInputSchema),
};
