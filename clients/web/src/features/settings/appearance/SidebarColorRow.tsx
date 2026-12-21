import { Suspense, lazy } from "react";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsRow } from "../shell/SettingsRow";

// 사이드바 색 (꾸미기 CZ-2 #6186, 시안 4 C2의 「배경」 카드 줄). 자리: 카드 「배경」, 배경화면 아래.
//
// 테마를 만들지 않고 사이드바 뒤의 띠만 바꾼다. 값은 지금 모양의 모드별 덮어쓰기(`overrides.<mode>.band`)이고, 내 테마
// 편집기의 「사이드바」 줄과 같은 값이다(편집기는 이 값에서 시작하고, 저장하면 테마에 접혀 들어간다). 띠 위 글자색은 엔진이
// 띠의 밝기 쪽으로 4.5를 맞추고, 강조색이 띠 위 3:1을 못 넘으면 저장하지 않고 까닭을 말한다. 판정은 파생 엔진이 하므로 몸통은
// **지연 청크**다(`ThemeStyleRow`와 같은 까닭). 값은 `@/design/theme`의 `updateAppearance` · `useAppearance`로 쓰고 읽는다.

/** 이 행을 열었다(#6186). 슬롯 시험의 「아무것도 안 그린다」 단정에서 빠지고, 꾸미기 지도의 `sidebarColor`가 live다. */
export const SIDEBAR_COLOR_ROW_OPEN: boolean = true;

export const SIDEBAR_COLOR_ROW_TEST_ID = "sidebar-color-row";

function Pending() {
  const t = useFormatMessage();
  return <SettingsRow label={t("settings.sidebarColor.label")} description={t("settings.sidebarColor.hint")} testId={SIDEBAR_COLOR_ROW_TEST_ID} />;
}

function Unavailable() {
  const t = useFormatMessage();
  return (
    <SettingsRow
      label={t("settings.sidebarColor.label")}
      description={<span className="text-danger">{t("settings.sidebarColor.loadError")}</span>}
      role="alert"
      testId={SIDEBAR_COLOR_ROW_TEST_ID}
    />
  );
}

// 받지 못한 import는 던지는 대신 까닭 한 줄을 낸다(설정 화면 전체가 무너지지 않는다).
const SidebarColorBody = lazy(() => import("./SidebarColorBody").catch(() => ({ default: Unavailable })));

export function SidebarColorRow() {
  return (
    <Suspense fallback={<Pending />}>
      <SidebarColorBody />
    </Suspense>
  );
}
