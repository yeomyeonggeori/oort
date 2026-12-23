// cmdk writes data-disabled on the item it refuses to select. Without a rule
// for it an unselectable name rendered exactly like a selectable one, so the
// list showed rows that answer nothing to Enter and look like rows that do.
// opacity-50 is the same dimming Button, Input and the directory row already
// use for disabled, so the palette does not invent a second dialect for the
// same state; and dimmed text below AA is what WCAG 1.4.3 exempts inactive
// controls for, which is exactly what this row is.
export const itemClass =
  "flex min-h-control-lg cursor-default items-center gap-3 rounded-lg px-3 py-1 text-body " +
  "text-ink data-[selected=true]:bg-accent-soft " +
  "data-[selected=true]:active:bg-surface-pressed " +
  "data-[selected=true]:text-ink data-[disabled=true]:opacity-50";
