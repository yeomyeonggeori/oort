import type { KeyAttentionCard } from "./keyAttention";
import { isTeamMemoryAdminRole } from "../memory/agentGrantsModel";
import type { TeamMemoryAdminNotice } from "./serverInbox";
import { projectSignalInboxItems, type ProjectSignalInboxOptions, type ServerInboxSignalItem } from "./signalInbox";

// =============================================================================
// 「나에게 필요한 일」 수 (#3337, 사이드바·알림 시안 §1.1). 순수 판정.
//
// 이 수는 인박스의 배지·헤더, 레일 배지, 이후 독 배지·접힘 합산 알약이 **모두**
// 같은 값을 읽는 단일 출처다. 화면마다 자기 합을 갖는 순간 레일은 3, 인박스는 4를
// 말하기 시작한다(#2776 이전의 `useMentionCount`만 센 배지가 그 사고였다).
//
// 정의 (각 출처 안에서 id로 중복 제거):
//   ① 결정 대기: 내가 결정할 수 있는 대기 승인(승인 id로 센다)과 내가 확인할 차례인 업무(단계 id로 센다,
//      #8202). 둘 다 「결정으로만 닫히는 일」이라 한 수(`approvals`)다.
//   ② 응답 필요: 이 기기(데스크탑)의 로컬 칸 중 입력을 기다리는 칸. 칸 id로 센다.
//      「끝남」은 일어난 일이지 해야 할 일이 아니므로 세지 않는다.
//   ③ 안 읽은 멘션: 서버 read-state 투영의 멘션 수(서버가 센 수를 그대로).
//   ④ 나에게 온 업무: 맡음 · 되돌아옴 · 프로젝트에 들어감(ADR-0236 증보 `#work-arrivals` 가4). 누르면 바로 답하는 일이 아니라서 ①의
//      「응답 필요」에는 넣지 않고 따로 센다. 접혀서 안 보이는 줄도 센다.
//   ⑤ 내가 초대해 들어온 에이전트 가운데 아직 안 읽은 알림(#8079, 알림 id로 센다). 멘션과 같은 줄이라 함께 센다.
//      합에만 든다: 읽음으로 닫히는 일이라 「결정으로만 닫히는 일」(`approvals`)에도, 받아야 닫히는 ④에도 섞지 않는다.
//   ⑥ 처리함에 열려 있는 신고(ADR-0241 D11, 관리자와 소유자만). 서버가 나에게 보이는 것만 센 수를 그대로 쓴다. ⑤처럼 합에만 든다.
//   ⑦ 나에게 온 신호와 아직 안 읽은 팀 기억 알림(#8126). 인박스의 「처리할 일」에 줄로 서는 것이라 함께 센다: 답할 것의 수는 인박스 한 곳에
//      있고(ADR-0222 K8), 그 수가 같은 이름의 묶음과 다르면 하나는 거짓이다.
//   ⑧ 설치 운영자의 키 만료 안내는 키 수와 관계없이 한 장이다. 폰 홈에는 올리지 않는다.
// 「처리할 일」 칩과 묶음의 수는 이 가운데 ① ② ④ ⑦ ⑧이다(`needsMeTodo`). 멘션과 신고는 제 칩이 센다.
// 리마인더는 인박스 탭의 일이지만 이 수에는 넣지 않는다(결재 범위: 승인·확인+응답 필요+멘션+온 업무+들어온 에이전트).
//
// 일반 안 읽음(호박 알약)과 활동(일어난 일 기록)은 이 수에 들어오지 않는다.
// =============================================================================

