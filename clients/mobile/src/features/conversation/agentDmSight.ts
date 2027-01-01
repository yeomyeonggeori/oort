// The list owns native geometry. Only wake the pill when a threshold is crossed
// or the first offscreen question changes, never on every scroll frame.
export interface DmViewport {
  distance: number;
  visible: (messageId: string) => boolean;
}

export function createDmSight() {
  let read: (() => DmViewport) | undefined;
  let notify: ((viewport: DmViewport, readingUp: boolean) => void) | undefined;
  let close: (() => void) | undefined;
  const measureView = (readingUp: boolean) => {
    if (read && notify) notify(read(), readingUp);
  };
  // Layout, keyboard and card measurements can restore the seat, never leave it.
  const look = () => measureView(false);
  return {
    look,
    scrollUp: () => measureView(true),
    drag: () => close?.(),
    attach(measure: () => DmViewport) {
      read = measure;
      look();
      return () => { read = undefined; };
    },
    watch(update: typeof notify, fold: () => void) {
      notify = update;
      close = fold;
      look();
      return () => { notify = close = undefined; };
    },
  };
}
export type DmSight = ReturnType<typeof createDmSight>;

export function dmRowVisible(top: number, height: number, upper: number, lower: number) {
  return height > 0 && top >= upper && top + height <= lower;
}

export function dmReading(wasCompact: boolean, distance: number, readingUp: boolean) {
  return wasCompact ? distance >= 8 : readingUp && distance > 24;
}
