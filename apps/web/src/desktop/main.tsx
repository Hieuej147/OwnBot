import { createRoot } from "react-dom/client";
import { applyTheme, systemQuery } from "../lib/theme/theme";
import "../styles/index.css";
import "./styles.css";
import { tauriBridge } from "./bridge";
import { DesktopApp } from "./desktop-app";

const theme = systemQuery();
const followSystem = () => applyTheme(theme.matches ? "dark" : "light");
followSystem();
theme.addEventListener("change", followSystem);

createRoot(document.getElementById("root")!).render(<DesktopApp bridge={tauriBridge()} />);
