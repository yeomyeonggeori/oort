import { beforeAll, describe, expect, it } from "vitest";
import { createMessageService, loadMessageCatalog, type LocaleService } from "../../i18n";
import { normalizeMessageFromWire, type Approval, type Channel, type Message, type RosterMember } from "../../lib/api";
import { agentCallItem } from "../inbox/agentCallItem";
import { taskEntry } from "../inbox/mailbox";
import { approvalItem } from "../inbox/model";
import { needsMe } from "../inbox/needsMe";
import { conversationLineFromFrame, conversationLineFromMessage, conversationLineText } from "../sidebar/latest";
import { agentCardModel } from "../timeline/agentCardModel";
import { agentCallView, foldAgentCalls, notDeliveredNoticeKey } from "../timeline/agentCall";
import { emptyTimeline, reconcileMessages } from "../timeline/model";
import { makeDirectory } from "../workspace/directory";
import { approvalRowControl, awaitedApprovalId, canDecideApproval, decidableApprovalIds } from "./canDecide";
import { channelAsks } from "./channelAsks";

const NOW = 1_800_000_000_000;
const WS = "00000000-0000-7000-8000-000000000001";
const CH_DM = "00000000-0000-7000-8000-000000000010";
const CH_TEAM = "00000000-0000-7000-8000-000000000011";

const CALLER = "00000000-0000-7000-8000-000000000101";
const PEER = "00000000-0000-7000-8000-000000000102";
const ADMIN = "00000000-0000-7000-8000-000000000103";
const MEMBER = "00000000-0000-7000-8000-000000000104";
const GUEST = "00000000-0000-7000-8000-000000000105";
const AGENT = "00000000-0000-7000-8000-000000000201";

const VIEWERS = [
  { id: CALLER, label: "dm-caller", role: "member" as const },
  { id: PEER, label: "dm-target", role: "member" as const },
  { id: ADMIN, label: "admin", role: "admin" as const },
  { id: MEMBER, label: "member", role: "member" as const },
  { id: GUEST, label: "guest", role: "guest" as const },
] as const;

const rosterMember = (
  id: string,
  displayName: string,
  kind: "human" | "agent" = "human",
  role: RosterMember["role"] = "member"
): RosterMember => ({
  id,
  workspaceId: WS,
  kind,
  role,
  status: "active",
  displayName,
  handle: displayName.toLowerCase(),
  channelCount: 1,
  channelIds: [CH_DM, CH_TEAM],
  capabilities: [],
  createdAtMs: 0,
  updatedAtMs: 0,
});

const directory = makeDirectory([
  rosterMember(CALLER, "회원A"),
  rosterMember(PEER, "회원B"),
  rosterMember(ADMIN, "관리자", "human", "admin"),
  rosterMember(MEMBER, "일반멤버", "human", "member"),
  rosterMember(GUEST, "손님", "human", "guest"),
  rosterMember(AGENT, "코메토", "agent"),
]);

const channels = [
  { id: CH_DM, workspaceId: WS, kind: "dm", muted: false, memberIds: [CALLER, PEER] },
  { id: CH_TEAM, workspaceId: WS, kind: "public", name: "일반", muted: false, memberIds: [CALLER, PEER, ADMIN, MEMBER, GUEST] },
] as unknown as Channel[];

const makeApproval = (over: Partial<Approval> = {}): Approval => ({
  id: "ap-1",
  workspaceId: WS,
  runId: "run-1",
  channelId: CH_TEAM,
  requestedBy: AGENT,
  actionType: "workspace_action",
  status: "pending",
  createdAtMs: NOW - 60_000,
  expiresAtMs: NOW + 600_000,
  decisionMode: "open",
  ...over,
});

let ko: LocaleService["formatMessage"];
beforeAll(async () => {
  ko = createMessageService({ messageLocale: "ko-KR", catalog: await loadMessageCatalog("ko-KR") }).formatMessage;
});

