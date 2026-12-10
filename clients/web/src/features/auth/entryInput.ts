// 한 칸 판별 정본은 `@momo/core/features/auth/entryInput`에 있다(#6728).
// 웹과 폰이 같은 규칙·표본 표를 쓰도록 코어로 옮기고 기존 웹 import 경로를 그대로 잇는다.
export {
  classifyEntry,
  pickEntryToken,
  serverLabel,
  type EntryDecision,
} from "@momo/core/features/auth/entryInput";
