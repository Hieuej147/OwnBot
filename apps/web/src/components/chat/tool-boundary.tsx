// Adapted from OpenBot (MIT, Copyright (c) 2026 CopilotKit).
import { Component, type ReactNode } from "react";

/**
 * A component that throws must not take the conversation with it.
 *
 * Browser-authored components render in the transcript from model-supplied arguments, sometimes
 * while a tool call is still streaming. A render failure is isolated to the component card and shown
 * as a user-readable failure line.
 */
export class ToolRenderBoundary extends Component<
  { name: string; children: ReactNode; fallback?: ReactNode; resetKey?: unknown },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(previous: Readonly<typeof this.props>) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  render() {
    if (this.state.failed) {
      return this.props.fallback ?? (
        <p className="my-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          <span className="font-medium">{this.props.name}</span> could not be
          drawn. The rest of this conversation is unaffected.
        </p>
      );
    }
    return this.props.children;
  }
}
