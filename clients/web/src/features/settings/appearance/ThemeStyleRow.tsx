import { Suspense, lazy } from "react";
import { useFormatMessage } from "../../../i18n/useFormatMessage";
import { SettingsRow } from "../shell/SettingsRow";

// 테마 스타일 행: 늘 펴진 갤러리 격자 (AP-1a #4186 자리표시, AP-1b #4188이 채우고, #5783이 접힌 행을 걷었다).
// 자리: 카드 「색상」, 색 모드 바로 아래. 합성하는 쪽(이 행을 부르는 카드)은 건드리지 않는다.
//
// 갤러리는 **지연 청크**다. 카탈로그 씨앗 표와 파생 엔진이 함께 실려서 메인 번들에 넣지 않는다
// (번들 예산: `gate:theme-bundle`, 테마 지연 청크 ≤ 40KB · 메인 청크 증가 ≤ 2KB). 청크를 받는 동안은 같은 라벨의
// 행과 중립 막대 자리(안내 한 줄 + 격자 높이 상한만큼의 판)가 서서, 청크가 와도 아래 강조색·미리보기 행이 밀리지 않는다.
// 청크를 받지 못하면(오프라인) 한 줄로 말한다.

/** 이 행을 열었다(AP-1b). 슬롯 시험(`appearanceSlots.test.tsx`)의 「아무것도 안 그린다」 단정에서 빠진다. */
export const THEME_STYLE_ROW_OPEN: boolean = true;

/** 행의 라벨과 설명 키. 갤러리(지연 청크)도 같은 글을 쓴다: 값은 저마다 적고 타입으로 맞춘다(두 곳에서 어긋나지 않게). */
export const ROW_LABEL_KEY = "settings.themeCard.styleLabel" as const;
export const ROW_DESCRIPTION_KEY = "settings.themeCard.styleDescription" as const;

function Pending() {
  const formatMessage = useFormatMessage();
  return (
    <SettingsRow
      label={formatMessage(ROW_LABEL_KEY)}
      description={<span className="block text-balance">{formatMessage(ROW_DESCRIPTION_KEY)}</span>}
      testId="theme-style-row-pending"
      stack
    >
      {/* 펴진 갤러리(`ThemeGallery`)와 같은 배치: 안내 한 줄 자리 + 격자 높이 상한만큼의 중립 판. 글자도 반짝임도 없다. */}
      <span aria-hidden="true" className="theme-gallery-region">
        <span className="theme-gallery-skeleton-hint" />
        <span className="theme-gallery-skeleton" />
      </span>
    </SettingsRow>
  );
}

function Unavailable() {
  const formatMessage = useFormatMessage();
  return (
    <SettingsRow
      label={formatMessage(ROW_LABEL_KEY)}
      description={formatMessage("settings.themeCard.styleUnavailable")}
      role="alert"
      testId="theme-style-row-failed"
    />
  );
}

// 받지 못한 import는 던지는 대신 안내 행을 낸다(설정 화면 전체가 무너지지 않는다).
const ThemeGallery = lazy(() =>
  import("./ThemeGallery").catch(() => ({ default: Unavailable }))
);

export function ThemeStyleRow() {
  return (
    <Suspense fallback={<Pending />}>
      <ThemeGallery />
    </Suspense>
  );
}
