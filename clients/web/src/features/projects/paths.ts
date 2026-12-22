import { workViewOf } from "@momo/core/features/workbench/workTab";

// 프로젝트 화면의 주소 (#8202). 모두 `/work` 위에 선다: `?project=<id>`가 그 프로젝트의 목록(`&tab=team`은 사람과 에이전트),
// `?view=now`가 「하고 있는 일」, `?view=people`이 「사람」(`&person=<id>`는 한 사람)이다. `who`는 옛 화면의 열쇠라 쓰지 않는다.

export const projectPath = (id: string) => `/work?project=${encodeURIComponent(id.toLowerCase())}`;
export const projectTeamPath = (id: string) => `${projectPath(id)}&tab=team`;
export const PEOPLE_PATH = "/work?view=people";
export const personPath = (id: string) => `${PEOPLE_PATH}&person=${encodeURIComponent(id.toLowerCase())}`;
/** 지금까지의 업무 화면(채널에서 맡긴 일). 옛 주소 그대로라 어느 서버에서나 그 화면이다. */
export const CHANNEL_WORK_PATH = "/work?who=mine";
/** 프로젝트를 열며 새 업무 줄을 세운다. 주소에 남기지 않는다. */
export const composeState = { newWork: true } as const;

/** `none`은 프로젝트 화면의 주소가 아니다(카드 · 옛 거르기 · 세션 · 터미널). 그 주소들은 묻지 않고 지금 화면이 받는다. */
export function projectAddress(search: string, state: unknown): "none" | "home" | "asked" {
  const params = new URLSearchParams(search);
  if (params.has("project") || ["now", "people"].includes(params.get("view") ?? "")) return "asked";
  if (workViewOf(search) !== "jobs" || ["card", "who", "view"].some((key) => params.has(key))) return "none";
  // 작업 콘솔에서 「작업으로」 돌아오면 보던 줄로 돌아간다.
  return (state as { restoreWork?: unknown } | null)?.restoreWork === true ? "none" : "home";
}
