import { useLayoutEffect, useRef } from "react";
import "../appearance/conversationWallpaper.css";
import { conversationWallpaperPaint, type LayerPaint } from "./plan";
import { paintWallpaper, useNarrowWindow, useWallpaperPlan } from "./runtime";

/** A photo stays on this element, outside inherited CSS variables. */
export function WallpaperSurface({ paint, scrim, fixed = false }: {
  paint: LayerPaint;
  scrim?: "pane" | "canvas";
  fixed?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { backgroundColor, backgroundImage } = paint;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    paintWallpaper(el, { backgroundColor, backgroundImage });
  }, [backgroundColor, backgroundImage]);
  return (
    <div
      ref={ref}
      aria-hidden="true"
      className="wallpaper-surface"
      data-scrim={scrim}
      data-fixed={fixed || undefined}
      data-wallpaper-frame={paint.animated ? "animated" : "still"}
    />
  );
}

export function ConversationWallpaper() {
  const plan = useWallpaperPlan();
  const narrow = useNarrowWindow();
  const paint = conversationWallpaperPaint(plan, narrow);
  return paint && <WallpaperSurface fixed paint={paint} scrim="pane" />;
}
