import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { dismissTemporarySurfaces } from "@momo/core/features/notifications/entryDismiss";
import { uuidEq } from "@momo/core/lib/api";
import { globalShortcutsHeld } from "@/app/globalShortcutHold";
import { useSession } from "@/app/session";
import { requestWorkspaceSwitch } from "@/app/workspaceSwitch";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { getRailAccountsSnapshot } from "@/lib/session";
import { onOpenLink, takeOpenLink } from "@/lib/tauri";

/**
 * 웹에서 누른 「앱에서 열기」를 맥 앱이 받는 자리 (#8092). 셸은 링크를 들고 「왔다」고만 하고, 로그인한 화면인 여기가 설 때와 부를 때마다 가져간다:
 * 앱을 켠 링크도, 로그인 전에 온 링크도 남아 있다.
 *
 * 이 맥에 든 다른 워크스페이스의 것이면 그리로 옮겨서 연다. 들어 있지 않으면 그렇다고만 말하고, 지금 워크스페이스에서 그 id를 찾지 않는다. 볼 수 없는
 * 대화라는 말은 대화 화면이 제 말로 한다.
 */
export function OpenLinkHost({ quiet = false }: { quiet?: boolean }) {
  const { session, workspaceId } = useSession();
  const navigate = useNavigate();
  const formatMessage = useFormatMessage();
  const [elsewhere, setElsewhere] = useState(false);

  const open = useCallback(async () => {
    const link = await takeOpenLink();
    // 한 번만 보이는 값을 쥔 화면이 있으면 메뉴 막대처럼 물러선다. 링크도 놓는다: 남겨 두면 한참 뒤에 사람을 옮긴다.
    if (link === null || globalShortcutsHeld()) return;
    const route = link.channelId === null ? null : `/c/${link.channelId}`;
    if (uuidEq(link.workspaceId, workspaceId)) {
      setElsewhere(false);
      if (route === null) return;
      dismissTemporarySurfaces();
      void navigate(route);
      return;
    }
    const { accounts, currentSlot } = getRailAccountsSnapshot();
    const there = accounts.find((account) => account.state === "ok" && uuidEq(account.workspaceId, link.workspaceId));
    dismissTemporarySurfaces();
    setElsewhere(there === undefined);
    if (there === undefined) return;
    requestWorkspaceSwitch({
      targetSlot: there.slot,
      targetLabel: there.workspaceName ?? "",
      fromSlot: currentSlot,
      fromSession: session,
      ...(route === null ? {} : { thenRoute: route }),
    });
  }, [navigate, session, workspaceId]);

  useEffect(() => {
    let live = true;
    let stop: (() => void) | null = null;
    const take = () => {
      if (live) void open().catch(() => undefined);
    };
    onOpenLink(take).then(
      (off) => {
        if (live) stop = off;
        else off();
        take();
      },
      () => undefined
    );
    return () => {
      live = false;
      stop?.();
    };
  }, [open]);

  // 설정에서는 이웃 띠처럼 비켜 선다(맥 앱의 창 단추 자리다). 나오면 다시 선다.
  if (!elsewhere || quiet) return null;
  return (
    <InlineBanner
      tone="neutral"
      message={formatMessage("getApp.openIn.elsewhere")}
      actionLabel={formatMessage("common.action.close")}
      onAction={() => setElsewhere(false)}
      testId="open-link-elsewhere"
    />
  );
}
