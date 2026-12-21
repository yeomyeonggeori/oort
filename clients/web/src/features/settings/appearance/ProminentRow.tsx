import { useId } from "react";
import { updateAppearance, useAppearance } from "@/design/theme";
import { Switch } from "@/design/ui/switch";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsRow } from "../shell/SettingsRow";

// 선택한 항목 강조 스위치 (AP-2b #4193 · #6602, 시안 8 C9 ②, ADR-0189 증보 1 · 증보 3 D8).
// 자리: 카드 「색상」, 유리 행 아래(청사진 §5.3-a의 페이지 순서).
//
// 값은 `@/design/theme`의 외양 저장소(`prominentActive`, 기본 false)에 그대로 저장하고,
// 루트 속성 `data-prominent-active`가 찍히면 `design/appearance/prominent.css`가 선택한
// 사이드바 줄 · 레일 항목을 주 색 채움 + 그 위 글자색으로 바꾼다. 누르면 곧바로 반영되고
// 저장 버튼은 없다. 합성하는 쪽(`ThemeCard.tsx`)은 고치지 않는다.

/**
 * 이 행이 열려 있다. 슬롯 시험의 「아무것도 안 그린다」 단정에서 빠지고, 이 행을 부르는 합성 쪽 파일은
 * 고치지 않는다.
 */
export const PROMINENT_ROW_OPEN: boolean = true;

export function ProminentRow() {
  const { prominentActive } = useAppearance();
  const formatMessage = useFormatMessage();
  const labelId = useId();
  const descriptionId = useId();

  return (
    <SettingsRow
      label={formatMessage("settings.appearance.prominentActiveLabel")}
      description={formatMessage("settings.appearance.prominentActiveHint")}
      labelId={labelId}
      descriptionId={descriptionId}
      testId="prominent-active-row"
      keep
    >
      <Switch
        checked={prominentActive === true}
        labelledBy={labelId}
        describedBy={descriptionId}
        onCheckedChange={(next) => updateAppearance({ prominentActive: next })}
        testId="prominent-active-toggle"
      />
    </SettingsRow>
  );
}
