import { Component, type ReactNode } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";

export function VisualFallback({ title, summary }: { title?: string | undefined; summary?: string | undefined }) {
  return <View className="min-w-0 gap-1 rounded-md border border-border p-3">
    <Text accessibilityRole="header" className="font-semibold text-foreground">{title ?? "Visual"}</Text>
    {summary && <Text selectable className="text-foreground">{summary}</Text>}
    <Text accessibilityLiveRegion="polite" className="text-xs text-muted-foreground">Could not show this visual</Text>
  </View>;
}

export class VisualBoundary extends Component<{ children: ReactNode; resetKey: unknown; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidUpdate(previous: Readonly<typeof this.props>) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}
