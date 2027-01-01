import { lazyScreen } from "@/features/common/lazyScreen";
import { cn } from "@/design/lib/cn";

/** 잠긴 칸은 잠긴 방에서만 받는다(첫 묶음 밖). 받는 동안에는 같은 높이의 빈자리다: 열린 칸이 스치지 않는다. */
export const LockedDock = lazyScreen(() => import("./LockedDock").then((m) => m.LockedDock), {
  waiting: <span className="block h-control-lg" />,
  frame: (content, { surface }) => (
    <div className="composer-dock safe-area-bottom shrink-0" data-composer-shell="" data-testid={`${surface}-locked`}>
      <div className={cn("p-3", surface === "composer" && "px-6")} data-dock-body="">{content}</div>
    </div>
  ),
});