export interface NeedsMeInput {
  /** 내가 결정할 수 있는 대기 승인의 id. 같은 id가 두 번 와도 한 번만 센다. */
  decidableApprovalIds: readonly string[];
  /** 내 확인을 기다리는 업무의 단계 id(서버 인박스의 `workConfirmations`). 주지 않으면 없는 것이다. */
  workConfirmationIds?: readonly string[];
  /** 입력을 기다리는(waiting) 로컬 칸의 id. 웹에서는 빈 배열이다. */
  waitingPaneIds: readonly string[];
  /** 서버가 센 안 읽은 멘션 합. */
  unreadMentions: number;
  /** 나에게 온 업무의 줄 열쇠(`workArrivalKey`). 주지 않으면 없는 것이다. */
  workArrivalKeys?: readonly string[];
  /** 안 읽은 「초대를 받고 들어왔어요」 알림의 id. 주지 않으면 없는 것이다. */
  unreadArrivalIds?: readonly string[];
  /** 내가 볼 수 있는 열린 신고의 수. 주지 않으면 없는 것이다. */
  openReports?: number;
  /** 나에게 온 신호와 안 읽은 팀 기억 알림의 id(`waitingSignalIds` · `waitingNoticeIds`). 주지 않으면 없는 것이다. */
  signalIds?: readonly string[];
  noticeIds?: readonly string[];
  /** 팀 AI 키에 관해 운영자가 볼 한 장(`keyInboxCard`). */
  keyCard?: KeyAttentionCard | null;
}

export interface NeedsMe {
  approvals: number;
  panes: number;
  mentions: number;
  arrivals: number;
  /** 나에게 온 신호, 안 읽은 팀 기억 알림, 팀 키 안내. */
  signals: number;
  keyCard?: KeyAttentionCard;
  total: number;
}

/** 「처리할 일」의 수. 칩과 묶음 머리가 같은 것을 센다. */
export function needsMeTodo(needs: Pick<NeedsMe, "approvals" | "arrivals"> & Partial<Pick<NeedsMe, "panes" | "signals">>): number {
  return needs.approvals + needs.arrivals + (needs.panes ?? 0) + (needs.signals ?? 0);
}

/** 아직 사람을 기다리는 신호. 인박스의 줄과 같은 판정이다(담당 · 채널 접근 · 끝났는가). */
export function waitingSignalIds(signals: readonly ServerInboxSignalItem[], options: ProjectSignalInboxOptions): string[] {
  return projectSignalInboxItems(signals, options).flatMap((signal) => (signal.settled ? [] : [signal.signalId]));
}

/** 아직 안 읽은 팀 기억 알림. 관리자에게만 줄이 서므로 관리자에게만 센다. */
export function waitingNoticeIds(
  notices: readonly TeamMemoryAdminNotice[],
  viewer: { provided: boolean; rosterReady: boolean; role: Parameters<typeof isTeamMemoryAdminRole>[0] }
): string[] {
  if (!viewer.provided || !viewer.rosterReady || !isTeamMemoryAdminRole(viewer.role)) return [];
  const ask = agentDefaultAsk(notices);
  return [
    ...(ask ? [ask.id] : []),
    ...notices.flatMap((notice) =>
      notice.kind === "teammate_call_enabled" && notice.readAtMs === null ? [notice.id] : []
    ),
  ];
}

export function needsMe(input: NeedsMeInput): NeedsMe {
  const approvals = new Set(input.decidableApprovalIds).size + new Set(input.workConfirmationIds ?? []).size;
  const panes = new Set(input.waitingPaneIds).size;
  const mentions =
    Number.isFinite(input.unreadMentions) && input.unreadMentions > 0
      ? Math.floor(input.unreadMentions)
      : 0;
  const arrivals = new Set(input.workArrivalKeys ?? []).size;
  const joined = new Set(input.unreadArrivalIds ?? []).size;
  const reports = input.openReports ?? 0;
  const signals = new Set(input.signalIds ?? []).size + new Set(input.noticeIds ?? []).size + (input.keyCard ? 1 : 0);
  const todo = { approvals, panes, arrivals, signals, ...(input.keyCard ? { keyCard: input.keyCard } : {}) };
  return { ...todo, mentions, total: needsMeTodo(todo) + mentions + joined + reports };
}

export function agentDefaultAsk(notices: readonly TeamMemoryAdminNotice[] = []) {
  return notices.find((notice) => notice.kind === "agent_default_ask" && notice.readAtMs === null);
}

export function visibleMemoryNotices(
  notices: readonly TeamMemoryAdminNotice[], tab: string, allowed: boolean
): TeamMemoryAdminNotice[] {
  if (!allowed) return [];
  return notices.filter((notice) => {
    if (notice.kind === "agent_default_ask" || notice.kind === "rollout_required") return false;
    if (tab === "unread") return notice.readAtMs === null;
    if (tab === "task" || tab === "needs-action") return notice.kind === "teammate_call_enabled";
    return tab === "all";
  });
}
