import { useQuery } from "@tanstack/react-query";
import { useSession } from "@/app/session";
import { useOffline } from "@/features/common/useOffline";
import { memberFor, useDirectory } from "@/features/workspace/useWorkspace";
import type { PlainMessageKey } from "@momo/core/i18n";
import type { MembershipRole } from "@momo/core/lib/api";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import { externalAgentEntry, type ExternalAgentStart } from "@momo/core/features/hostedAgents/entry";
import { settingsRequest } from "@momo/core/features/settings/api";

// =============================================================================
// 멤버의 개인 바깥 연결 등록 (ADR-0162 증보 14 EN5 · ADR-0229 R87 · R88, 시안 E-6a · E-6a2 · E-6c · E-6f).
//
// 두 길이 있다(#7092): 공간 설정 가방의 불리언 키(없으면 꺼짐, 소유자 · 관리자만 바꿈)와, 멤버가 「내가 지금 등록할 수
// 있는가」 한 값만 읽는 GET. 입구는 둘째 값만 읽는다. 그 값이 참 · 거짓으로 오지 않으면(403 · 404 · 오류 · 읽는 중)
// 미정으로 두고, 코어 `externalAgentEntry`가 미정을 「입구 없음」으로 읽는다. 떴다가 잠기는 줄을 만들지 않는다.
//
// runtime-unverified: 화면 트랙의 서버에는 아직 두 길이 없다. 경로 · 키 · 응답 꼴은 엔진 트랙의 계약 글에서 옮겼다.
// =============================================================================

export const MEMBER_REGISTRATION_SETTINGS_KEY = "member_personal_hosted_connections";

export function personalRegistrationQueryKey(workspaceId: string) {
  return ["hosted-agents", "personal-registration", workspaceId.toLowerCase()] as const;
}

/** 멤버가 읽는 한 값. 참 · 거짓이 아닌 답은 던진다(문이 닫힌 쪽). */
export async function fetchPersonalRegistration(workspaceId: string): Promise<boolean> {
  const body = await settingsRequest<Record<string, unknown>>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me/personal-external-registration`
  );
  if (typeof body.canRegister !== "boolean") throw new Error("canRegister is not a boolean");
  return body.canRegister;
}

/** 가방에서 읽은 스위치. 키가 없거나 불리언 참이 아니면 꺼짐이다(서버가 닫힌 쪽으로 읽는 값). */
export function readMemberRegistration(bag: unknown): boolean {
  if (typeof bag !== "object" || bag === null || Array.isArray(bag)) return false;
  return (bag as Record<string, unknown>)[MEMBER_REGISTRATION_SETTINGS_KEY] === true;
}

type CoreEntry = ReturnType<typeof externalAgentEntry>;
export type ExternalAgentLocked = {
  kind: "locked";
  reasonKey: PlainMessageKey;
  actionKey: PlainMessageKey | null;
};
export type ExternalAgentEntryView =
  | { kind: "hidden" }
  | ExternalAgentLocked
  | Extract<CoreEntry, { kind: "open" }>;

/**
 * 웹(데스크탑) 입구 판정. 역할 · 등록 값의 판정은 코어 그대로이고, 그 밖에 꺼지는 때(E-6f) 둘만 더한다:
 * 이 빌드 · 서버가 바깥 연결을 싣지 않으면 게스트가 아닌 사람에게 잠김, 열린 입구는 오프라인이면 잠김.
 */
export function webExternalAgentEntry(input: {
  role: MembershipRole | undefined;
  registrationEnabled: boolean | undefined;
  provided: boolean;
  offline: boolean;
  start: ExternalAgentStart;
}): ExternalAgentEntryView {
  const { role, registrationEnabled, provided, offline, start } = input;
  if (!provided) {
    return role === undefined || role === "guest"
      ? { kind: "hidden" }
      : { kind: "locked", reasonKey: "aiHub.create.externalOff", actionKey: null };
  }
  const entry = externalAgentEntry({ role, registrationEnabled, device: "desktop", start });
  if (entry.kind === "desktopRequired") return { kind: "hidden" };
  if (entry.kind === "open" && offline) {
    return { kind: "locked", reasonKey: "hostedAgents.entry.offline", actionKey: null };
  }
  return entry;
}

/** 입구 조각(멤버 추가 창 · 멘션 · 새 대화 · 명령 · 코메토 카드)이 부르는 훅. */
export function useExternalAgentEntry(start: ExternalAgentStart): ExternalAgentEntryView {
  const { session, workspaceId } = useSession();
  const { directory } = useDirectory(workspaceId);
  const role = memberFor(directory, session.member.id)?.role;
  const offline = useOffline();
  const provided = isSurfaceProvided("hostedAgentPairing");
  const registration = useQuery({
    queryKey: personalRegistrationQueryKey(workspaceId),
    queryFn: () => fetchPersonalRegistration(workspaceId),
    // 게스트는 서버가 403으로 답하는 값이라 묻지 않는다.
    enabled: provided && role !== undefined && role !== "guest",
    retry: false,
    staleTime: 30_000,
  });
  return webExternalAgentEntry({
    role,
    registrationEnabled: typeof registration.data === "boolean" ? registration.data : undefined,
    provided,
    offline,
    start,
  });
}