describe("승인 결정 자격 단일 판정 표", () => {
  const cases: readonly {
    kind: string;
    approvalFor: (viewerId: string) => Approval;
    expectedDeciders: readonly string[];
  }[] = [
    {
      kind: "dm.agent.admit (대화 에이전트 부르기)",
      approvalFor: (viewerId) =>
        makeApproval({
          channelId: CH_DM,
          workspaceActionId: "dm.agent.admit",
          pinnedTargetId: PEER,
          canDecide: viewerId === PEER,
          isReversible: true,
        }),
      expectedDeciders: [PEER],
    },
    {
      kind: "channel.create (관리자 전용 행동)",
      approvalFor: (viewerId) =>
        makeApproval({
          workspaceActionId: "channel.create",
          canDecide: viewerId === ADMIN,
          isReversible: true,
        }),
      expectedDeciders: [ADMIN],
    },
    {
      kind: "member.avatar.set (본인만 결정)",
      approvalFor: (viewerId) =>
        makeApproval({
          workspaceActionId: "member.avatar.set",
          pinnedTargetId: CALLER,
          canDecide: viewerId === CALLER,
          isReversible: true,
        }),
      expectedDeciders: [CALLER],
    },
    {
      kind: "tool_call (대화 참여자 모두 결정)",
      approvalFor: (viewerId) =>
        makeApproval({
          actionType: "tool_call",
          toolName: "work.session.end",
          decisionMode: "inline",
          canDecide: viewerId !== GUEST,
          isReversible: false,
        }),
      expectedDeciders: [CALLER, PEER, ADMIN, MEMBER],
    },
    {
      kind: "work.spawn (개인 호스트 주인만)",
      approvalFor: (viewerId) =>
        makeApproval({
          actionType: "work.spawn",
          decisionMode: "open",
          canDecide: viewerId === MEMBER,
        }),
      expectedDeciders: [MEMBER],
    },
    {
      kind: "기한 만료 대기 줄 (모두 불가)",
      approvalFor: () =>
        makeApproval({
          actionType: "tool_call",
          canDecide: false,
        }),
      expectedDeciders: [],
    },
    {
      kind: "종료된 승인 (모두 불가)",
      approvalFor: () =>
        makeApproval({
          status: "approved",
          canDecide: false,
        }),
      expectedDeciders: [],
    },
  ];

  it.each(cases)("$kind: 결정 가능 수 = 단추 수 = 배지 +1 수 = 인박스 응답 필요 줄 수", ({ approvalFor, expectedDeciders }) => {
    let canCount = 0;
    let buttonCount = 0;
    let badgeCount = 0;
    let taskCount = 0;
    let railMineCount = 0;

    for (const viewer of VIEWERS) {
      const approval = approvalFor(viewer.id);
      const can = canDecideApproval(approval, viewer.id);
      if (can) canCount += 1;

      const base = approvalItem(
        ko,
        approval,
        { name: "코메토", isAgent: true },
        approval.channelId === CH_DM ? "회원A" : "일반",
        NOW,
        { viewerId: viewer.id }
      );
      const row = agentCallItem(base, approval, {
        formatMessage: ko,
        viewerId: viewer.id,
        channels,
        directory,
        nowMs: NOW,
      });

      const control = row === null ? { kind: "none" as const } : approvalRowControl(row, { offline: false, viewerId: viewer.id });
      const hasButton = awaitedApprovalId(control) !== null;
      if (hasButton) buttonCount += 1;

      const badge = needsMe({
        decidableApprovalIds: row === null ? [] : decidableApprovalIds([row], viewer.id),
        waitingPaneIds: [],
        unreadMentions: 0,
      }).approvals;
      badgeCount += badge;

      const entry = row === null ? null : taskEntry(ko, row, NOW);
      if (entry !== null) taskCount += 1;

      const asks = channelAsks({
        channelId: approval.channelId,
        approvals: [approval],
        runs: [],
        viewer: { id: viewer.id, kind: "human" },
        nowMs: NOW,
      });
      if (asks.some((ask) => ask.mine)) railMineCount += 1;
    }

    expect(canCount).toBe(expectedDeciders.length);
    expect(buttonCount).toBe(canCount);
    expect(badgeCount).toBe(canCount);
    expect(taskCount).toBe(canCount);
    expect(railMineCount).toBe(canCount);
  });

  it("옛 서버(canDecide 없음): 참여자 동의 카드는 waitsForParticipant로 거르고 나머지는 기존대로 둔다", () => {
    const admit = makeApproval({
      channelId: CH_DM,
      workspaceActionId: "dm.agent.admit",
      pinnedTargetId: PEER,
      canDecide: undefined,
    });
    expect(canDecideApproval(admit, CALLER)).toBe(false);
    expect(canDecideApproval(admit, PEER)).toBe(true);
    expect(canDecideApproval(admit, ADMIN)).toBe(false);

    const legacyAdmin = makeApproval({
      workspaceActionId: "channel.create",
      canDecide: undefined,
    });
    for (const viewer of VIEWERS) {
      expect(canDecideApproval(legacyAdmin, viewer.id)).toBe(true);
    }
  });
});

describe("되돌릴 수 없음 표기 규칙", () => {
  it("isReversible === false일 때만 되돌릴 수 없음을 보이고 true · 없음은 아무 말도 하지 않는다", () => {
    const noteOf = (isReversible: boolean | undefined) =>
      approvalItem(ko, makeApproval({ isReversible }), { name: "코메토", isAgent: true }, "일반", NOW).note;
    expect(noteOf(false)).toBe("되돌릴 수 없음");
    expect(noteOf(true)).toBeUndefined();
    expect(noteOf(undefined)).toBeUndefined();

    const detailOf = (isReversible: boolean | undefined) => {
      const msg: Message = {
        id: "m1",
        channelId: CH_TEAM,
        seq: 1,
        hlcTs: 1,
        hlcCount: 0,
        authorMemberId: AGENT,
        type: "approval_request",
        body: "요청",
        createdAtMs: NOW,
        props: {
          approval_id: "ap-1",
          status: "pending",
          ...(isReversible === undefined ? {} : { is_reversible: isReversible }),
        },
      };
      const card = agentCardModel(msg);
      return card?.kind === "approval" ? card.detail.rows : [];
    };
    expect(detailOf(false)).toEqual([{ labelKey: "timeline.agentCard.reversible", valueKey: "timeline.agentCard.cannotUndo" }]);
    expect(detailOf(true)).toEqual([]);
    expect(detailOf(undefined)).toEqual([]);
  });
});

