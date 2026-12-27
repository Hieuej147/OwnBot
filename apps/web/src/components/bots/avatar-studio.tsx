import { useState, type ReactNode } from "react";
import {
  AVATAR_V2_ACCESSORIES,
  AVATAR_V2_FACES,
  AVATAR_V2_SHAPES,
  resolveAvatar,
  type AvatarAccessoryV2,
  type AvatarFaceV2,
  type AvatarShapeV2,
} from "@ownbot/contracts";
import { IconArrowsShuffle } from "@tabler/icons-react";
import type { Bot } from "../../api/bots";
import { Avatar } from "./bot-avatar";
import { Button } from "../ui/button";
import {
  AVATAR_ACCESSORY_LABELS,
  AVATAR_FACE_LABELS,
  AVATAR_SHAPE_LABELS,
  appearanceFromSeed,
  customAvatar,
  randomAvatarSeed,
  type AppearancePatch,
} from "../../lib/avatar/avatar";
import { sample } from "../../lib/avatar/engine/engine";
import { ACCESSORIES, FACES, eyePath } from "../../lib/avatar/engine/faces";
import { avatarSpec } from "../../lib/avatar/engine/parts";
import { CIRCLE, SHAPES, profilePath } from "../../lib/avatar/engine/shapes";
import { AVATAR_MOTIONS, MOTION_STATES, type AvatarMotionId } from "../../lib/avatar/avatar-motion";
import { cn } from "../../lib/utils";
import AvatarOptionGroup from "./avatar-option-group";
import BotColorPicker from "./bot-color-picker";
import { useDraftState } from "../account/draft-guard";

type Tab = "appearance" | "motion";

interface AvatarStudioProps {
  bot: Bot;
  /** The motion the bot's avatar plays now. */
  motion: AvatarMotionId;
  /** Saves a change of look (optimistic in App); rejects when it could not be saved. */
  onChange: (patch: AppearancePatch) => Promise<void>;
}

/** Option icons are drawn from the engine's own geometry (body radius 1), in the current text colour. */
const ICON_VIEWBOX = "-1.25 -1.25 2.5 2.5";

function ShapeIcon({ shape }: { shape: AvatarShapeV2 }) {
  return (
    <svg viewBox={ICON_VIEWBOX} className="size-8" aria-hidden="true">
      <path d={profilePath(SHAPES[shape])} fill="currentColor" />
    </svg>
  );
}

/** A round body with the face's eyes in the page colour, drawn larger than on the avatar so they read at icon size. */
const FACE_ICON_ZOOM = 1.5;

function FaceIcon({ face }: { face: AvatarFaceV2 }) {
  const params = FACES[face];
  const gap = params.gap * FACE_ICON_ZOOM;
  return (
    <svg viewBox={ICON_VIEWBOX} className="size-8" aria-hidden="true">
      <path d={profilePath(CIRCLE)} fill="currentColor" />
      <path d={eyePath(params, -gap, params.y, 1, FACE_ICON_ZOOM)} className="fill-background" />
      <path d={eyePath(params, gap, params.y, 1, FACE_ICON_ZOOM)} className="fill-background" />
    </svg>
  );
}

/** A small round body wearing the accessory, which is drawn where the avatar draws it. */
function AccessoryIcon({ accessory }: { accessory: AvatarAccessoryV2 }) {
  const frame = sample({ shape: "bun", face: "bead", accessory }, [{ state: "idle", at: 0 }], 0, { still: true });
  return (
    <svg viewBox="-1.5 -1.7 3 3" className="size-8" aria-hidden="true">
      {ACCESSORIES[accessory].map((part, i) =>
        part.mode === "fill" ? (
          <path key={i} d={part.d} transform={frame.acc[i]} className="fill-muted-foreground" />
        ) : (
          <path key={i} d={part.d} transform={frame.acc[i]} fill="none" strokeWidth={part.width} strokeLinecap="round" className="stroke-muted-foreground" />
        ),
      )}
      <path d={frame.body} fill="currentColor" />
    </svg>
  );
}

