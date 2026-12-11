// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreatedInvite } from "@momo/core/features/settings/api";
import { ApiError, type LoginResponse } from "@momo/core/lib/api";
import { buttonVariants } from "@/design/ui/button";
import { INVITE_ISSUE_ERROR_KEY } from "@/features/settings/inviteIssueError";
import {
  INVITE_COPY_CARD_LABEL_KEY,
  INVITE_CREATE_LABEL_KEY,
} from "@/features/settings/inviteLabels";
import { InviteStage } from "./InviteStage";
import { OwnerOnboarding } from "./OwnerOnboarding";
import {
  clearOwnerOnboardingPending,
  markOwnerOnboardingStage,
} from "./ownerOnboardingStore";
import {
  S2_CODE_NOTE_KEY,
  S2_ISSUED_LINE_KEY,
  S2_PRIMARY_LABEL_KEY,
  S2_TITLE_KEY,
  S2_TROUBLE_LINE_KEY,
} from "./s2Copy";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanFormatMessage, koreanLocale } from "@/testing/koLocale";

// 진행 점의 숨김 문장 등은 사전에서 오므로(#6064) 화면을 한국어 언어 객체 아래에서 그린다.
const S2_CODE_NOTE = koreanFormatMessage(S2_CODE_NOTE_KEY);
const S2_ISSUED_LINE = koreanFormatMessage(S2_ISSUED_LINE_KEY);
const S2_TITLE = koreanFormatMessage(S2_TITLE_KEY);
const S2_TROUBLE_LINE = koreanFormatMessage(S2_TROUBLE_LINE_KEY);
// 설정 › 멤버와 초대와 함께 쓰는 문장(사전 키 하나)의 한국어.
const INVITE_ISSUE_ERROR = koreanFormatMessage(INVITE_ISSUE_ERROR_KEY);
const INVITE_COPY_CARD_LABEL = koreanFormatMessage(INVITE_COPY_CARD_LABEL_KEY);
const INVITE_CREATE_LABEL = koreanFormatMessage(INVITE_CREATE_LABEL_KEY);

const koLocale = await koreanLocale();

const createInvite = vi.hoisted(() => vi.fn());
const fetchWorkspace = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    createInvite: (...args: unknown[]) =>
      createInvite(...args) as Promise<CreatedInvite>,
    fetchWorkspace: (...args: unknown[]) => fetchWorkspace(...args),
    resolveServerBaseUrl: () => "https://team.example.com",
  };
});

const WS = "00000000-0000-7000-8000-000000000001";
const CODE = "Ab3-_inviteCode99";

const issued: CreatedInvite = {
  code: CODE,
  invite: {
    id: "00000000-0000-7000-8000-000000000201",
    workspaceId: WS,
    codePreview: CODE.slice(-6),
    role: "member",
    maxUses: 1,
    usedCount: 0,
    expiresAtMs: 1_700_000_000_000,
    createdBy: "00000000-0000-7000-8000-000000000101",
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
  },
};

const session: LoginResponse = {
  accessToken: "access",
  refreshToken: "refresh",
  member: {
    id: "00000000-0000-7000-8000-000000000101",
    workspaceId: WS,
    kind: "human",
    displayName: "한지후",
    handle: "jihu",
  },
  realtimeWebSocketUrl: "wss://example.test/connection/websocket",
};

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  clearOwnerOnboardingPending();
  markOwnerOnboardingStage("workspace-profile");
  createInvite.mockReset();
  createInvite.mockResolvedValue(issued);
  fetchWorkspace.mockReset();
  fetchWorkspace.mockResolvedValue({
    id: WS,
    slug: "dawn",
    name: "새벽",
    updatedAtMs: 1,
    roleLabels: {},
    welcomeAgentMemberId: null,
    welcomePrompt: "",
  });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  vi.stubGlobal("navigator", {
    ...navigator,
    onLine: true,
    clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  clearOwnerOnboardingPending();
  vi.unstubAllGlobals();
});

/** `english`: 공급자 없이 세워 번들된 영어 사전이 읽는 장면(영어 틀을 직접 단정하는 시험). */
function wrap(node: ReactElement, english = false): ReactElement {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const tree = createElement(QueryClientProvider, { client }, node);
  return english ? tree : createElement(LocaleProvider, { locale: koLocale, children: tree });
}

function mount(node: ReactElement, english = false): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(wrap(node, english));
  });
  return host;
}

function click(testId: string) {
  const node = document.querySelector(`[data-testid="${testId}"]`);
  expect(node, testId).not.toBeNull();
  act(() => {
    (node as HTMLElement).click();
  });
}

