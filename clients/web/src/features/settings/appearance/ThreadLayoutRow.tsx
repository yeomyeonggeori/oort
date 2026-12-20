import { useId } from "react";
import {
  DEFAULT_THREAD_LAYOUT_ID,
  THREAD_LAYOUT_IDS,
  type ThreadLayoutId,
} from "@momo/core/design/appearance";
import type { MessageKey } from "@momo/core/i18n";
import { updateAppearance, useAppearance } from "@/design/theme";
import { SegmentedControl, type SegmentOption } from "@/design/ui/segmented-control";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SettingsRow } from "../shell/SettingsRow";

// 스레드 배치 고르기: 나란히(split) · 겹쳐서(focus) (AP-2b #4193 · #6602, 시안 8 C9 ③,
// ADR-0186 증보 v10 C10-2 · ADR-0189 증보 1 · 증보 3 D8).
// 자리: 카드 「대화 표시」 맨 아래.
//
// 값은 `@/design/theme`의 외양 저장소(`threadLayout`, 기본 `"split"`)에 그대로 저장하고,
// 루트 속성 `data-thread-layout`이 `"focus"`로 찍히면 `design/appearance/thread-layout.css`가
// 창 폭과 무관하게 스레드 · 작업 판을 겹쳐 연다. `"split"`은 지금 동작 그대로(900px 미만에서
// 저절로 겹침)이고 줄의 설명이 그 사실을 말한다. 합성하는 쪽(`DisplayPrefs.tsx`)은 고치지 않는다.

/**
 * 이 행이 열려 있다. 슬롯 시험의 「아무것도 안 그린다」 단정에서 빠지고, 이 행을 부르는 합성 쪽 파일은
 * 고치지 않는다.
 */
export const THREAD_LAYOUT_ROW_OPEN: boolean = true;

const LAYOUT_LABEL_KEY = {
  split: "settings.appearance.threadLayoutSplit",
  focus: "settings.appearance.threadLayoutFocus",
} as const satisfies Record<ThreadLayoutId, MessageKey>;

export function ThreadLayoutRow() {
  const { threadLayout } = useAppearance();
  const formatMessage = useFormatMessage();
  const labelId = useId();
  const descriptionId = useId();
  const options: readonly SegmentOption<ThreadLayoutId>[] = THREAD_LAYOUT_IDS.map((value) => ({
    value,
    label: formatMessage(LAYOUT_LABEL_KEY[value]),
  }));

  return (
    <SettingsRow
      label={formatMessage("settings.appearance.threadLayoutLabel")}
      description={formatMessage("settings.appearance.threadLayoutHint")}
      labelId={labelId}
      descriptionId={descriptionId}
      testId="thread-layout-row"
    >
      <SegmentedControl
        legend={formatMessage("settings.appearance.threadLayoutLabel")}
        name="thread-layout"
        options={options}
        value={threadLayout ?? DEFAULT_THREAD_LAYOUT_ID}
        onValueChange={(next) => updateAppearance({ threadLayout: next })}
        testId="thread-layout-choice"
      />
    </SettingsRow>
  );
}
