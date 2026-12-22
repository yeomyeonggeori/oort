import { Suspense, lazy, useMemo, useState } from "react";
import { Button } from "@/design/ui/button";
import { MY_THEMES_CARD_TEST_ID } from "./myThemeIds";
import { APPEARANCE_SECTION_ID } from "./appearanceSections";
import { SettingsSection } from "../shell/SettingsSection";
import { SettingsRow } from "../shell/SettingsRow";
import { USER_THEME_MAX } from "@momo/core/design/userTheme";
import { useUserThemes } from "@/design/userThemes";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// 카드 「내 테마」(꾸미기 CZ-2 #6186, 시안 4 C2 · 옛 이슈 #4192의 앞 절반). 설정 › 모양의 맨 아래 카드다.
//
// 저장한 내 테마의 타일(고르면 바로 적용) · 「새로 만들기」 · 타일마다 메뉴(고치기 · 이름 바꾸기 · 지우기)와, 그 자리에서 펼쳐지는
// 편집기(색 열 가지 · 라이트 값 · 다크 값 · 미리보기 · 저장)다. 몸통은 **지연 청크**다(파생 엔진을 끌고 온다, `ThemeStyleRow`와 같은
// 까닭). 청크를 받는 동안은 같은 높이의 중립 판이, 받지 못하면 한 줄이 선다. 합성하는 쪽(`../AppearanceSection.tsx`)은
// 건드리지 않는다. 내보내기 · 가져오기는 다음 칸(테마 파일 CZ-3)이 이 카드에 더한다.

/** 이 카드를 열었다(#6186). 슬롯 시험의 「아무것도 안 그린다」 단정에서 빠지고, 꾸미기 지도의 `myThemes`가 live다. */
export const MY_THEMES_CARD_OPEN: boolean = true;

/** 몸통을 받는 동안의 중립 판: 「새로 만들기」 단추 한 줄 높이다(빈 카드와 높이가 비슷해 받은 뒤 아래가 크게 밀리지 않는다). */
function Pending() {
  return (
    <div className="settings-row" data-stack="" data-testid={MY_THEMES_CARD_TEST_ID.row}>
      <span aria-hidden="true" className="block h-control-lg w-action rounded-lg bg-surface-muted" data-testid="my-themes-pending" />
    </div>
  );
}

function Unavailable({ onRetry }: { onRetry: () => void }) {
  const t = useFormatMessage();
  return (
    <SettingsRow label={t("settings.myTheme.loadError")} plain role="alert" testId={MY_THEMES_CARD_TEST_ID.row}>
      <Button type="button" variant="secondary" size="sm" onClick={onRetry} data-testid="my-themes-retry">
        {t("settings.myTheme.retry")}
      </Button>
    </SettingsRow>
  );
}

export function MyThemesCard() {
  const t = useFormatMessage();
  const themes = useUserThemes();
  // 받지 못한 import는 던지는 대신 까닭과 「다시 시도」를 낸다(설정 화면 전체가 무너지지 않는다). 다시 시도는 새 import를 건다.
  const [attempt, setAttempt] = useState(0);
  const MyThemesBody = useMemo(
    () =>
      lazy(() =>
        import("./MyThemesBody").catch(() => ({ default: () => <Unavailable onRetry={() => setAttempt((n) => n + 1)} /> }))
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 「다시 시도」마다 새 지연 부품을 만든다.
    [attempt]
  );
  return (
    <SettingsSection
      id={APPEARANCE_SECTION_ID.myThemes}
      title={t("settings.myTheme.title")}
      description={t("settings.myTheme.description")}
      action={
        <span className="text-meta text-ink-muted" data-numeric="" data-testid={MY_THEMES_CARD_TEST_ID.count}>
          {t("settings.myTheme.count", { count: themes.length, max: USER_THEME_MAX })}
        </span>
      }
      testId={MY_THEMES_CARD_TEST_ID.card}
    >
      <Suspense fallback={<Pending />}>
        <MyThemesBody />
      </Suspense>
    </SettingsSection>
  );
}
