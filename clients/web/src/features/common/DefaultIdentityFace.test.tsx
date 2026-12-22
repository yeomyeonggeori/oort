// @vitest-environment jsdom
// 기본 신원(코메토)의 얼굴을 그리는 부품마다 **실제 한 변과 그림 종류**를 잰다 (#6826, ADR-0201 증보 KM14).
// 32px 미만 자리에 캐릭터 그림(배지 래스터)이 서면 빨개진다.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { THREAD_FACE_SIZE } from "@momo/core/features/timeline/threadSummary";
import { DENSITY } from "@momo/core/design/density";
import { Avatar } from "@/features/timeline/MessageRow";
import { MemberAvatar } from "./MemberAvatar";
import { MEMBER_AVATAR_PX, PROFILE_AVATAR_PX } from "./avatarFaceSize";
import { DM_AVATAR_PX, DmAvatar } from "@/features/sidebar/DmAvatar";
import { ProfileAvatar } from "@/features/settings/shell/ProfileAvatar";
import { useMessageAvatarSize } from "@/design/appearance/useMessageAvatarSize";
import { ROOT_ATTRIBUTES } from "@momo/core/design/appearance";

vi.mock("@/features/reminders/RemindDialog", () => ({ RemindDialog: () => null }));
vi.mock("@/features/emoji/EmojiPickerDialog", () => ({ EmojiPickerDialog: () => null }));
vi.mock("@/features/sidebar/useDmStatusDot", () => ({ useDmStatusDot: () => null }));

const WS = "00000000-0000-7000-8000-000000000001";
const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

function member(over: Partial<RosterMember> = {}): RosterMember {
  return {
    id: "00000000-0000-7000-8000-0000000006a1",
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: "코메토",
    handle: "cometto",
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}
const COMETTO = member({ defaultIdentity: true });
const OTHER_AGENT = member({ id: "00000000-0000-7000-8000-0000000006a2", displayName: "레오", handle: "leo" });

function render(element: ReactElement): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(element));
  return host;
}

/** 그 상자 안에 실제로 선 그림: 배지 래스터 · 작은 마크 SVG · 그 밖(이니셜 · 사진). */
function drawn(box: Element | null): "badge" | "mark" | "other" {
  if (!box) throw new Error("no avatar box");
  const badge = box.querySelector('[data-testid="default-identity-badge"]');
  const mark = box.querySelector('[data-testid="default-identity-mark"] svg');
  if (badge && mark) throw new Error("both pictures");
  if (badge) {
    expect(badge.getAttribute("src")).toMatch(/cometto-badge/);
    return "badge";
  }
  if (mark) return "mark";
  return "other";
}

/** 클래스 토큰의 실제 값(px)을 CSS에서 읽는다 — 시험이 지어낸 숫자로 크기를 단정하지 않는다. */
const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..", "..");
const TOKENS = readFileSync(join(SRC, "design", "tokens.css"), "utf8");
function tokenPx(name: string): number {
  const m = new RegExp(`--spacing-${name}:\\s*(\\d+)px`).exec(TOKENS);
  if (!m) throw new Error(`no token ${name}`);
  return Number(m[1]);
}

