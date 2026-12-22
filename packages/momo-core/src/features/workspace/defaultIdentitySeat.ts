import { ApiError, authedRequest, uuidEq, type RosterMember } from "../../lib/api";
import { record, str } from "../../lib/wire";
import type { PlainMessageKey } from "../../i18n/keys";
import { pluginInstallVerdict } from "../capabilities/serverSurfaces";
import { isDefaultIdentity } from "./avatar";

// =============================================================================
// 코메토 부르기 (#8164 서버 · ADR-0201 증보 KX, 화면 #8182).
//
// Wire contract: `POST /v1/workspaces/{ws}/default-identity` · 몸 `{"confirm": true}`(없어도 됨). 소유자 · 관리자의 앱 세션만.
// 새 워크스페이스는 스스로 앉힌다. 이 길은 그 전에 만든 곳의 것이다.
//
//   1. 다시 부를지 묻는 것은 409 둘(껐음 · 내보냈음)뿐이다. 나머지 거절은 `confirm`이 있어도 거절이라 까닭만 말한다.
//   2. 서버가 이 길을 아는지는 누르기 전에 바꾸는 것 없는 GET으로 묻는다(405면 서 있다, `pluginInstallVerdict`).
//   3. `teamKey: unknown`은 모자란다는 말이 아니다. `missing`일 때만 AI를 붙이라고 한다.
// =============================================================================

export type SeatOutcome = "seated" | "adopted" | "returned" | "already_seated";

export interface SeatResult {
  readonly outcome: SeatOutcome;
  readonly displayName: string;
  /** 팀 AI 키가 없다고 서버가 말했다. */
  readonly keyMissing: boolean;
}

const OUTCOMES: readonly SeatOutcome[] = ["seated", "adopted", "returned", "already_seated"];

function path(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/default-identity`;
}

export async function seatDefaultIdentity(workspaceId: string, confirm: boolean): Promise<SeatResult> {
  const response = await authedRequest(path(workspaceId), {
    method: "POST",
    body: JSON.stringify(confirm ? { confirm: true } : {}),
  });
  const body = record(response.json<unknown>());
  const outcome = OUTCOMES.find((word) => word === str(body, "outcome"));
  if (outcome === undefined) throw new ApiError(502, "unreadable default identity answer");
  return {
    outcome,
    displayName: str(body, "displayName") ?? "",
    keyMissing: str(body, "teamKey") === "missing",
  };
}

/** 이 서버가 부르는 길을 아는가. 아무도 답하지 않으면 던진다(경로에 대한 말이 아니다). */
export async function probeDefaultIdentitySeat(workspaceId: string, signal?: AbortSignal): Promise<boolean> {
  let status: number;
  try {
    status = (await authedRequest(path(workspaceId), { signal })).status;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    status = error.status;
  }
  return pluginInstallVerdict([status]) === "present";
}

/** 내가 코메토를 부를 수 있고 아직 없는가. 명부에 내가 없으면(아직 못 읽었으면) 모르는 것이라 거짓이다. */
export function canCallDefaultIdentity(members: readonly RosterMember[], selfMemberId: string): boolean {
  const role = members.find((member) => uuidEq(member.id, selfMemberId))?.role;
  return (role === "owner" || role === "admin") && !members.some(isDefaultIdentity);
}

export type SeatRefusal =
  /** 이 서버에는 이 길이 없다. */
  | { readonly kind: "absent" }
  /** 사람에게 묻고 `confirm`을 보낸다. */
  | { readonly kind: "ask"; readonly lineKey: PlainMessageKey }
  /** 까닭만 말한다. `retry`면 다시 눌러 볼 만하다. */
  | { readonly kind: "refused"; readonly lineKey: PlainMessageKey; readonly retry: boolean };

const ASK: Readonly<Record<string, PlainMessageKey>> = {
  default_identity_stopped: "directory.callCometto.askStopped",
  default_identity_removed: "directory.callCometto.askRemoved",
};

const REFUSED: Readonly<Record<string, PlainMessageKey>> = {
  default_identity_suspended: "directory.callCometto.refusedSuspended",
  default_identity_banned: "directory.callCometto.refusedBanned",
  team_agent_archived: "directory.callCometto.refusedArchived",
  default_identity_handle_taken: "directory.callCometto.refusedHandle",
};

export function seatRefusal(error: unknown): SeatRefusal {
  if (error instanceof ApiError) {
    const code = error.code ?? "";
    if (error.status === 409) {
      const ask = ASK[code];
      if (ask !== undefined) return { kind: "ask", lineKey: ask };
      const lineKey = REFUSED[code];
      if (lineKey !== undefined) return { kind: "refused", lineKey, retry: false };
    }
    if (error.status === 403) return { kind: "refused", lineKey: "directory.callCometto.refusedRole", retry: false };
    if (error.status === 404 || error.status === 405 || error.status === 501) return { kind: "absent" };
  }
  return { kind: "refused", lineKey: "directory.callCometto.failed", retry: true };
}
