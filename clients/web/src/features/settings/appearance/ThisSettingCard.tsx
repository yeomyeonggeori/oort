import { Suspense, lazy, useMemo, useState } from "react";
import { Button } from "@/design/ui/button";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsRow } from "../shell/SettingsRow";
import { SettingsSection } from "../shell/SettingsSection";
import { THIS_SETTING_TEST_ID } from "./thisSettingIds";
import { APPEARANCE_SECTION_ID } from "./appearanceSections";

// 카드 「이 세팅」(#6243, 시안 20 S2 · S3, ADR-0186 증보 2026-12-03 A C10-21). 설정 › 모양의 맨 위 카드다.
//
// 지금 모양 전체를 파일 하나(`.oort-theme.json`)로 내보내고, 파일을 골라 가져오기 창에서 확인한 뒤 적용한다. 몸통은 **지연 청크**다
// (바탕 이름 · 색 판정이 파생 엔진을 끌고 온다, `MyThemesCard`와 같은 까닭). 받는 동안은 같은 높이의 중립 줄이 선다.
// 공유하기(#6244) · 입어 보기(#6245) · 내 기기끼리 맞추기(#6246)는 그 칸들이 이 카드에 더한다.

function Pending() {
  return (
    <div className="settings-row" data-testid={THIS_SETTING_TEST_ID.row}>
      <span aria-hidden="true" className="block h-control-lg w-action rounded-lg bg-surface-muted" data-testid="this-setting-pending" />
    </div>
  );
}

function Unavailable({ onRetry }: { onRetry: () => void }) {
  const t = useFormatMessage();
  return (
    <SettingsRow label={t("settings.myTheme.loadError")} plain role="alert" testId={THIS_SETTING_TEST_ID.row}>
      <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
        {t("settings.myTheme.retry")}
      </Button>
    </SettingsRow>
  );
}

export function ThisSettingCard() {
  const t = useFormatMessage();
  const [attempt, setAttempt] = useState(0);
  const Body = useMemo(
    () =>
      lazy(() =>
        import("./ThisSettingBody").catch(() => ({ default: () => <Unavailable onRetry={() => setAttempt((n) => n + 1)} /> }))
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 「다시 시도」마다 새 지연 부품을 만든다.
    [attempt]
  );
  return (
    <SettingsSection
      id={APPEARANCE_SECTION_ID.thisSetting}
      title={t("settings.thisSetting.title")}
      description={t("settings.thisSetting.description")}
      testId={THIS_SETTING_TEST_ID.card}
    >
      <Suspense fallback={<Pending />}>
        <Body />
      </Suspense>
    </SettingsSection>
  );
}
