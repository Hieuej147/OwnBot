/** iOS passes through "inactive" for Control Center, the app switcher and Face ID; only a real background pauses work. */
export function isForegroundState(state: string | null | undefined): boolean {
  return state !== "background";
}