describe("onboarding S2 팀원 초대 (#2333)", () => {
  it("skip 은 invites POST 를 0회 부른다", async () => {
    const onSkip = vi.fn();
    mount(
      createElement(InviteStage, {
        workspaceId: WS,
        onSkip,
        onContinue: vi.fn(),
      })
    );
    click("onboarding-s2-skip");
    await act(async () => {
      await Promise.resolve();
    });
    expect(createInvite).not.toHaveBeenCalled();
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it("발급은 POST 1회이고 링크를 화면에만 그린다", async () => {
    const onSkip = vi.fn();
    const host = mount(
      createElement(InviteStage, {
        workspaceId: WS,
        onSkip,
        onContinue: vi.fn(),
      })
    );
    await act(async () => {
      click("onboarding-s2-issue");
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="invite-issued"]')).not.toBeNull();
    });
    expect(createInvite).toHaveBeenCalledTimes(1);
    expect(createInvite).toHaveBeenCalledWith(
      WS,
      expect.objectContaining({
        role: "member",
        maxUses: 1,
      })
    );
    const input = createInvite.mock.calls[0]?.[1] as { expiresAtMs: number };
    expect(input.expiresAtMs).toBeGreaterThan(Date.now());
    expect(input.expiresAtMs).toBeLessThanOrEqual(Date.now() + 86_400_000 + 50);
    expect(host.textContent).toContain(CODE);
    expect(host.textContent).toContain("oort://join");
    expect(onSkip).not.toHaveBeenCalled();
  });

  // 2026-12-10 증보(ADR-0185 §5-2 · ADR-0193 D26, #6840): 초대 장은 claim 경로의 점 줄에서 빠지고 첫 대화의
  // 시작 카드가 된다. 옛 시험(「다섯 중 셋째」)이 재던 「첫 주인 장의 점 줄이 경로 표대로 선다」를 새 표(셋 중 둘째 = S1)로
  // 재고, 첫 주인 장에 초대 화면이 서지 않는 것을 함께 잰다.
  it("점은 claim 경로 셋 중 둘째(S1)이고, 첫 주인 장에 초대 화면이 서지 않는다(#6840)", () => {
    const host = mount(
      createElement(OwnerOnboarding, {
        session,
        replaceSessionMember: vi.fn(),
        onFinished: vi.fn(),
      })
    );
    expect(host.querySelector('[data-testid="onboarding-progress"]')).toBeNull();
    const dots = host.querySelector('[data-testid="onboarding-dots"]');
    expect(dots, "dots").not.toBeNull();
    expect(dots?.getAttribute("data-total")).toBe("3");
    expect(dots?.getAttribute("data-current")).toBe("2");
    expect(
      host.querySelector('[data-testid="onboarding-dots-label"]')?.textContent
    ).toBe("3단계 중 2단계");
    expect(host.querySelector('[data-testid="onboarding-s2"]')).toBeNull();
    expect(createInvite).not.toHaveBeenCalled();
  });

  it("탈출구 문장이 재진입 위치를 말한다", () => {
    const host = mount(
      createElement(InviteStage, {
        workspaceId: WS,
        onSkip: vi.fn(),
        onContinue: vi.fn(),
      })
    );
    expect(host.textContent).toContain("설정 › 멤버와 초대에서 언제든");
    expect(host.querySelector('[data-testid="onboarding-s2-skip"]')?.textContent).toBe(
      "나중에"
    );
  });

  it("primary is the filled variant and skip is ghost (M-5)", () => {
    const host = mount(
      createElement(InviteStage, {
        workspaceId: WS,
        onSkip: vi.fn(),
        onContinue: vi.fn(),
      })
    );
    const issue = host.querySelector(
      '[data-testid="onboarding-s2-issue"]'
    ) as HTMLButtonElement | null;
    const skip = host.querySelector(
      '[data-testid="onboarding-s2-skip"]'
    ) as HTMLButtonElement | null;
    expect(issue, "issue").not.toBeNull();
    expect(skip, "skip").not.toBeNull();
    expect(issue?.getAttribute("role") ?? issue?.tagName.toLowerCase()).toBe("button");
    expect(skip?.getAttribute("role") ?? skip?.tagName.toLowerCase()).toBe("button");
    const primary = buttonVariants({ variant: "default" });
    expect(primary).toContain("bg-primary");
    expect(primary).toContain("text-on-primary");
    expect(issue?.className).toContain("bg-primary");
    expect(issue?.className).toContain("text-on-primary");
    expect(issue?.textContent).toBe(INVITE_CREATE_LABEL);
    expect(skip?.className).not.toContain("bg-primary");
    expect(skip?.className).not.toContain("border-line-strong");
  });

  it("focuses the stage heading on mount (M-6)", async () => {
    // 첫 주인 장은 이제 S1 하나다(#6840). 장이 설 때 제목에 초점이 가는 규칙은 그대로 잰다.
    const host = mount(
      createElement(OwnerOnboarding, {
        session,
        replaceSessionMember: vi.fn(),
        onFinished: vi.fn(),
      })
    );
    const heading = host.querySelector('[data-testid="onboarding-s1-title"]');
    expect(heading).not.toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(heading);
  });

  it("does not paint raw HTTP 503 (M-3)", async () => {
    createInvite.mockRejectedValue(new ApiError(503, "HTTP 503"));
    const host = mount(
      createElement(InviteStage, {
        workspaceId: WS,
        onSkip: vi.fn(),
        onContinue: vi.fn(),
      })
    );
    await act(async () => {
      click("onboarding-s2-issue");
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-s2-error"]')).not.toBeNull();
    });
    expect(host.textContent).not.toMatch(/\bHTTP 503\b/);
    expect(host.textContent).toContain("설정 › 멤버와 초대에서 다시");
    expect(host.textContent).toContain(INVITE_ISSUE_ERROR);
    expect(host.querySelector('[title="HTTP 503"]')).not.toBeNull();
  });

  // 게스트 초대는 멈춰 있다 (ADR-0128 D1, ADR-0219 GS-0). 이 단계는 늘 멤버 초대를 만들므로
  // 닿는 길이 아니지만, 서버가 말하면 영어 문장이 아니라 사전 문구로 말한다.
  it("says a paused guest invite from the dictionary, not in the server's English", async () => {
    createInvite.mockRejectedValue(
      new ApiError(
        400,
        "guest invites are paused until channel-scoped invites are available",
        "guest_invites_paused"
      )
    );
    const host = mount(
      createElement(InviteStage, {
        workspaceId: WS,
        onSkip: vi.fn(),
        onContinue: vi.fn(),
      }),
      true
    );
    await act(async () => {
      click("onboarding-s2-issue");
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-s2-error"]')).not.toBeNull();
    });
    const banner = host.querySelector('[data-testid="onboarding-s2-error"]')?.textContent ?? "";
    // No provider here, so the English dictionary reads it.
    expect(banner).toContain(
      "Guest invites are paused until channel-specific invites are available."
    );
    expect(banner).not.toContain("guest invites are paused until channel-scoped");
    expect(host.textContent).not.toContain(INVITE_ISSUE_ERROR);
    expect(host.textContent).not.toContain("Couldn't create the invite link");
  });

  it("issued state has one continue and one copy control (M-4)", async () => {
    const host = mount(
      createElement(InviteStage, {
        workspaceId: WS,
        onSkip: vi.fn(),
        onContinue: vi.fn(),
      })
    );
    await act(async () => {
      click("onboarding-s2-issue");
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="invite-issued"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-testid="onboarding-s2-skip"]')).toBeNull();
    expect(host.querySelector('[data-testid="onboarding-s2-issue"]')).toBeNull();
    const continueBtn = host.querySelector(
      '[data-testid="onboarding-s2-continue"]'
    ) as HTMLButtonElement | null;
    expect(continueBtn).not.toBeNull();
    expect(continueBtn?.className).toContain("bg-primary");
    expect(host.querySelectorAll('[data-testid="invite-copy-card"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="invite-copy-link"]')).toBeNull();
  });

  it("issued filled primary stays 계속; copy is form-control outline (M-8)", async () => {
    const host = mount(
      createElement(InviteStage, {
        workspaceId: WS,
        onSkip: vi.fn(),
        onContinue: vi.fn(),
      })
    );
    await act(async () => {
      click("onboarding-s2-issue");
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="invite-issued"]')).not.toBeNull();
    });
    const continueBtn = host.querySelector(
      '[data-testid="onboarding-s2-continue"]'
    ) as HTMLButtonElement | null;
    const copyBtn = host.querySelector(
      '[data-testid="invite-copy-card"]'
    ) as HTMLButtonElement | null;
    expect(continueBtn, "continue").not.toBeNull();
    expect(copyBtn, "copy").not.toBeNull();
    expect(continueBtn?.textContent).toBe("계속");
    expect(copyBtn?.textContent).toBe(INVITE_COPY_CARD_LABEL);
    expect(continueBtn?.className).toContain("bg-primary");
    expect(continueBtn?.className).toContain("text-on-primary");
    expect(continueBtn?.className.split(/\s+/)).toContain("h-pill");
    expect(copyBtn?.className).toContain("bg-surface-muted"); // ADR-0189 D6: 보조는 채움 알약
    expect(copyBtn?.className).not.toContain("bg-primary");
    expect(copyBtn?.className.split(/\s+/)).toContain("h-pill");
    expect(copyBtn?.className.split(/\s+/)).not.toContain("h-control-sm");
    const outline = buttonVariants({ variant: "outline", size: "default" });
    expect(outline).toContain("h-pill");
    expect(outline).not.toContain("h-control-sm");
  });

  it("copied invite text uses the workspace name (M-7)", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", {
      ...navigator,
      onLine: true,
      clipboard: { writeText },
    });
    // 초대 장은 첫 주인 장에서 내려갔다(#6840). 장 부품은 그대로라 워크스페이스 이름을 받아 같은 글을 만드는지 잰다.
    const host = mount(
      createElement(InviteStage, {
        workspaceId: WS,
        workspaceName: "새벽",
        onSkip: vi.fn(),
        onContinue: vi.fn(),
      })
    );
    await act(async () => {
      click("onboarding-s2-issue");
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="invite-copy-card"]')).not.toBeNull();
    });
    await act(async () => {
      click("invite-copy-card");
    });
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalled();
    });
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copied).toContain("새벽");
    expect(copied).toContain("새벽 워크스페이스에 초대해요.");
    expect(copied).not.toMatch(/^oort 워크스페이스/);
  });
});

