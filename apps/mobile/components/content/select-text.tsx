import { useCallback, useRef, useState, type ReactNode } from "react";
import { Modal, Platform, Pressable, ScrollView, View } from "react-native";
import { selectableText } from "../../lib/content/selectable-text";
import { IconButton } from "../inbox/screen-header";
import { Sheet, SheetItem } from "../shared/form";
import { SafeArea } from "../shared/safe-area";
import { Text, TextInput } from "../shared/text";
import { copyText } from "./primitives";

/** A message as one block of plain text, so a selection can span paragraphs. */
export function SelectTextSheet({ text, onClose }: { text: string | undefined; onClose: () => void }) {
  return <Modal visible={text !== undefined} animationType="slide" onRequestClose={onClose}>
    <SafeArea className="flex-1 bg-background">
      <View className="flex-row items-center gap-1 px-3 py-1">
        <IconButton icon="close" label="Done" testID="select-text-done" onPress={onClose} />
        <Text accessibilityRole="header" numberOfLines={1} className="flex-1 font-semibold text-foreground">Select text</Text>
      </View>
      {/* A selection focuses the text, and Android would scroll a long text to its top. */}
      <ScrollView scrollsChildToFocus={false} contentContainerClassName="px-5 pb-10">
        {Platform.OS === "ios"
          // iOS selectable Text only copies the whole message; a read-only text view gets the native
          // handles and edit menu. The sheet scrolls, not the text view, which would open scrolled toward its caret.
          ? <TextInput value={text ?? ""} editable={false} multiline scrollEnabled={false} className="p-0 text-base text-foreground" />
          : <Text selectable testID="select-text-body" className="text-base text-foreground">{text}</Text>}
      </ScrollView>
    </SafeArea>
  </Modal>;
}

/**
 * Select text for a menu sheet. iOS cannot present a modal while another one is closing, so there
 * the text opens from the menu sheet's `onDismiss`.
 */
export function useSelectText() {
  const [text, setText] = useState<string>();
  const next = useRef<string | undefined>(undefined);
  const select = useCallback((value: string) => {
    if (Platform.OS === "ios") next.current = value;
    else setText(value);
  }, []);
  const onDismiss = useCallback(() => {
    if (next.current === undefined) return;
    setText(next.current);
    next.current = undefined;
  }, []);
  return { select, onDismiss, sheet: <SelectTextSheet text={text} onClose={() => setText(undefined)} /> };
}

/**
 * A long press on bot text opens Copy text and Select text. Chat text is not selectable in place: a
 * selection focuses the text view, and Android scrolls the list to the top of a long one.
 */
export function TextActions({ text, title = "Text", children }: { text: string; title?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const selection = useSelectText();
  return <>
    <Pressable accessible={false} onLongPress={() => setOpen(true)}>{children}</Pressable>
    <Sheet title={title} open={open} onClose={() => setOpen(false)} onDismiss={selection.onDismiss}>
      <SheetItem icon="copy" label="Copy text" onPress={() => { copyText(text); setOpen(false); }} />
      <SheetItem icon="cursorText" label="Select text" onPress={() => { selection.select(selectableText(text)); setOpen(false); }} />
    </Sheet>
    {selection.sheet}
  </>;
}
