/**
 * 새 소식을 물을 때 사람이 쓰는 말 (ADR-0230 증보 2026-12-30, #8097). 견주는 법은 `helpTopics.ts`의 `aliases`와 같다.
 * 서버는 자기 판까지의 소식 가운데 가장 새로운 둘만 이 말로 찾히게 한다.
 */
export const NEWS_ALIASES: readonly string[] = [
  "새 기능",
  "새로운 기능",
  "신기능",
  "새 소식",
  "새로 뭐",
  "새로 생",
  "새로 나",
  "새로 들어",
  "뭐가 새로",
  "뭐 바뀌",
  "뭐가 바뀌",
  "바뀐 거",
  "바뀐 것",
  "바뀐 점",
  "달라진",
  "업데이트",
  "패치 노트",
  "릴리스 노트",
  "이번 판",
  "최근 변경",
  "what's new",
  "whats new",
  "new feature",
  "new features",
  "update",
  "release notes",
  "changelog",
  "recent changes",
];
