import { workViewOf } from "@momo/core/features/workbench/workTab";

// 프로젝트 화면의 주소 (#8202). 모두 `/work` 위에 선다: `?project=<id>`가 그 프로젝트의 목록(`&tab=team`은 사람과 에이전트),
// `?view=now`가 「하고 있는 일」, `?view=people`이 「사람」(`&person=<id>`는 한 사람)이다. 어느 주소에나 `&item=<번호>`를 붙이면 그 화면 곁에
// 업무 하나의 판이 열린다. `who`는 옛 화면의 열쇠라 쓰지 않는다.

export const projectPath = (id: string) => `/work?project=${encodeURIComponent(id.toLowerCase())}`;
export const projectTeamPath = (id: string) => `${projectPath(id)}&tab=team`;
/** 설정의 「명령줄·AI 도구」. 이 프로젝트를 고른 채로 연다. */
export const projectToolsPath = (id: string) => `/settings?section=devTools&project=${encodeURIComponent(id.toLowerCase())}`;
export const projectFlowPath = (id: string) => `${projectPath(id)}&tab=flow`;
/** 지금 화면을 그대로 두고 업무 하나를 연다. null은 판을 닫는다. */
export function itemPath(search: string, number: number | null): string {
  const params = new URLSearchParams(search);
  if (number === null) params.delete("item");
  else params.set("item", String(number));
  const query = params.toString();
  return query === "" ? "/work" : `/work?${query}`;
}
/** 주소의 번호. 1 이상의 정수가 아니면 판이 없다. */
export function itemOf(params: URLSearchParams): number | null {
  const raw = params.get("item") ?? "";
  return /^[1-9][0-9]{0,14}$/.test(raw) ? Number(raw) : null;
}
/** 판을 열며 바로 「수정 요청」의 까닭 칸을 세운다. 주소에 남기지 않는다. */
export const returningState = { returning: true } as const;

export const PEOPLE_PATH = "/work?view=people";
export const personPath = (id: string) => `${PEOPLE_PATH}&person=${encodeURIComponent(id.toLowerCase())}`;
/** 지금까지의 업무 화면(채널에서 맡긴 일). 옛 주소 그대로라 어느 서버에서나 그 화면이다. */
export const CHANNEL_WORK_PATH = "/work?who=mine";
/** 프로젝트를 열며 새 업무 줄을 세운다. 주소에 남기지 않는다. */
export const composeState = { newWork: true } as const;

/** `none`은 프로젝트 화면의 주소가 아니다(카드 · 옛 거르기 · 세션 · 터미널). 그 주소들은 묻지 않고 지금 화면이 받는다. */
export function projectAddress(search: string, state: unknown): "none" | "home" | "asked" {
  const params = new URLSearchParams(search);
  if (params.has("project") || params.has("item") || ["now", "people"].includes(params.get("view") ?? "")) return "asked";
  if (workViewOf(search) !== "jobs" || ["card", "who", "view"].some((key) => params.has(key))) return "none";
  // 작업 콘솔에서 「작업으로」 돌아오면 보던 줄로 돌아간다.
  return (state as { restoreWork?: unknown } | null)?.restoreWork === true ? "none" : "home";
}

/** The same work project, with a running terminal selected only by its opaque id. */
export function panesPath(projectId: string | null, paneId?: string) {
  const page = projectId === null ? "/work?view=panes" : projectPath(projectId) + "&view=panes";
  return paneId === undefined ? page : page + "&pane=" + encodeURIComponent(paneId);
}
