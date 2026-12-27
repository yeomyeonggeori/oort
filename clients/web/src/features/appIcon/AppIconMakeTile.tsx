import { useRef, useState } from "react";
import { Plus } from "lucide-react";
import { fetchAppIconMakers } from "@momo/core/features/appIcon/api";
import { useSession } from "@/app/session";
import { lazyDialog } from "@/features/common/lazyDialog";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { appIconMakersKey } from "./appIconAsk";
import type { AppIconMakeWindowProps } from "./AppIconMakeWindow";

/** 창은 처음 열 때 받는다. */
const AppIconMakeWindow = lazyDialog<AppIconMakeWindowProps>(() => import("./AppIconMakeWindow").then((m) => m.AppIconMakeWindow), {
  isOpen: (props) => props.open,
  close: (props) => props.onOpenChange(false),
});

/**
 * 고르는 줄 끝의 「만들기」 (#8158). 이 서버가 아이콘을 만들고 이 사람이 부탁할 수 있을 때만 선다: 서버가 부탁할 에이전트를 답해야 그때다
 * (ADR-0240 D1). 아이콘을 만들지 않는 서버 · 모르는 서버 · 게스트에게는 자리가 없다. `placed`는 이 자리 앞에 설 것이 다 정해졌다는 뜻이다.
 */
export function AppIconMakeTile({ placed }: { placed: boolean }) {
  const t = useFormatMessage();
  const { workspaceId } = useSession();
  const { data: makers, refetch } = useGuardedCachedQuery<unknown>({
    queryKey: appIconMakersKey(workspaceId),
    queryFn: () => fetchAppIconMakers(workspaceId),
    keepPrevious: true,
  });
  const tile = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (makers === undefined || !placed) return null;
  return (
    <>
      <button
        ref={tile}
        type="button"
        className="app-icon-option press rounded-lg focus-visible:focus-ring"
        onClick={() => {
          // 그새 누가 그려 봤거나 붙었을 수 있다.
          void refetch();
          setOpen(true);
        }}
        data-testid="app-icon-make-open"
      >
        <span className="app-icon-tile app-icon-plus"><Plus aria-hidden="true" /></span>
        <span className="app-icon-name">{t("settings.appIcon.make")}</span>
      </button>
      <AppIconMakeWindow open={open} onOpenChange={setOpen} makers={makers} opener={tile.current} />
    </>
  );
}