describe("미전달 안내(notDeliveredTo) · 대화 목록 미리보기 · 글 없이 부르기", () => {
  it("notDeliveredTo.awaiting_consent는 보낸 사람에게만 안내하고 실시간 갱신 뒤에도 남는다", () => {
    const sent = normalizeMessageFromWire({
      id: "m-10",
      channelId: CH_DM,
      seq: 10,
      hlcTs: 10,
      hlcCount: 0,
      authorMemberId: CALLER,
      type: "text",
      body: "@코메토 도와줘",
      createdAtMs: NOW,
      notDeliveredTo: [{ agentMemberId: AGENT, reason: "awaiting_consent" }],
    });
    expect(notDeliveredNoticeKey(sent, CALLER)).toBe("timeline.agentCall.notDeliveredAwaitingConsent");
    expect(notDeliveredNoticeKey(sent, PEER)).toBeNull();

    // 실시간 message.new에는 notDeliveredTo가 없다: reconcileMessages가 보낸 사람의 안내를 유지한다.
    const state1 = reconcileMessages(emptyTimeline(), [sent]);
    const liveWithoutField: Message = { ...sent, notDeliveredTo: undefined };
    const state2 = reconcileMessages(state1, [liveWithoutField]);
    expect(notDeliveredNoticeKey(state2.messages[0]!, CALLER)).toBe("timeline.agentCall.notDeliveredAwaitingConsent");

    // 옛 서버(칸 없음)에서는 아무것도 서지 않는다.
    const legacy = normalizeMessageFromWire({ ...sent, notDeliveredTo: undefined });
    expect(notDeliveredNoticeKey(legacy, CALLER)).toBeNull();
  });

  it("대화 목록 미리보기: 내가 부른 에이전트는 「코메토를 불렀어요」, 상대에게는 「회원A 님이 코메토를 불렀어요」", () => {
    const cardMsg: Message = {
      id: "m-20",
      channelId: CH_DM,
      seq: 20,
      hlcTs: 20,
      hlcCount: 0,
      authorMemberId: CALLER,
      type: "approval_request",
      body: "코메토를 들여도 될까요?",
      createdAtMs: NOW,
      props: {
        approval_id: "ap-call",
        agent_member_id: AGENT,
        requested_by: CALLER,
        action: { id: "dm.agent.admit", rows: [{ label: "에이전트", value: "코메토 (@cometto)" }] },
      },
    };
    const nameOf = (id: string) => directory.byId.get(id.toLowerCase())?.displayName;
    const fromMsg = conversationLineFromMessage(cardMsg)!;
    expect(conversationLineText(ko, fromMsg, { viewerId: CALLER, nameOf })).toBe("코메토를 불렀어요");
    expect(conversationLineText(ko, fromMsg, { viewerId: PEER, nameOf })).toBe("회원A 님이 코메토를 불렀어요");

    const fromFrame = conversationLineFromFrame({
      type: "message.new",
      v: 1,
      ts: NOW,
      seq: 20,
      payload: {
        id: "m-20",
        channel_id: CH_DM,
        seq: 20,
        type: "approval_request",
        body: "코메토를 들여도 될까요?",
        author_member_id: CALLER,
        hlc_ts: 20,
        hlc_count: 0,
        props: cardMsg.props,
      },
    })!;
    expect(fromFrame.words).toBe(true);
    expect(conversationLineText(ko, fromFrame.line, { viewerId: CALLER, nameOf })).toBe("코메토를 불렀어요");
    expect(conversationLineText(ko, fromFrame.line, { viewerId: PEER, nameOf })).toBe("회원A 님이 코메토를 불렀어요");
  });

  it("글 없이 부른 요청은 대화 안 허락 줄과 인박스 카드 모두 「들어온 뒤의 글만 봐요」를 쓴다", () => {
    const cardMsg: Message = {
      id: "m-30",
      channelId: CH_DM,
      seq: 30,
      hlcTs: 30,
      hlcCount: 0,
      authorMemberId: CALLER,
      type: "approval_request",
      body: "코메토를 들여도 될까요?",
      createdAtMs: NOW,
      props: {
        approval_id: "ap-30",
        status: "pending",
        dm_admission_id: "adm-30",
        agent_member_id: AGENT,
        requested_by: CALLER,
        target_member_id: PEER,
        admission_only: true,
        action: { id: "dm.agent.admit", required_role: "dm_participant", target_member_id: PEER, rows: [] },
      },
    };
    const folded = foldAgentCalls([{ kind: "message", message: cardMsg }], directory, PEER);
    const view = agentCallView(folded.calls.get(cardMsg.id)!, {
      formatMessage: ko,
      directory,
      viewerId: PEER,
      nowMs: NOW,
    });
    expect(view.scope).toBe("들어온 뒤의 글만 봐요. 언제든 내보낼 수 있어요.");
  });
});
