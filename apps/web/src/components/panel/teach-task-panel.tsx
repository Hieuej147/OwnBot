import { useRef, useState } from "react";
import { queryKeys } from "@ownbot/client-core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { canTeachRuntime, type ScreenSession, type TeachingSession } from "@ownbot/contracts";
import { discardTeaching, getTeaching, getTeachingCapabilities, sendTeachingProtectedInput, startTeaching, stopTeaching, teachingError, teachingErrorCode, teachingKey } from "../../lib/panel/teaching";
import { chatPath } from "../../app/routes";
import { useBotList } from "../../lib/bots/queries";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function TeachTaskPanel({ botId, screen, canStart, takeControl, releaseControl, onDraft }: {
  botId: string;
  onDraft: () => void;
  screen: ScreenSession | null;
  canStart: boolean;
  takeControl: () => Promise<ScreenSession | undefined>;
  releaseControl: () => Promise<ScreenSession | undefined>;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const bot = useBotList().data?.find((candidate) => candidate.id === botId);
  const capabilities = useQuery({
    queryKey: ["teach-capabilities", botId], queryFn: ({ signal }) => getTeachingCapabilities(botId, signal),
    enabled: canStart && bot?.runtime.kind === "agui_remote", retry: false,
  });
  const mayTeach = canStart && !!bot && (canTeachRuntime(bot.runtime) || capabilities.data?.enabled === true);
  const queryKey = teachingKey(botId);
  const query = useQuery({
    queryKey, queryFn: ({ signal }) => getTeaching(botId, signal), retry: false,
    refetchInterval: ({ state }) => state.data?.status === "recording" || state.data?.status === "drafting" ? 10_000 : false,
  });
  const session = query.data;
  const [open, setOpen] = useState(false);
  const [goal, setGoal] = useState("");
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState("");
  const protectedField = useRef<HTMLInputElement>(null);
  const [protectedSent, setProtectedSent] = useState(false);

  async function display(next: TeachingSession | null) {
    await client.cancelQueries({ queryKey });
    client.setQueryData(queryKey, next);
  }

  function perform(action: () => Promise<void>, fallback: string) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError("");
    setProtectedSent(false);
    void action().catch((failure: unknown) => {
      setError(teachingError(failure, fallback));
      void client.invalidateQueries({ queryKey });
    }).finally(() => { busy.current = false; setPending(false); });
  }

  function start() {
    perform(async () => {
      const control = screen?.mode === "control" ? screen : await takeControl();
      if (control?.mode !== "control") throw new Error("Could not take screen control.");
      try {
        await display(await startTeaching(botId, goal.trim(), control));
        setOpen(false);
      } catch (error) {
        if (screen?.mode !== "control") await releaseControl();
        throw error;
      }
    }, "Could not start teaching.");
  }

  function stop(id: string) {
    perform(async () => {
      let result: TeachingSession;
      try {
        result = await stopTeaching(botId, id);
        await display(result);
      } catch (error) {
        if (["empty_recording", "not_found"].includes(teachingErrorCode(error)) && screen?.mode === "control") await releaseControl();
        throw error;
      }
      if (screen?.mode === "control") await releaseControl();
      if (result.status === "draft") {
        onDraft();
        if (result.threadId) {
          void client.invalidateQueries({ queryKey: queryKeys.threadMessages(result.threadId) });
          void client.invalidateQueries({ queryKey: queryKeys.botChats(botId) });
          void client.invalidateQueries({ queryKey: queryKeys.chatList });
          const path = chatPath(result.threadId, result.id);
          if (path !== location.pathname + location.search) void navigate(path);
        }
      }
    }, "Could not stop teaching.");
  }

  function discard(id: string) {
    perform(async () => {
      await discardTeaching(botId, id);
      await display(null);
      if (session?.status === "recording" && screen?.mode === "control") await releaseControl();
      setGoal("");
    }, "Could not discard the teaching session.");
  }

  if (!session && !mayTeach && !error) return null;
  return <div className="grid max-h-[55vh] shrink-0 gap-2 overflow-y-auto rounded-lg border border-border p-3">
    {!session && (open ? <form className="grid gap-2" onSubmit={(event) => { event.preventDefault(); start(); }}>
      <label className="grid gap-1 text-sm">What result will you show?<Input value={goal} maxLength={500} onChange={(event) => setGoal(event.target.value)} required /></label>
      <p className="text-xs text-muted-foreground">Demonstrate the task on the computer for up to 5 minutes. Teaching captures desktop and browser actions while masking typed text and clipboard contents.</p>
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={pending || !goal.trim() || !mayTeach}>Start recording</Button>
        <Button size="sm" variant="ghost" disabled={pending} type="button" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </form> : mayTeach && <Button size="sm" variant="outline" className="justify-self-start" onClick={() => setOpen(true)}>Teach a task</Button>)}
    {session?.status === "recording" && <div className="flex flex-wrap items-center gap-2">
      <span role="status" className="mr-auto text-sm font-medium">Recording your demonstration</span>
      <Button size="sm" disabled={pending} onClick={() => stop(session.id)}>Stop teaching</Button>
      <Button size="sm" variant="ghost" disabled={pending} onClick={() => discard(session.id)}>Discard</Button>
    </div>}
    {session?.status === "recording" && screen?.mode === "control" && <form className="grid gap-1" onSubmit={(event) => {
      event.preventDefault();
      const field = protectedField.current;
      if (busy.current || !field?.value) return;
      const value = field.value;
      field.value = "";
      perform(async () => {
        await sendTeachingProtectedInput(botId, session.id, value);
        setProtectedSent(true);
      }, "Could not confirm delivery. Check the browser field before trying again.");
    }}>
      <div className="flex items-end gap-2">
        <label className="grid min-w-0 flex-1 gap-1 text-sm">Protected input
          <Input ref={protectedField} type="password" autoComplete="off" spellCheck={false} maxLength={1024} disabled={pending} required />
        </label>
        <Button size="sm" variant="outline" type="submit" disabled={pending}>Send protected input</Button>
      </div>
      <p className="text-xs text-muted-foreground">Focus the password or verification code field on the secure website before sending. The recording keeps only a protected-input marker.</p>
      {protectedSent && <p role="status" className="text-xs">Protected input sent.</p>}
    </form>}
    {session?.status === "drafting" && <p role="status" className="text-sm">Creating the draft skill…</p>}
    {session?.status === "draft" && <Button size="sm" variant="outline" className="justify-self-start" disabled={pending}
      onClick={() => stop(session.id)}>Open draft in chat</Button>}
    {session?.status === "saved" && <Button size="sm" variant="outline" className="justify-self-start" disabled={pending}
      onClick={() => discard(session.id)}>Finish teaching</Button>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}
