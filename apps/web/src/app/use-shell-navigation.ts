import { useCallback, useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { browserPath, readShellUrl } from "./routes";
import { ShellNavigator } from "./shell-navigator";

export function useShellNavigation() {
  const location = useLocation();
  const navigate = useNavigate();
  const latestNavigate = useRef(navigate);
  latestNavigate.current = navigate;
  const navigator = useRef<ShellNavigator | null>(null);
  navigator.current ??= new ShellNavigator(location, (to, options) => { void latestNavigate.current(to, options); }, browserPath);
  navigator.current.observe(location);
  // An unmounted page no longer observes locations, so its late callbacks must not navigate.
  useEffect(() => { const current = navigator.current!; current.attach(); return () => current.detach(); }, []);
  const writeThread = useCallback((threadId: string) => navigator.current!.writeThread(threadId), []);
  return { location, navigate, state: readShellUrl(location.pathname, location.search), writeThread };
}
