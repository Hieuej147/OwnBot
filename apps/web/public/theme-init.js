// Apply the saved or system theme before first paint, matching src/lib/theme.ts.
(() => {
  let stored;
  try {
    stored = window.localStorage.getItem("ownbot-theme");
  } catch {
    // Storage can be unavailable in a restricted browser context.
  }
  const dark = stored === "dark" || (stored !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
})();
