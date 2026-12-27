// =============================================================================
// 「나에게 필요한 일」 수 (#3337, 사이드바·알림 시안 §1.1). 순수 판정.
//
// 이 수는 인박스의 배지·헤더, 레일 배지, 이후 독 배지·접힘 합산 알약이 **모두**
// 같은 값을 읽는 단일 출처다. 화면마다 자기 합을 갖는 순간 레일은 3, 인박스는 4를
// 말하기 시작한다(#2776 이전의 `useMentionCount`만 센 배지가 그 사고였다).
//
// 정의 (네 출처의 합, 각 출처 안에서 id로 중복 제거):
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
}

export interface NeedsMe {
  approvals: number;
  panes: number;
  mentions: number;
  arrivals: number;
  total: number;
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
  return { approvals, panes, mentions, arrivals, total: approvals + panes + mentions + arrivals + joined + reports };
}
