import { beforeAll, expect, it } from "vitest";
import { createMessageService, loadMessageCatalog, type LocaleService } from "../../i18n";
import type { Approval, Channel, RosterMember } from "../../lib/api";
import { makeDirectory } from "../workspace/directory";
import { agentCallItem } from "./agentCallItem";
import { approvalItem } from "./model";
import { taskEntry } from "./mailbox";

// 인박스의 부르기 요청 (#8126): 답할 사람에게만, 어느 대화에 누구를 들이는지 묻는다.

const [ME, PEER, THIRD, COM, DM, GROUP] = ["me", "peer", "third", "com", "dm", "group"] as const;
const NOW = 1_800_000_000_000;
const person = (id: string, displayName: string, kind: "human" | "agent" = "human") =>
  ({ id, workspaceId: "w", kind, status: "active", displayName, handle: id, channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0 }) as RosterMember;
const directory = makeDirectory([person(ME, "윤서"), person(PEER, "정하윤"), person(THIRD, "문태경"), person(COM, "코메토", "agent")]);
const channels = [
  { id: DM, workspaceId: "w", kind: "dm", muted: false, memberIds: [ME, PEER] },
  { id: GROUP, workspaceId: "w", kind: "dm", muted: false, name: "추석 배송", memberIds: [ME, PEER, THIRD] },
] as unknown as Channel[];
const approval = (over: Partial<Approval> = {}): Approval => ({
  id: "a", workspaceId: "w", runId: "r", channelId: DM, requestedBy: COM, actionType: "workspace_action", status: "pending",
  createdAtMs: NOW - 5 * 60_000, expiresAtMs: NOW + 86_400_000, workspaceActionId: "dm.agent.admit", pinnedTargetId: ME, ...over,
});
let ko: LocaleService["formatMessage"];
beforeAll(async () => {
  ko = createMessageService({ messageLocale: "ko-KR", catalog: await loadMessageCatalog("ko-KR") }).formatMessage;
});
const plain = (row: Approval, label: string) => approvalItem(ko, row, { name: "코메토", isAgent: true, ownerName: "정하윤" }, label, NOW);
const item = (row: Approval, label = "정하윤") => agentCallItem(plain(row, label), row, { formatMessage: ko, viewerId: ME, channels, directory, nowMs: NOW });

it("답할 사람에게는 어느 대화에 누구를 들이는지 묻고, 도구 승인의 말은 하지 않는다", () => {
  const row = item(approval())!;
  expect(row).toMatchObject({
    predicate: "코메토를 들여도 될까요?", reason: "정하윤 님과의 대화", timeLabel: "5분 전", approvalId: "a",
    agentCall: { place: "정하윤 님과의 대화", question: "정하윤 님과의 대화에 코메토를 들여도 될까요?", scope: "들어온 뒤의 글과 부른 글 하나만 봐요. 언제든 내보낼 수 있어요." },
  });
  expect([row.note, row.managedBy]).toEqual([undefined, undefined]);
  expect(taskEntry(ko, row, NOW)).toMatchObject({ kind: "task", preview: "코메토를 들여도 될까요?", reason: "정하윤 님과의 대화" });
});

it("글 없이 부른 요청은 들어온 뒤의 글만 본다고 말한다", () => {
  const row = item(approval({ admissionOnly: true, canDecide: true }))!;
  expect(row.agentCall?.scope).toBe("들어온 뒤의 글만 봐요. 언제든 내보낼 수 있어요.");
});

it("서버가 canDecide: false로 내린 요청은 내 인박스에 서지 않는다", () => {
  expect(item(approval({ canDecide: false }))).toBeNull();
});

it("다른 사람이 답할 요청은 내 인박스에 서지 않는다", () => {
  expect(item(approval({ pinnedTargetId: PEER }))).toBeNull();
});

it("셋이 하는 대화는 그 대화의 이름으로 말한다", () => {
  expect(item(approval({ channelId: GROUP }), "추석 배송")?.agentCall).toMatchObject({ place: "추석 배송", question: "이 대화에 코메토를 들여도 될까요?" });
});

it("다른 승인은 받은 그대로다", () => {
  const other = approval({ workspaceActionId: "channel.create", pinnedTargetId: PEER });
  const row = plain(other, "정하윤");
  expect(agentCallItem(row, other, { formatMessage: ko, viewerId: ME, channels, directory, nowMs: NOW })).toBe(row);
});
