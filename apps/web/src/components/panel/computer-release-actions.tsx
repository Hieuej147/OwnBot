// Adapted from Rakazo (apps/web/src/pages/shell/computer-release-actions.tsx), Apache-2.0. Modified by OwnBot contributors.
import type { ScreenAction } from "@ownbot/contracts";
import { Button } from "../ui/button";

export function ComputerReleaseActions({ takeoverId, hasControl, busy, answer }: {
  takeoverId: string | undefined;
  hasControl: boolean;
  busy: boolean;
  answer: (action: ScreenAction, takeoverId?: string) => void;
}) {
  return <>
    <Button size="sm" variant="outline" disabled={busy} onClick={() => answer(hasControl ? "release" : "control")}>
      {hasControl ? "Release control" : "Take control"}
    </Button>
    {takeoverId && <>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => answer("skip", takeoverId)}>Skip</Button>
      <Button size="sm" disabled={busy} onClick={() => answer("done", takeoverId)}>I am done</Button>
    </>}
  </>;
}