describe("each face part: its real size decides badge vs mark", () => {
  it("the size tables agree with the size classes they stand for", () => {
    // size-6 · size-8 are the 4px grid (6·4, 8·4); the named ones come from tokens.css.
    expect(MEMBER_AVATAR_PX).toEqual({ sm: 6 * 4, md: 8 * 4, lg: tokenPx("control-lg"), xl: tokenPx("admin-hero-avatar") });
    expect(DM_AVATAR_PX).toBe(6 * 4);
    expect(PROFILE_AVATAR_PX).toEqual({ row: 8 * 4, hero: tokenPx("avatar-hero") });
    expect(THREAD_FACE_SIZE.web).toBe(tokenPx("thread-face"));
    expect(DENSITY.comfortable.messageAvatar).toBe(tokenPx("message-avatar"));
  });

  it("timeline Avatar: 32 and up is the badge, the thread face (20) and a compact row (28) are the mark", () => {
    const cases: [number | undefined, "badge" | "mark"][] = [
      [undefined, "badge"],
      [DENSITY.comfortable.messageAvatar, "badge"],
      [DENSITY.spacious.messageAvatar, "badge"],
      [DENSITY.compact.messageAvatar, "mark"],
      [THREAD_FACE_SIZE.web, "mark"],
    ];
    for (const [faceSize, want] of cases) {
      const el = render(createElement(Avatar, { member: COMETTO, faceSize }));
      const box = el.querySelector('[data-testid="row-avatar"]');
      expect(drawn(box), `faceSize ${faceSize}`).toBe(want);
      expect(box?.getAttribute("data-brand-face")).toBe(want);
      // 틀은 에이전트의 둥근 사각 그대로 — 코메토만 원 틀이 되는 자리 0.
      expect(box?.className).toContain("rounded-agent-face");
      expect(box?.className).not.toContain("rounded-full");
      act(() => root?.unmount());
      root = null;
    }
  });

  it("MemberAvatar: sm (mention picker, 24) is the mark, md · lg · xl are the badge", () => {
    for (const size of ["sm", "md", "lg", "xl"] as const) {
      const el = render(createElement(MemberAvatar, { member: COMETTO, size }));
      const box = el.querySelector('[data-testid="member-avatar"]');
      expect(drawn(box), size).toBe(MEMBER_AVATAR_PX[size] >= 32 ? "badge" : "mark");
      expect(box?.className).not.toContain("rounded-full");
      act(() => root?.unmount());
      root = null;
    }
  });

  it("DmAvatar (sidebar 1:1 row, 24) is the mark", () => {
    const el = render(createElement(DmAvatar, { member: COMETTO, nowMs: 0, viewerMayAct: false }));
    expect(drawn(el.querySelector('[data-testid="dm-avatar-face"]'))).toBe("mark");
  });

  it("ProfileAvatar (profile card) is the badge at both sizes", () => {
    for (const size of ["row", "hero"] as const) {
      const el = render(createElement(ProfileAvatar, { member: COMETTO, size }));
      expect(drawn(el.querySelector('[data-testid="profile-avatar"]')), size).toBe("badge");
      act(() => root?.unmount());
      root = null;
    }
  });
});

describe("useMessageAvatarSize: the size the root density attribute draws", () => {
  afterEach(() => {
    document.documentElement.removeAttribute(ROOT_ATTRIBUTES.density);
  });

  it("follows data-density, and a compact timeline row draws the mark", () => {
    function Row() {
      return createElement(Avatar, { member: COMETTO, faceSize: useMessageAvatarSize() });
    }
    const el = render(createElement(Row));
    const box = () => el.querySelector('[data-testid="row-avatar"]');
    expect(box()?.getAttribute("data-face-size")).toBe(String(DENSITY.comfortable.messageAvatar));
    expect(drawn(box())).toBe("badge");
    act(() => {
      document.documentElement.setAttribute(ROOT_ATTRIBUTES.density, "compact");
    });
    return vi.waitFor(() => {
      expect(box()?.getAttribute("data-face-size")).toBe("28");
      expect(drawn(box())).toBe("mark");
    });
  });
});

