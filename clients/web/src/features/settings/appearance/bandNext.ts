import type { PlainMessageKey } from "@momo/core/i18n";
import type { RowReason } from "@momo/core/design/userThemeDerive";

/**
 * 사이드바 띠가 거절됐을 때 까닭 뒤에 붙는 다음 길 한 줄(#6186): 강조색 때문이면 강조색 · 밝기를, 대비를 만들 수 없으면 밝기를
 * 바꿔 보라고 한다. 편집기의 「사이드바」 줄과 설정의 「사이드바 색」 줄이 같은 말을 한다. 다른 까닭은 없다.
 */
export function bandNextKey(reason: RowReason | null | undefined): PlainMessageKey | null {
  if (reason === "band") return "settings.myTheme.reasonBandNext";
  if (reason === "unreachable") return "settings.myTheme.reasonUnreachableBandNext";
  return null;
}
