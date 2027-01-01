// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { MessageBody } from "./MessageBody";

const SELF = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const AGENT = "44444444-4444-4444-8444-444444444444";

function member(
  id: string,
  handle: string,
  over: Partial<RosterMember> = {}
): RosterMember {
  return {
    id,
    workspaceId: "ws",
    kind: "human",
    status: "active",
    displayName: handle,
    handle,
    channelCount: 0,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const DIRECTORY = makeDirectory([
  member(SELF, "jihu", { displayName: "한지후" }),
  member(OTHER, "intern-kim", { displayName: "김인턴" }),
  member(AGENT, "oort-helper", {
    kind: "agent",
    displayName: "코메토",
    aliases: ["oort", "claude"],
  }),
  member("33333333-3333-4333-8333-333333333333", "gone", {
    status: "deleted",
    displayName: "떠난 멤버",
  }),
]);

/** `aria-hidden="true"` 자식을 제외하고 화면 낭독기가 읽는 글자만 모은다. */
function accessibleText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as HTMLElement;
  if (el.getAttribute("aria-hidden") === "true") return "";
  return Array.from(el.childNodes).map(accessibleText).join("");
}

afterEach(cleanup);

describe("message mention rendering", () => {
  it("사람 · 에이전트 · 별칭을 18px 얼굴 + 이름으로 그리고 모르는 · 삭제 핸들은 원문 그대로 둔다", () => {
    const { container } = render(
      <MessageBody
        body="@intern-kim @oort @missing @gone"
        directory={DIRECTORY}
        selfMemberId={SELF}
      />
    );

    const tags = container.querySelectorAll<HTMLElement>('[data-testid="message-mention"]');
    expect(tags).toHaveLength(2);

    const [humanTag, agentTag] = Array.from(tags);
    expect(humanTag.getAttribute("data-mention-handle")).toBe("intern-kim");
    expect(humanTag.className).toBe("mention-tag font-semibold text-signal-text");
    expect(humanTag.className).not.toContain("bg-signal");
    const humanFace = humanTag.querySelector<HTMLElement>('[data-testid="member-avatar"]');
    expect(humanFace?.getAttribute("data-avatar-kind")).toBe("human");
    expect(humanFace?.getAttribute("data-avatar-size")).toBe("tag");
    expect(humanFace?.getAttribute("data-face-size")).toBe("18");
    expect(accessibleText(humanTag)).toBe("김인턴");

    expect(agentTag.getAttribute("data-mention-handle")).toBe("oort");
    expect(agentTag.className).toBe("mention-tag font-semibold text-signal-text");
    const agentFace = agentTag.querySelector<HTMLElement>('[data-testid="member-avatar"]');
    expect(agentFace?.getAttribute("data-avatar-kind")).toBe("agent");
    expect(agentFace?.getAttribute("data-avatar-size")).toBe("tag");
    expect(agentFace?.getAttribute("data-face-size")).toBe("18");
    expect(accessibleText(agentTag)).toBe("코메토");

    expect(container.textContent).toContain("@missing @gone");
    expect(container.querySelector('[data-mention-handle="missing"]')).toBeNull();
    expect(container.querySelector('[data-mention-handle="gone"]')).toBeNull();
  });

  it("나를 부른 태그도 채운 바탕 없이 같은 꼴로 그리고 testid만 유지한다", () => {
    const { container } = render(
      <MessageBody
        body="@Jihu @intern-kim"
        directory={DIRECTORY}
        selfMemberId={SELF}
      />
    );

    const selfTag = container.querySelector<HTMLElement>('[data-testid="message-self-mention"]');
    const otherTag = container.querySelector<HTMLElement>('[data-testid="message-mention"]');
    expect(selfTag).not.toBeNull();
    expect(otherTag).not.toBeNull();
    expect(selfTag!.getAttribute("data-mention-handle")).toBe("jihu");
    expect(selfTag!.className).toBe(otherTag!.className);
    expect(selfTag!.className).not.toContain("bg-signal");
    expect(selfTag!.className).not.toContain("text-on-signal");
    expect(accessibleText(selfTag!)).toBe("한지후");
  });

  it("멤버의 이름이 바뀌면 보낸 글의 태그도 새 이름을 보인다", () => {
    const { container, rerender } = render(
      <MessageBody
        body="@intern-kim 확인해 줘"
        directory={DIRECTORY}
        selfMemberId={SELF}
      />
    );
    expect(
      accessibleText(container.querySelector('[data-testid="message-mention"]')!)
    ).toBe("김인턴");

    const renamed = makeDirectory([
      member(SELF, "jihu", { displayName: "한지후" }),
      member(OTHER, "intern-kim", { displayName: "김수석" }),
    ]);
    rerender(
      <MessageBody
        body="@intern-kim 확인해 줘"
        directory={renamed}
        selfMemberId={SELF}
      />
    );
    const updated = container.querySelector<HTMLElement>('[data-testid="message-mention"]')!;
    expect(updated.getAttribute("data-mention-handle")).toBe("intern-kim");
    expect(accessibleText(updated)).toBe("김수석");
  });

  it("화면 낭독은 장식 그림을 건너뛰고 이름만 읽는다", () => {
    const { container } = render(
      <MessageBody
        body="@intern-kim @oort-helper"
        directory={DIRECTORY}
        selfMemberId={SELF}
      />
    );
    const avatars = container.querySelectorAll('[data-testid="member-avatar"]');
    expect(avatars).toHaveLength(2);
    for (const avatar of avatars) {
      expect(avatar.getAttribute("aria-hidden")).toBe("true");
    }
    expect(accessibleText(container)).toBe("김인턴 코메토");
  });

  it("내 말풍선 안에서도 나를 부른 태그와 남을 부른 태그가 같은 꼴이다", () => {
    const { container } = render(
      <article className="bubble-row" data-bubble-side="mine">
        <div className="bubble-shape">
          <MessageBody
            body="@Jihu @intern-kim"
            directory={DIRECTORY}
            selfMemberId={SELF}
          />
        </div>
      </article>
    );

    const selfTag = container.querySelector<HTMLElement>('[data-testid="message-self-mention"]')!;
    const otherTag = container.querySelector<HTMLElement>('[data-testid="message-mention"]')!;
    expect(selfTag.className).toBe("mention-tag font-semibold text-signal-text");
    expect(otherTag.className).toBe("mention-tag font-semibold text-signal-text");
  });
});