describe("S2 naming parity with 설정 › 멤버와 초대 (#2356 M-9)", () => {
  it("issue CTA is the same constant as settings", () => {
    expect(S2_PRIMARY_LABEL_KEY).toBe(INVITE_CREATE_LABEL_KEY);
    expect(koreanFormatMessage(S2_PRIMARY_LABEL_KEY)).toBe("초대 링크 만들기");
  });

  it("copy control uses the shared card-copy label", async () => {
    const host = mount(
      createElement(InviteStage, {
        workspaceId: WS,
        onSkip: vi.fn(),
        onContinue: vi.fn(),
      })
    );
    await act(async () => {
      click("onboarding-s2-issue");
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="invite-copy-card"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-testid="invite-copy-card"]')?.textContent).toBe(
      INVITE_COPY_CARD_LABEL
    );
  });
});

describe("onboarding S2 코메토와 발급 카드 (#2811 D3)", () => {
  it("코메토: 발급 전 대기, 발급 뒤 기쁨과 문장이 함께 바뀐다 (#2811 D3)", async () => {
    const host = mount(
      createElement(InviteStage, {
        workspaceId: WS,
        onSkip: vi.fn(),
        onContinue: vi.fn(),
      })
    );
    const guide = () => host.querySelector('[data-testid="kometto-guide"]');
    const line = () =>
      host.querySelector('[data-testid="onboarding-s2-title"]')?.textContent;
    expect(guide()?.getAttribute("data-expression")).toBe("idle");
    expect(line()).toBe(S2_TITLE);
    // 「해시만 보관」 문장은 발급 전 화면에 없다. 발급 카드 안으로 내려갔다.
    expect(host.textContent).not.toContain("해시만 보관");
    await act(async () => {
      click("onboarding-s2-issue");
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="invite-issued"]')).not.toBeNull();
    });
    expect(guide()?.getAttribute("data-expression")).toBe("happy");
    expect(line()).toBe(S2_ISSUED_LINE);
    const card = host.querySelector('[data-testid="invite-issued"]');
    const note = card?.querySelector('[data-testid="invite-issued-footnote"]');
    expect(note?.textContent).toBe(S2_CODE_NOTE);
    expect(note?.className).toContain("text-meta");
    // 발급 뒤에는 「나중에」가 없고 재진입 문장은 남는다.
    expect(host.querySelector('[data-testid="onboarding-s2-skip"]')).toBeNull();
    expect(host.textContent).toContain("설정 › 멤버와 초대에서 언제든");
  });

  it("코메토: 발급 실패는 당황, 문장이 사정을 말한다 (#2811 D11)", async () => {
    createInvite.mockRejectedValue(new ApiError(503, "HTTP 503"));
    const host = mount(
      createElement(InviteStage, {
        workspaceId: WS,
        onSkip: vi.fn(),
        onContinue: vi.fn(),
      })
    );
    await act(async () => {
      click("onboarding-s2-issue");
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-s2-error"]')).not.toBeNull();
    });
    expect(
      host.querySelector('[data-testid="kometto-guide"]')?.getAttribute("data-expression")
    ).toBe("flustered");
    expect(
      host.querySelector('[data-testid="onboarding-s2-title"]')?.textContent
    ).toBe(S2_TROUBLE_LINE);
  });

  it("건너뛰기는 둘레 재진입 문장보다 한 단 크다 (시안 .btn.ghost, review High)", () => {
    const css = readFileSync(join(process.cwd(), "src/design/tokens.css"), "utf8");
    const rule = (selector: string) => {
      const start = css.indexOf(`${selector} {`);
      expect(start, selector).toBeGreaterThan(0);
      return css.slice(start, css.indexOf("}", start));
    };
    expect(rule(".onboarding-reentry")).toContain("font-size: var(--text-meta)");
    expect(rule(".onboarding-skip")).toContain("font-size: var(--text-body)");
  });
});
