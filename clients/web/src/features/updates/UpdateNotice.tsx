import { LoginNoticeRow } from "@/features/auth/connectParts";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { badgeLabel, badgeWorthShowing, restartCutLine } from "./model";
import {
  installUpdate,
  relaunchIntoUpdate,
  useRestartCut,
  useUpdateState,
} from "./store";

// =============================================================================
// 연결 화면의 업데이트 알림 (ADR-0133 P2, MOMO-606).
//
// The sidebar badge lives behind a successful login, and that is exactly the
// wrong place for this channel's most likely reader. The internal alpha guide
// says out loud that "the server is unreachable when the operator is not at
// their desk", so a tester sitting on the connect screen unable to get in is a
// normal state, not an edge case. If the build that fixes their problem can
// only be announced after they get in, the update channel is useless precisely
// when it matters most.
//
// So the same store drives one quiet inline row here, with the same one click.
// No navigation: there is no 설정 to send them to before they are signed in.
//
// 모양은 같은 자리의 오프라인 · 세션 안내와 한 벌인 로그인 열 안내 줄이다(`LoginNoticeRow`, 위쪽 띠 시안 12-11 B-2 · C-3, #6919).
// =============================================================================

export function UpdateNotice() {
  const state = useUpdateState();
  const cut = useRestartCut(state.kind === "installed");
  const formatMessage = useFormatMessage();
  if (!badgeWorthShowing(state)) return null;

  // 이 맥에서 도는 작업이 있으면 설치를 마쳤다는 말 뒤에 지금 다시 시작할 때 끊길 것을 말한다(#5661).
  const label =
    state.kind === "installed" && cut !== null
      ? formatMessage("settings.updates.badgeInstalledCut", { cut: restartCutLine(cut, formatMessage) })
      : badgeLabel(state, formatMessage);
  if (!label) return null;

  const action =
    state.kind === "available"
      ? { label: formatMessage("settings.updates.updateNow"), run: () => void installUpdate() }
      : state.kind === "installed"
        ? {
            label: formatMessage("settings.updates.restartNow"),
            run: () => void relaunchIntoUpdate(),
          }
        : null;

  return (
    <LoginNoticeRow text={label} actionLabel={action?.label} onAction={action?.run} testId="connect-update-notice" />
  );
}