function TabButton({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        "h-9 rounded-full text-sm font-semibold transition-colors",
        selected ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

/**
 * The avatar studio in the bot panel: a large preview, and two tabs. Appearance picks the shape,
 * face, accessory and colour, or Shuffles a whole new look from a random seed; Motion previews
 * each of the motions on the large avatar and lists which state plays which.
 */
export default function AvatarStudio({ bot, motion, onChange }: AvatarStudioProps) {
  const [tab, setTab] = useState<Tab>("appearance");
  const [previewMotion, setPreviewMotion] = useState<AvatarMotionId | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  useDraftState(false, saving);
  const avatar = resolveAvatar(bot);
  // A stored v1 part is drawn as its v2 counterpart, so that is the option shown as selected.
  const parts = avatarSpec(avatar);
  const shown = previewMotion ?? motion;
  const shownMotion = AVATAR_MOTIONS.find((candidate) => candidate.id === shown);

  async function save(patch: AppearancePatch): Promise<void> {
    setFailed(false);
    setSaving(true);
    try {
      await onChange(patch);
    } catch {
      setFailed(true);
    } finally { setSaving(false); }
  }

  function showTab(next: Tab): void {
    setTab(next);
    // Leaving the Motion tab puts the preview back on the bot's real state.
    if (next === "appearance") setPreviewMotion(null);
  }

  return (
    <section aria-label="Avatar" className="grid gap-4">
      <div className="flex flex-col items-center gap-2 py-2">
        {/* A preview is not the bot's state: only the real Waiting is announced. */}
        <Avatar bot={bot} size="xl" motion={shown} waiting={previewMotion === null ? undefined : false} replay={previewMotion !== null} />
        <p className="text-sm font-semibold">{shownMotion?.label}</p>
        <p className="text-center text-xs text-muted-foreground">{previewMotion ? shownMotion?.use : "Now"}</p>
        <p className="text-xs text-muted-foreground">{avatar.seed ? `Seed ${avatar.seed}` : "Custom avatar"}</p>
      </div>

      <div role="group" aria-label="Studio section" className="grid grid-cols-2 gap-1 rounded-full bg-accent p-1">
        <TabButton selected={tab === "appearance"} onClick={() => showTab("appearance")}>
          Appearance
        </TabButton>
        <TabButton selected={tab === "motion"} onClick={() => showTab("motion")}>
          Motion
        </TabButton>
      </div>

      {failed && (
        <p role="alert" className="text-xs font-medium">
          Could not save the avatar.
        </p>
      )}

      {tab === "appearance" ? (
        <fieldset disabled={saving} className="grid min-w-0 gap-4">
          <Button variant="outline" onClick={() => void save(appearanceFromSeed(randomAvatarSeed()))}>
            <IconArrowsShuffle />
            Shuffle
          </Button>
          <AvatarOptionGroup
            legend="Shape"
            value={parts.shape}
            onChange={(shape) => void save({ avatar: customAvatar(avatar, { shape }) })}
            options={AVATAR_V2_SHAPES.map((shape) => ({
              value: shape,
              label: AVATAR_SHAPE_LABELS[shape],
              icon: <ShapeIcon shape={shape} />,
            }))}
          />
          <AvatarOptionGroup
            legend="Face"
            value={parts.face}
            onChange={(face) => void save({ avatar: customAvatar(avatar, { face }) })}
            options={AVATAR_V2_FACES.map((face) => ({
              value: face,
              label: AVATAR_FACE_LABELS[face],
              icon: <FaceIcon face={face} />,
            }))}
          />
          <AvatarOptionGroup
            legend="Accessory"
            value={parts.accessory}
            onChange={(accessory) => void save({ avatar: customAvatar(avatar, { accessory }) })}
            options={AVATAR_V2_ACCESSORIES.map((accessory) => ({
              value: accessory,
              label: AVATAR_ACCESSORY_LABELS[accessory],
              icon: <AccessoryIcon accessory={accessory} />,
            }))}
          />
          <BotColorPicker value={bot.color} onChange={(color) => void save({ color })} />
          <p className="text-xs text-muted-foreground">
            Appearance changes save immediately. Shuffle picks a new seed; any manual change makes it custom.
          </p>
        </fieldset>
      ) : (
        <div className="grid gap-4">
          <div role="group" aria-label="Motions" className="grid grid-cols-4 gap-1">
            {AVATAR_MOTIONS.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                aria-pressed={shown === candidate.id}
                onClick={() => setPreviewMotion(candidate.id)}
                className={cn(
                  "flex min-h-24 flex-col items-center justify-center gap-1 rounded-xl border border-transparent px-0.5 py-1.5 text-2xs transition-colors hover:bg-accent",
                  shown === candidate.id && "border-foreground",
                )}
              >
                <Avatar bot={bot} size="tile" motion={candidate.id} waiting={false} replay />
                <span>{candidate.label}</span>
              </button>
            ))}
          </div>
          <div className="grid gap-1">
            <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">State → motion</h3>
            <table className="w-full text-left text-xs">
              <tbody>
                {MOTION_STATES.map((row) => (
                  <tr key={row.when} className="border-b border-border">
                    <th scope="row" className="py-1.5 pr-2 font-normal text-muted-foreground">
                      {row.when}
                    </th>
                    <td className="py-1.5 text-right font-semibold">
                      {row.motion}
                      <span className="block font-normal text-muted-foreground">{row.where}</span>
                      {!row.live && <span className="block font-normal text-muted-foreground">preview only</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
