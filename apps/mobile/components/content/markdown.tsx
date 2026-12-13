import { memo, useMemo } from "react";
import { EnrichedMarkdownText, type MarkdownRenderers } from "react-native-enriched-markdown";
import { Text } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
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

export const BotMarkdown = memo(function BotMarkdown({ text, copyMessage, menuLabel = "Copy message", animate = false }: {
  text: string; copyMessage: () => void; menuLabel?: string; animate?: boolean;
}) {
  const theme = useTheme();
  const style = useMemo(() => ({
    paragraph: { color: theme.text, fontSize: 16, lineHeight: 24 },
    h1: { color: theme.text }, h2: { color: theme.text }, h3: { color: theme.text }, h4: { color: theme.text },
    h5: { color: theme.text }, h6: { color: theme.text },
    link: { color: theme.primary, underline: true },
    code: { color: theme.text, backgroundColor: theme.muted },
    blockquote: { color: theme.secondary, borderColor: theme.border },
    table: { color: theme.text, headerTextColor: theme.text, headerBackgroundColor: theme.muted,
      borderColor: theme.border, rowEvenBackgroundColor: theme.card, rowOddBackgroundColor: theme.background },
    list: { bulletColor: theme.secondary, markerColor: theme.secondary },
  }), [theme]);
  const menu = useMemo(() => [{ text: menuLabel, onPress: copyMessage }], [copyMessage, menuLabel]);
  return <EnrichedMarkdownText markdown={text} flavor="github" markdownStyle={style} md4cFlags={flags}
    selectable allowFontScaling spoilerOverlay="solid" enableTaskListItemToggle={false} enableLinkPreview={false}
    streamingAnimation={animate} streamingConfig={streamingConfig}
    contextMenuItems={menu} resolveImageSource={resolveImageSource} renderers={renderers}
    onLinkPress={({ url }) => openHttp(url)} />;
});
