import { createRoot } from "react-dom/client";
import { applyTheme, systemQuery } from "../lib/theme/theme";
import "../styles/index.css";
import "./styles.css";
import { tauriBridge } from "./bridge";
import { CommandApproval } from "./command-approval";
import { DesktopApp } from "./desktop-app";

const theme = systemQuery();
const followSystem = () => applyTheme(theme.matches ? "dark" : "light");
followSystem();
theme.addEventListener("change", followSystem);

createRoot(document.getElementById("root")!).render(
  new URLSearchParams(window.location.search).get("screen") === "command-approval" ? <CommandApproval /> : <DesktopApp bridge={tauriBridge()} />,
);
