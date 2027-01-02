import type { MouseEvent } from "react";
import { ArrowUpRight } from "lucide-react";
import { buildOpenLink } from "@momo/core/features/auth/deepLink";
import appIcon from "@/assets/brand/app-icons/app-icon-night.png?no-inline";
import { Tooltip } from "@/design/ui/tooltip";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { IS_TAURI } from "@/lib/env";
import { openGetApp } from "./getAppStore";

/** 이만큼 지나도 이 창이 그대로 앞에 있으면 앱이 없는 것으로 본다(밀리초). */
const NO_APP_AFTER = 1_500;

/** 앱이 떴는지 브라우저는 말해 주지 않는다. 앱이 뜨거나 「열까요?」를 물으면 이 창이 초점을 잃거나 가려지므로 그것으로 안다. */
function whenNoAppAnswers(then: () => void): void {
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener("blur", stop);
    window.removeEventListener("pagehide", stop);
    document.removeEventListener("visibilitychange", stop);
  };
  const timer = setTimeout(() => {
    stop();
    if (document.visibilityState === "visible" && document.hasFocus()) then();
  }, NO_APP_AFTER);
  window.addEventListener("blur", stop);
  window.addEventListener("pagehide", stop);
  document.addEventListener("visibilitychange", stop);
}

/**
 * 「앱에서 열기」 (#8092, owner 2027-01-02). 보던 대화를 앱에서 연다. 주소에는 워크스페이스와 채널의 id만 싣는다. 내 이름 바로 위에 늘 서고, 접힌
 * 옆줄에서는 로고만 남는다. 맥 앱 안에서는 서지 않는다.
 */
export function OpenInApp({
  placement,
  workspaceId,
  channelId,
  leaveDrawer,
}: {
  placement: "row" | "rail";
  workspaceId: string;
  channelId: string | null;
  leaveDrawer?: () => void;
}) {
  const formatMessage = useFormatMessage();
  if (IS_TAURI) return null;
  const label = formatMessage("getApp.openIn.label");
  const row = placement === "row";
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    const from = event.currentTarget;
    whenNoAppAnswers(() => {
      leaveDrawer?.();
      // 서랍과 함께 이 단추가 물러나면 초점은 서랍을 여는 단추로 돌아간다.
      openGetApp(leaveDrawer ? document.querySelector<HTMLElement>('[data-testid="open-sidebar-drawer"]') : from);
    });
  };
  return (
    <Tooltip label={row ? undefined : label} side="right" className={row ? "flex min-w-0" : "shrink-0"}>
      <a
        href={buildOpenLink({ workspaceId, channelId })}
        onClick={onClick}
        aria-label={row ? undefined : label}
        className="open-in-app press focus-visible:focus-ring"
        data-placement={placement}
        data-testid="open-in-app"
      >
        <img src={appIcon} alt="" draggable={false} />
        {row && (
          <>
            <span className="min-w-0 flex-1 truncate">{label}</span>
            <ArrowUpRight aria-hidden="true" />
          </>
        )}
      </a>
    </Tooltip>
  );
}