describe("what stays as it is", () => {
  it("another agent keeps its initial in every part (change 0)", () => {
    const parts = [
      createElement(Avatar, { member: OTHER_AGENT }),
      createElement(Avatar, { member: OTHER_AGENT, faceSize: THREAD_FACE_SIZE.web }),
      createElement(MemberAvatar, { member: OTHER_AGENT, size: "sm" }),
      createElement(DmAvatar, { member: OTHER_AGENT, nowMs: 0, viewerMayAct: false }),
      createElement(ProfileAvatar, { member: OTHER_AGENT }),
    ];
    for (const part of parts) {
      const el = render(part);
      expect(el.querySelector("[data-brand-face]")).toBeNull();
      expect(el.querySelector('[data-testid^="default-identity-"]')).toBeNull();
      expect(el.textContent).toBe("레");
      act(() => root?.unmount());
      root = null;
    }
  });

  it("a photo the admin uploaded wins over the badge", () => {
    const withPhoto = member({ defaultIdentity: true, avatarUrl: "/v1/media/avatars/k.png" });
    const el = render(createElement(Avatar, { member: withPhoto }));
    const img = el.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/v1/media/avatars/k.png");
    expect(el.querySelector('[data-testid="default-identity-badge"]')).toBeNull();
  });

  it("the face is the same asleep and awake", () => {
    const pictures = [true, false, undefined].map((asleep) => {
      const el = render(createElement(Avatar, { member: member({ defaultIdentity: true, asleep }) }));
      const html = el.innerHTML;
      act(() => root?.unmount());
      root = null;
      return html;
    });
    expect(new Set(pictures).size).toBe(1);
  });

  it("a badge that fails to load falls back to today's initial in the same box", () => {
    const el = render(createElement(Avatar, { member: COMETTO }));
    const box = el.querySelector('[data-testid="row-avatar"]');
    const before = box?.className;
    const img = el.querySelector('[data-testid="default-identity-badge"]');
    expect(img).not.toBeNull();
    act(() => {
      img?.dispatchEvent(new Event("error"));
    });
    expect(el.querySelector('[data-testid="default-identity-badge"]')).toBeNull();
    expect(box?.textContent).toBe("코");
    // 같은 상자, 같은 크기 클래스: 자리의 크기 변화 0.
    expect(box?.className).toBe(before);
    expect(box?.className).toContain("size-8");
  });

  it("the face is decoration: the box is hidden from assistive tech and the picture has no name", () => {
    const el = render(createElement(Avatar, { member: COMETTO }));
    expect(el.querySelector('[data-testid="row-avatar"]')?.getAttribute("aria-hidden")).toBe("true");
    expect(el.querySelector('[data-testid="default-identity-badge"]')?.getAttribute("alt")).toBe("");
  });
});

describe("guard: a caller that resizes the timeline Avatar must say the size", () => {
  it("every <Avatar …className=…> in clients/web/src also passes faceSize", () => {
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter(
      (f) => f.endsWith(".tsx") && !/\.test\.tsx$/.test(f)
    );
    const offenders: string[] = [];
    let resized = 0;
    for (const f of files) {
      const src = readFileSync(join(SRC, f), "utf8");
      const usesTimelineAvatar =
        /import \{[^}]*\bAvatar\b[^}]*\} from "(\.\/MessageRow|@\/features\/timeline\/MessageRow)"/.test(src) ||
        /export function Avatar\(/.test(src);
      if (!usesTimelineAvatar) continue;
      for (const m of src.matchAll(/<Avatar\b([\s\S]*?)\/>/g)) {
        const props = m[1] ?? "";
        if (!/\bclassName=/.test(props)) continue;
        resized += 1;
        if (!/\bfaceSize=/.test(props)) offenders.push(`${f}: <Avatar${props.slice(0, 80)}`);
      }
    }
    expect(offenders).toEqual([]);
    // 지금 크기를 바꾸는 호출처는 넷이다(대화 줄 둘 · 보내는 중 줄 · 스레드 얼굴). 0이면 이 가드가 아무것도 안 본다.
    expect(resized).toBeGreaterThanOrEqual(4);
  });

  it("the timeline rows read the message-avatar size the CSS draws (root data-density)", () => {
    for (const f of ["MessageRow.tsx", "PendingRow.tsx"]) {
      const src = readFileSync(join(SRC, "features", "timeline", f), "utf8");
      expect(src, f).toContain("const messageAvatarSize = useMessageAvatarSize();");
      expect(src, f).toMatch(/className=\{MESSAGE_AVATAR_SIZE_CLASS\} faceSize=\{messageAvatarSize\}/);
    }
  });
});
