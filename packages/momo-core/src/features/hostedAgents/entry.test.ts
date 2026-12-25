import { expect, it } from "vitest";
import type { RosterMember } from "../../lib/api";
import { externalAgentEntry, isMyExternalAgent, myExternalAgentsOutsideChannel } from "./entry";

const start = { source: "mention", channelId: "c" } as const;
const enabled = { role: "member", registrationEnabled: true, device: "desktop" } as const;
const hidden = { kind: "hidden" };
const member = { kind: "locked", reasonKey: "hostedAgents.entry.disabledMember", actionKey: null };
const admin = {
  kind: "locked", reasonKey: "hostedAgents.entry.disabledAdmin", actionKey: "hostedAgents.entry.settings",
};
const phone = { kind: "desktopRequired", reasonKey: "hostedAgents.entry.desktop" };
const request = { kind: "requestAddition", channelId: "c", leadKey: "hostedAgents.entry.channelLead" };
const dm = { kind: "openDm", leadKey: "hostedAgents.entry.dmLead" };
const open = { kind: "open", start, next: request };

for (const [role, off, desktop, mobile] of [
  ["owner", admin, open, phone],
  ["admin", admin, open, phone],
  ["member", member, open, phone],
  ["guest", hidden, hidden, hidden],
] as const) {
  it.each([
    ["desktop", false, off], ["desktop", true, desktop],
    ["phone", false, off], ["phone", true, mobile],
  ] as const)(`E-5/E-6 ${role} %s 등록 %s`, (device, registrationEnabled, expected) => {
    expect(externalAgentEntry({ role, device, registrationEnabled, start })).toEqual(expected);
  });
}

it("E-1a3/E-3a2 시작 자리와 채널에 따라 안내와 다음 걸음이 함께 바뀐다", () => {
  for (const source of ["channel", "mention", "command", "card"] as const) {
    const origin = { source, channelId: "c" };
    expect(externalAgentEntry({ ...enabled, start: origin })).toEqual({ ...open, start: origin });
  }
  for (const source of ["dm", "mention", "command", "card"] as const) {
    const origin = { source, channelId: null };
    expect(externalAgentEntry({ ...enabled, start: origin })).toEqual({ kind: "open", start: origin, next: dm });
  }
});

it("읽는 동안과 폰 멤버 추가 창에는 입구가 없다", () => {
  expect(externalAgentEntry({ ...enabled, start, role: undefined })).toEqual(hidden);
  expect(externalAgentEntry({ ...enabled, start, registrationEnabled: undefined })).toEqual(hidden);
  expect(externalAgentEntry({ ...enabled, device: "phone", start: { source: "channel", channelId: "c" } })).toEqual(hidden);
});

it("E-5e/E-6e 폰 카드와 잠긴 카드의 안내를 가른다", () => {
  const card = { ...enabled, device: "phone", start: { source: "card", channelId: null } } as const;
  expect(externalAgentEntry(card)).toEqual({ ...phone, reasonKey: "hostedAgents.entry.phoneCard" });
  expect(externalAgentEntry({ ...card, registrationEnabled: false })).toEqual({
    ...member, reasonKey: "hostedAgents.entry.lockedCard",
  });
});

it("E-2 실행 자리와 주인으로 가르고 채널 밖의 활성 에이전트만 남긴다", () => {
  const mine: RosterMember = {
    id: "a", workspaceId: "w", kind: "agent", status: "active", displayName: "", handle: "",
    channelIds: ["other"], channelCount: 1, capabilities: [], createdAtMs: 0, updatedAtMs: 0,
    ownerHumanId: "ME", executionPlace: "external_connection", brain: "subscription",
  };
  expect(isMyExternalAgent(mine, "me")).toBe(true);
  // 초대로 들인 팀 에이전트는 이은 사람이 나여도 내 것이 아니다(#8079). 분류를 주지 않는 옛 서버는 위의 줄 그대로다.
  expect(isMyExternalAgent({ ...mine, classification: "personal" }, "me")).toBe(true);
  expect(isMyExternalAgent({ ...mine, classification: "team" }, "me")).toBe(false);
  expect(myExternalAgentsOutsideChannel([{ ...mine, classification: "team" }], "me", "c")).toEqual([]);
  const roster: RosterMember[] = [
    mine, { ...mine, kind: "human" }, { ...mine, ownerHumanId: "other" },
    { ...mine, ownerHumanId: undefined }, { ...mine, executionPlace: undefined, brain: "external" },
    { ...mine, executionPlace: "local_machine", brain: "external" },
    { ...mine, channelIds: ["C"] }, { ...mine, status: "suspended" },
  ];
  expect(myExternalAgentsOutsideChannel(roster, "me", "c")).toEqual([mine]);
  expect(myExternalAgentsOutsideChannel(roster, "me", null)).toEqual([]);
});
