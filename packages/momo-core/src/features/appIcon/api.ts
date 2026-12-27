import { settingsRequest } from "../settings/api";

/**
 * 앱 아이콘을 부탁할 수 있는 에이전트들(ADR-0240 D1). 답은 `appIconMakersFrom`이 읽는다. 아이콘을 만들지 않는 서버는 400, 이 길을
 * 모르는 서버는 404, 게스트는 403으로 던진다: 어느 쪽이든 「만들기」는 서지 않는다.
 */
export function fetchAppIconMakers(workspaceId: string): Promise<unknown> {
  return settingsRequest<unknown>(`/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/makers?for=app_icon`);
}
