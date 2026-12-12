// One requestAnimationFrame loop for every avatar on the page. An avatar registers a draw callback;
// off-screen ones are skipped (IntersectionObserver), nothing is drawn while the tab is hidden, and
// the loop stops when nothing is registered.

export interface Drawable {
  /** The element whose visibility decides whether the avatar is drawn. */
  el: Element;
  draw(t: number): void;
}

/** The engine clock, in seconds: cues and frames use the same one. */
export const clock = () => performance.now() / 1000;

const drawables = new Set<Drawable>();
const visible = new WeakSet<Drawable>();
const byElement = new WeakMap<Element, Drawable>();
let observer: IntersectionObserver | null = null;
let frame = 0;

function tick() {
  frame = 0;
  if (document.hidden || drawables.size === 0) return;
  const t = clock();
  for (const drawable of drawables) if (visible.has(drawable)) drawable.draw(t);
  frame = requestAnimationFrame(tick);
}

function start() {
  if (!frame && !document.hidden && drawables.size > 0) frame = requestAnimationFrame(tick);
}

function onVisibilityChange() {
  if (document.hidden) {
    cancelAnimationFrame(frame);
    frame = 0;
  } else {
    start();
  }
}

/** Draws `drawable` on every frame while it is on screen; returns the function that stops it. */
export function register(drawable: Drawable): () => void {
  if (!observer) {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const target = byElement.get(entry.target);
        if (!target) continue;
        if (entry.isIntersecting) visible.add(target);
        else visible.delete(target);
      }
    });
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  drawables.add(drawable);
  byElement.set(drawable.el, drawable);
  observer.observe(drawable.el);
  start();
  return () => {
    drawables.delete(drawable);
    byElement.delete(drawable.el);
    observer?.unobserve(drawable.el);
    if (drawables.size === 0) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  };
}
