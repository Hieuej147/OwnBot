import { nextTableSort, type TableSort } from "@ownbot/client-core";
import { memo, useId, useMemo, useState } from "react";
import { EnrichedMarkdownText, type MarkdownRenderers } from "react-native-enriched-markdown";
import { Text } from "../shared/text";
import { useTheme } from "../../lib/appearance/theme";
import { markdownStyle } from "../../lib/content/markdown-style";
import { mobileMarkdownTables } from "../../lib/content/markdown-tables";
import { CodeBlock, openHttp } from "./primitives";

const resolveImageSource = () => ({ uri: "" });
const flags = { latexMath: false };
const streamingConfig = { tableMode: "progressive", codeBlockMode: "progressive", mediaMode: "hidden" } as const;

function ImageAlt({ altText }: { altText: string }) {
  return <Text selectable className="text-muted-foreground">{altText}</Text>;
}

const renderers: MarkdownRenderers = {
  code: ({ code, language, isComplete }) => <CodeBlock code={code} language={language} complete={isComplete} />,
  image: ({ altText }) => <ImageAlt altText={altText} />,
};

export const BotMarkdown = memo(function BotMarkdown({
  text, copyMessage, menuLabel = "Copy message", animate = false, streaming = false,
}: {
  text: string; copyMessage: () => void; menuLabel?: string; animate?: boolean; streaming?: boolean;
}) {
  const theme = useTheme();
  const style = useMemo(() => markdownStyle(theme), [theme]);
  const menu = useMemo(() => [{ text: menuLabel, onPress: copyMessage }], [copyMessage, menuLabel]);
  const id = useId();
  const [sorts, setSorts] = useState<ReadonlyMap<number, TableSort>>(new Map());
  const tables = useMemo(() => streaming ? undefined : mobileMarkdownTables(text, `ownbot-sort-${id}`, sorts),
    [text, streaming, id, sorts]);
  return <EnrichedMarkdownText markdown={tables?.markdown ?? text} flavor="github" markdownStyle={style} md4cFlags={flags}
    selectable allowFontScaling spoilerOverlay="solid" enableTaskListItemToggle={false} enableLinkPreview={false}
    streamingAnimation={animate} streamingConfig={streamingConfig}
    contextMenuItems={menu} resolveImageSource={resolveImageSource} renderers={renderers}
    onLinkPress={({ url }) => {
      const target = tables?.targets.get(url);
      if (!target) {
        openHttp(url);
        return;
      }
      setSorts((previous) => {
        const next = new Map(previous);
        const sort = nextTableSort(next.get(target.table), target.column);
        if (sort) next.set(target.table, sort);
        else next.delete(target.table);
        return next;
      });
    }} />;
});
