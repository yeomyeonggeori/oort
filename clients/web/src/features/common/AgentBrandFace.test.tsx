// @vitest-environment jsdom
// 에이전트를 그리는 다섯 얼굴이 모두 같은 공식 표시를 쓴다 (#8170). 한 자리만 이니셜로 남으면 같은 에이전트가 두 얼굴이 된다.

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { RespondingAvatar } from "@/features/agents/RespondingIndicator";
import { ProfileAvatar } from "@/features/settings/shell/ProfileAvatar";
import { DmAvatar } from "@/features/sidebar/DmAvatar";
import { Avatar } from "@/features/timeline/MessageRow";
import jolly from "@/assets/brand/agents/muse.png";
import { MemberAvatar } from "./MemberAvatar";

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));
vi.mock("@/features/sidebar/useDmStatusDot", () => ({ useDmStatusDot: () => null }));

let root: Root | null = null;
let host: HTMLElement | null = null;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});
function render(element: ReactElement): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(element));
  return host;
}

const base = {
  id: "00000000-0000-7000-8000-0000000006b1", workspaceId: "w", kind: "agent", status: "active", displayName: "도담",
  handle: "dodam", channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
};
const HERMES = { ...base, executionPlace: "same_server", authLocation: "hermes" } as unknown as RosterMember;
const CLAUDE = {
  ...base,
  personalAgent: { label: "내 것", ownerId: "o", ownerDisplayName: "o", harness: "claude_code", enabled: true, mentionable: true },
} as unknown as RosterMember;

const FACES: Record<string, (member: RosterMember) => ReactElement> = {
  대화: (member) => createElement(Avatar, { member }),
  목록: (member) => createElement(MemberAvatar, { member }),
  프로필: (member) => createElement(ProfileAvatar, { member }),
  사이드바: (member) => createElement(DmAvatar, { member, nowMs: 0, viewerMayAct: false }),
  "답하는 중": (member) => createElement(RespondingAvatar, { directory: makeDirectory([member]), memberId: member.id }),
};

describe.each(Object.entries(FACES))("%s 얼굴", (_name, face) => {
  it("별칭을 지은 뮤즈는 졸리다", () => {
    const view = render(face({ ...base, kind: "agent", status: "active", displayName: "쥬쥬", product: "muse" }));
    expect(view.querySelector('img[data-brand="muse"]')?.getAttribute("src")).toBe(jolly);
    expect(view.textContent).toBe("");
  });

  it("Hermes는 늘 흰 판 위의 그림 하나, Claude Code는 표식 하나이고 이니셜은 없다", () => {
    const hermes = render(face(HERMES));
    expect([...hermes.querySelectorAll("img")].map((img) => img.dataset.brand)).toEqual(["hermes"]);
    expect(hermes.querySelector("img")!.parentElement!.className).toContain("bg-agent-brand-plate");
    expect(hermes.textContent).toBe("");
    act(() => root?.unmount());
    root = null;
    host?.remove();
    const claude = render(face(CLAUDE));
    expect([...claude.querySelectorAll("img")].map((img) => img.dataset.brand)).toEqual(["claude"]);
  });
});

it("그림이 못 뜨면 이니셜이 선다", () => {
  const view = render(createElement(MemberAvatar, { member: HERMES }));
  act(() => void view.querySelector("img")!.dispatchEvent(new Event("error")));
  expect(view.textContent).toBe("도");
});
