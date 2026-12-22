import { USER_COMPUTER_TOOLS, type UserComputerSystemInfo } from "@ownbot/contracts";

export type UserComputerTurnState = {
  connected: boolean;
  systemInfo: UserComputerSystemInfo | null;
};

const folderNames = {
  desktop: "Desktop",
  documents: "Documents",
  downloads: "Downloads",
  music: "Music",
  pictures: "Pictures",
  videos: "Videos",
  publicShare: "Public Share",
  templates: "Templates",
} satisfies Record<keyof UserComputerSystemInfo["folders"], string>;

function quote(value: string, limit: number) {
  const clean = Array.from(value.replace(/[\p{Cc}\p{Cf}]/gu, "")).slice(0, limit).join("");
  return JSON.stringify(clean).replace(/[<>]/g, (ch) => ch === "<" ? "\\u003c" : "\\u003e");
}

export function userComputerTurnNote(computer: UserComputerTurnState | undefined, offered: ReadonlySet<string>): string | undefined {
  if (!computer || !USER_COMPUTER_TOOLS.some((tool) => offered.has(tool))) return;
  if (!computer.connected) {
    return '<user_computer>The person’s computer is offline. If the task needs it, ask them to open OwnBot Desktop and turn on "Let bots use this computer".</user_computer>';
  }
  const connected = "The person’s computer is connected.";
  const info = computer.systemInfo;
  if (!info) return `<user_computer>${connected}</user_computer>`;
  const details = [info.os, info.desktop, info.session].filter(Boolean).map((value) => quote(value, 80));
  const account = [
    info.user && `user ${quote(info.user, 80)}`,
    info.home && `home ${quote(info.home, 512)}`,
    info.shell && `shell ${quote(info.shell, 80)}`,
  ].filter(Boolean);
  const folders = (Object.keys(folderNames) as (keyof typeof folderNames)[]).flatMap((key) => {
    const path = info.folders[key];
    return path ? [`${folderNames[key]} ${quote(path, 512)}`] : [];
  });
  const folderNote = folders.length
    ? ` Their folders: ${folders.join(", ")}. When the person names one of these folders in any language, use the reported path.`
    : "";
  return `<user_computer>${connected} ${[`Linux (${details.join(", ")})`, ...account].join(", ")}.${folderNote}</user_computer>`;
}
