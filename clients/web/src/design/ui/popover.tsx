import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { cn } from "@/design/lib/cn";
import { POPOVER_MOTION } from "@/design/motion";
import {
  restoreDialogOpenerFocus,
  type DialogFocusTarget,
} from "@/design/ui/dialog";

// shadcn/ui new-york Popover (vendored, Radix primitive).
//
// Added for the emoji picker (#1742): an anchored panel that flips at the
// window edge. DropdownMenu is a menu of actions with roving menuitems, and
// this panel is a search field plus a grid, so borrowing the menu primitive
// would fight the combobox/listbox contract. Dialog is the touch sheet.
//
// Same house deviations as Dialog/DropdownMenu: no decorative chrome (no
// arrow). Enter/exit is ADR-0179 D4 (open 240 / close 180) via POPOVER_MOTION.
// Radix Presence waits for the CSS animation when Content stays mounted
// through close; forceMount is not added. `{open && <PopoverContent/>}` skips
// the exit.

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverAnchor = PopoverPrimitive.Anchor;
export const PopoverPortal = PopoverPrimitive.Portal;
export const PopoverClose = PopoverPrimitive.Close;

export const PopoverContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content> & {
    opener?: DialogFocusTarget | null;
    container?: HTMLElement | null;
    /** 열림 · 닫힘 움직임 묶음. 기본은 팝오버의 240 / 180이고, 줄에서 자라는 판(#2765)은 200 / 150을 건넨다. */
    motion?: string;
  }
>(({ className, sideOffset = 4, opener, container, motion = POPOVER_MOTION, onCloseAutoFocus, ...props }, ref) => (
  <PopoverPrimitive.Portal container={container ?? undefined}>
    <PopoverPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      collisionPadding={8}
      className={cn(
        "layer-overlay-surface w-pane-picker rounded-2xl border border-line bg-surface-raised p-3 text-ink shadow-lg",
        motion,
        className
      )}
      onCloseAutoFocus={(event) => {
        onCloseAutoFocus?.(event);
        if (event.defaultPrevented) return;
        if (restoreDialogOpenerFocus(opener ?? null)) {
          event.preventDefault();
        }
      }}
      {...props}
      data-overlay-layer="surface"
    />
  </PopoverPrimitive.Portal>
));
PopoverContent.displayName = PopoverPrimitive.Content.displayName;
