// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type MembershipRole, type RosterMember } from "@momo/core/lib/api";
import type { CreatedInvite, InviteCode } from "@momo/core/features/settings/api";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { LocaleContext } from "@/i18n/localeContext";
import { koreanLocaleForTest } from "@/i18n/koreanLocaleForTest";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { formatDay, inviteStatus } from "@momo/core/features/settings/model";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { rosterQueryKey } from "@/features/workspace/useWorkspace";
import { InviteSection } from "./InviteSection";

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const NOW = Date.now();

const listInvites = vi.hoisted(() => vi.fn());
const createInvite = vi.hoisted(() => vi.fn());
const fetchWorkspace = vi.hoisted(() => vi.fn());
/** 앱이 붙어 있는 서버 주소. */
const server = vi.hoisted(() => ({ app: "" }));

vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    listInvites: (...args: unknown[]) => listInvites(...args) as Promise<unknown>,
    createInvite: (...args: unknown[]) => createInvite(...args) as Promise<unknown>,
    fetchWorkspace: (...args: unknown[]) => fetchWorkspace(...args) as Promise<unknown>,
    resolveServerBaseUrl: () => server.app,
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let root: Root | null = null;
let host: HTMLElement | null = null;
let korean: AppLocale;
let english: AppLocale;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  korean = await koreanLocaleForTest();
  english = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

function invite(over: Partial<InviteCode> = {}): InviteCode {
  return {
    id: "00000000-0000-7000-8000-000000000901",
    workspaceId: WS,
    codePreview: "K7Q2XM",
    role: "member",
    maxUses: 5,
    usedCount: 2,
    expiresAtMs: NOW + 5 * 86_400_000,
    createdBy: ME,
    createdAtMs: NOW - 1000,
    updatedAtMs: NOW - 1000,
    ...over,
  };
}

beforeEach(() => {
  server.app = "https://team.example.com";
  listInvites.mockReset();
  createInvite.mockReset();
  fetchWorkspace.mockReset();
  listInvites.mockResolvedValue([]);
  fetchWorkspace.mockResolvedValue({
    id: WS,
    slug: "dawn",
    name: "새벽팀",
    updatedAtMs: 1,
    roleLabels: {},
    welcomeAgentMemberId: null,
    welcomePrompt: "",
    subscriptionAgentsEnabled: false,
  });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

const session: SessionContextValue = {
  session: {
    accessToken: "access",
    refreshToken: "refresh",
    member: { id: ME, workspaceId: WS, kind: "human", displayName: "백지안", handle: "jian" },
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
  },
  workspaceId: WS,
  realtime: null,
  connStatus: "connected",
  logout: () => undefined,
  replaceSessionMember: () => undefined,
};

async function render(
  offline = false,
  settle = true,
  // 한국어 문장을 단정하는 시험이 기본이다. 영어 사전을 재는 시험만 `english` 또는 `null`(공급자 없음)을 넘긴다.
  locale: AppLocale | null = korean,
  viewer: MembershipRole | null = "owner"
): Promise<HTMLElement> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const roster = [{ ...session.session.member, status: "active", role: viewer }] as unknown as RosterMember[];
  client.setQueryData(rosterQueryKey(WS), viewer === null ? [] : roster);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const section = createElement(
    QueryClientProvider,
    { client },
    createElement(SessionProvider, { value: session }, createElement(InviteSection, { workspaceId: WS, offline }))
  );
  act(() =>
    root?.render(
      locale ? createElement(LocaleContext.Provider, { value: locale }, section) : section
    )
  );
  if (settle) {
    await vi.waitFor(() => {
      expect(host?.querySelector('[data-testid="skeleton"][data-ready="false"]')).toBeNull();
    });
  }
  return host;
}

const byId = (h: HTMLElement, id: string) => h.querySelector(`[data-testid="${id}"]`);

describe("설정 › 멤버와 초대", () => {
  it("발급한 링크가 없으면 빈 상태 문장과 만들기 폼이 함께 선다", async () => {
    const h = await render();
    expect(byId(h, "invite-empty")?.textContent).toContain("아직 발급한 초대 링크가 없어요");
    expect(byId(h, "invite-list")).toBeNull();
    expect(byId(h, "invite-create-form")).not.toBeNull();
    expect([...h.querySelectorAll("h2")].map((n) => n.textContent)).toEqual([
      "발급한 초대 링크",
      "새 초대 링크",
    ]);
  });

  it("목록은 코드 끝, 상태, 역할, 사용 수를 한 줄로 보여 준다", async () => {
    listInvites.mockResolvedValue([
      invite(),
      invite({ id: "x2", codePreview: "ZZ19PA", usedCount: 5 }),
    ]);
    const h = await render();
    const rows = h.querySelectorAll('[data-testid="invite-list"] li');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("K7Q2XM");
    expect(rows[0]?.textContent).toContain("사용 가능");
    expect(rows[0]?.textContent).toContain("2/5명 사용");
    expect(rows[1]?.textContent).toContain("모두 사용됨");
    expect(byId(h, "invite-empty")).toBeNull();
  });

  it("목록 403은 카드 안 운영자 안내이고 폼과 다시 시도 단추가 없다", async () => {
    listInvites.mockRejectedValue(new ApiError(403, "admin required"));
    const h = await render();
    expect(byId(h, "operator-notice")?.textContent).toContain("소유자나 관리자만 발급할 수 있어요");
    expect(byId(h, "invite-create-form")).toBeNull();
    expect(byId(h, "invite-error")).toBeNull();
  });

  it("목록 500은 다시 시도 단추를 주고 운영자 안내는 없다", async () => {
    listInvites.mockRejectedValue(new ApiError(500, "boom"));
    const h = await render();
    expect(h.querySelector('[data-testid="invite-error"] button')).not.toBeNull();
    expect(byId(h, "operator-notice")).toBeNull();
  });

  it("읽는 동안은 스켈레톤이고 만들기 폼이 아직 없다", async () => {
    listInvites.mockReturnValue(new Promise(() => undefined));
    const h = await render(false, false);
    expect(h.querySelector('[data-testid="skeleton"][data-ready="false"]')).not.toBeNull();
    expect(byId(h, "invite-create-form")).toBeNull();
  });

  it("오프라인이면 만들기가 잠기고 이유를 말하며 POST하지 않는다", async () => {
    const h = await render(true, true, null);
    const button = byId(h, "invite-create") as HTMLButtonElement;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.getAttribute("aria-describedby")).toBe("invite-create-offline-note");
    expect(byId(h, "invite-create-offline")?.textContent).toContain("You can pick up where you left off once you're connected again");
    await act(async () => {
      button.click();
    });
    expect(createInvite).not.toHaveBeenCalled();
  });

  it("사용 횟수 칸은 1에서 10000까지만 받는다 (브라우저가 먼저 막는다)", async () => {
    const h = await render();
    const input = h.querySelector("#invite-max-uses") as HTMLInputElement;
    expect([input.min, input.max, input.type]).toEqual(["1", "10000", "number"]);
  });

  it("발급하면 역할·횟수·만료를 보내고 코드를 한 번만 보이는 카드가 선다", async () => {
    const created: CreatedInvite = { invite: invite({ codePreview: "AB12CD" }), code: "oort-AB12CD-secret-sample" };
    createInvite.mockResolvedValue(created);
    const h = await render();
    await act(async () => {
      (byId(h, "invite-create") as HTMLButtonElement).click();
    });
    await vi.waitFor(() => expect(byId(h, "invite-issued")).not.toBeNull());
    expect(createInvite).toHaveBeenCalledTimes(1);
    const [ws, input] = createInvite.mock.calls[0] as [string, { role: string; maxUses: number; expiresAtMs: number }];
    expect(ws).toBe(WS);
    expect(input.role).toBe("member");
    expect(input.maxUses).toBe(1);
    expect(input.expiresAtMs).toBeGreaterThan(NOW + 6 * 86_400_000);
    // 카드의 말은 지금 화면의 언어와 시간대다(ADR-0243 D2).
    expect(input).toMatchObject({ locale: "ko-KR", timeZone: "Asia/Seoul" });
    expect(byId(h, "invite-issued-card")?.querySelector("h2")?.textContent).toBe("방금 만든 초대 링크");
    expect(byId(h, "invite-issued")?.textContent).toContain("oort-AB12CD-secret-sample");
    expect(byId(h, "invite-issued")?.className).not.toContain("border-ok");
    // 옛 서버의 초대에서는 만들기가 여전히 이 화면의 주 단추다.
    expect(byId(h, "invite-create")?.className).toContain("bg-primary");
  });

  it("하나 더 만들면 앞의 코드는 답을 기다리는 동안에도, 거절당한 뒤에도 서 있지 않다", async () => {
    const first = "SAMPLE-CODE-SAMPLE-CODE-SAMPLE01";
    let refuse = (_: unknown) => {};
    createInvite
      .mockResolvedValueOnce({ invite: invite(), code: first })
      .mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    const h = await render();
    const make = () => act(async () => (byId(h, "invite-create") as HTMLButtonElement).click());
    await make();
    await vi.waitFor(() => expect(h.innerHTML).toContain(first));
    await make();
    expect(createInvite).toHaveBeenCalledTimes(2);
    expect(byId(h, "invite-issued")).toBeNull();
    expect(h.innerHTML).not.toContain(first);
    await act(async () => refuse(new ApiError(500, "boom")));
    await vi.waitFor(() => expect(h.querySelector('[role="alert"]')).not.toBeNull());
    expect(h.innerHTML).not.toContain(first);
  });

  // 기기 시계로 정하는 만료다. 고르는 칸에 적힌 날과 보내는 날이 다르면 카드가 다른 날을 말한다.
  it("고르는 칸에 적힌 날짜가 보내는 만료의 날짜다", async () => {
    createInvite.mockResolvedValue({ invite: invite(), code: "SAMPLE-CODE-SAMPLE-CODE-SAMPLE01" });
    // 30일에서 덜어 내는 몇 분 때문에 날이 갈리는 시각: 자정 바로 뒤.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 2, 0, 5) });
    try {
      const h = await render();
      const month = h.querySelector<HTMLInputElement>('input[name="invite-expiry"][value="30"]')!;
      act(() => month.click());
      await act(async () => (byId(h, "invite-create") as HTMLButtonElement).click());
      const { expiresAtMs } = createInvite.mock.calls[0]?.[1] as { expiresAtMs: number };
      expect(formatDay(expiresAtMs)).toBe("2026-12-31");
      expect(month.closest("label")?.textContent).toContain(formatDay(expiresAtMs));
    } finally {
      vi.useRealTimers();
    }
  });

  // 좁은 자리에서 다섯 칸을 세우면 역할이 한 글자씩 꺾인다. 실제 폭은 브라우저로 쟀다. 여기서는 창이 아니라 목록의 폭을 보는지만 붙든다.
  it("목록이 다섯 칸으로 서는지는 창이 아니라 목록의 폭이 정한다", async () => {
    listInvites.mockResolvedValue([invite()]);
    const h = await render();
    const list = byId(h, "invite-list")!;
    expect(list.parentElement?.className.split(" ")).toContain("@container");
    for (const node of [list, ...list.querySelectorAll("*")]) {
      expect(node.className).not.toMatch(/(?:^|\s)(?:sm|md|lg|xl):/);
    }
    expect(list.className).toContain("@lg:grid");
  });

  it("눌러서 여는 초대가 서면 주 단추는 「초대 복사」 하나다", async () => {
    createInvite.mockResolvedValue({ invite: invite(), code: "SAMPLE-CODE-SAMPLE-CODE-SAMPLE01", joinPage: true, publicBaseUrl: "https://team.example.com" });
    const h = await render();
    await act(async () => {
      (byId(h, "invite-create") as HTMLButtonElement).click();
    });
    await vi.waitFor(() => expect(byId(h, "invite-card-preview")).not.toBeNull());
    expect(byId(h, "invite-card-preview")?.textContent).toContain("백지안님이 보냈어요.");
    const primary = [...h.querySelectorAll("button")].filter((button) => /\bbg-primary\b/.test(button.className));
    // 「복사했어요」의 폭을 잡아 두는 글은 보이지도 읽히지도 않는다(#8126).
    for (const button of primary) for (const kept of button.querySelectorAll('[aria-hidden="true"]')) kept.remove();
    expect(primary.map((button) => button.textContent)).toEqual(["초대 복사"]);
  });

  // 서버가 초대 페이지를 그려도 여섯 줄 글이 서는 두 자리다. 그 글의 단추는 모두 보조라서 만들기까지 내리면 주 단추가 없다.
  it.each([
    ["바깥에서 안 열리는 주소", "http://192.168.0.10:8080"],
    ["길이 붙은 서버 주소", "https://proxy.example.com/momo"],
  ])("%s라 여섯 줄 글이 서면 만들기가 주 단추로 남는다", async (_, app) => {
    server.app = app;
    createInvite.mockResolvedValue({ invite: invite(), code: "SAMPLE-CODE-SAMPLE-CODE-SAMPLE01", joinPage: true });
    const h = await render();
    await act(async () => {
      (byId(h, "invite-create") as HTMLButtonElement).click();
    });
    await vi.waitFor(() => expect(byId(h, "invite-issued")?.getAttribute("data-share")).toBe("app"));
    const primary = [...h.querySelectorAll("button")].filter((button) => /\bbg-primary\b/.test(button.className));
    expect(primary.map((button) => button.textContent)).toEqual(["초대 링크 만들기"]);
  });

  // ADR-0243 D13: 「관리자」는 소유자에게만 보이고, 그 초대에는 여러 명 · 긴 기간을 고르는 칸이 없다.
  it("관리자를 고르면 사람 수와 기간 칸이 사라지고 한 명 초대만 보낸다", async () => {
    createInvite.mockResolvedValue({ invite: invite({ role: "admin", maxUses: 1 }), code: "SAMPLE-CODE-SAMPLE-CODE-SAMPLE01" });
    const h = await render();
    expect(h.querySelector("#invite-max-uses")).not.toBeNull();
    act(() => h.querySelector<HTMLInputElement>("#invite-role-admin")!.click());
    expect(h.querySelector("#invite-max-uses")).toBeNull();
    expect(h.querySelectorAll('input[name="invite-expiry"]')).toHaveLength(0);
    expect(byId(h, "invite-create-form")?.textContent).toContain("한 명이 7일 안에 들어올 수 있어요.");
    await act(async () => {
      (byId(h, "invite-create") as HTMLButtonElement).click();
    });
    await vi.waitFor(() => expect(byId(h, "invite-issued")).not.toBeNull());
    expect(createInvite.mock.calls[0]?.[1]).toEqual({ role: "admin", maxUses: 1, locale: "ko-KR", timeZone: "Asia/Seoul" });
  });

  it.each([["admin" as const], [null]])("소유자가 아니면(%s) 역할을 고르는 칸이 없고 멤버로 보낸다", async (viewer) => {
    createInvite.mockResolvedValue({ invite: invite(), code: "SAMPLE-CODE-SAMPLE-CODE-SAMPLE01" });
    const h = await render(false, true, korean, viewer);
    expect(h.querySelectorAll('input[name="invite-role"]')).toHaveLength(0);
    expect(byId(h, "invite-create-form")?.textContent).not.toContain("관리자");
    expect(h.querySelectorAll('input[name="invite-expiry"]')).toHaveLength(3);
    await act(async () => {
      (byId(h, "invite-create") as HTMLButtonElement).click();
    });
    await vi.waitFor(() => expect(createInvite).toHaveBeenCalledTimes(1));
    expect(createInvite.mock.calls[0]?.[1]).toMatchObject({ role: "member", maxUses: 1 });
  });

  it.each([
    [403, "invite_owner_required", "관리자 초대는 소유자만 만들 수 있어요."],
    [400, "admin_invite_one_person", "관리자 초대는 한 명만 들어올 수 있어요."],
    [400, "admin_invite_expiry_too_far", "관리자 초대는 7일까지만 쓸 수 있어요."],
    [400, "invite_expiry_too_far", "초대는 30일까지만 쓸 수 있어요."],
  ])("서버가 %i %s 로 거절하면 그 까닭을 말한다", async (status, code, sentence) => {
    createInvite.mockRejectedValue(new ApiError(status, "server's own English", code));
    const h = await render();
    await act(async () => {
      (byId(h, "invite-create") as HTMLButtonElement).click();
    });
    await vi.waitFor(() => expect(h.querySelector('[role="alert"]')).not.toBeNull());
    expect(h.querySelector('[role="alert"]')?.textContent).toBe(sentence);
    expect(byId(h, "invite-issued")).toBeNull();
  });

  it("발급 실패는 알림 문장으로 말하고 카드는 서지 않는다", async () => {
    createInvite.mockRejectedValue(new ApiError(500, "boom"));
    const h = await render();
    await act(async () => {
      (byId(h, "invite-create") as HTMLButtonElement).click();
    });
    await vi.waitFor(() => expect(h.querySelector('[role="alert"]')).not.toBeNull());
    expect(byId(h, "invite-issued")).toBeNull();
  });

  // 게스트 초대는 멈춰 있다 (ADR-0128 D1, ADR-0219 GS-0). 서버가 거절하는 역할을 화면이 권하면
  // 저장할 수 없는 폼이다.
  it("역할 선택지에 게스트가 없고 멤버가 기본이다", async () => {
    const h = await render();
    const radios = [...h.querySelectorAll<HTMLInputElement>('input[name="invite-role"]')];
    expect(radios.map((radio) => radio.value)).toEqual(["member", "admin"]);
    expect(radios.find((radio) => radio.checked)?.value).toBe("member");
    expect(byId(h, "invite-create-form")?.textContent).not.toContain("초대받은 채널만 봐요");
  });

  it("멈추기 전에 만든 게스트 초대는 멈춤으로 읽히고 역할 이름은 게스트다", async () => {
    fetchWorkspace.mockResolvedValue({
      id: WS,
      slug: "dawn",
      name: "새벽팀",
      updatedAtMs: 1,
      roleLabels: { guest: "손님" },
      welcomeAgentMemberId: null,
      welcomePrompt: "",
      subscriptionAgentsEnabled: false,
    });
    listInvites.mockResolvedValue([
      invite({ id: "g1", codePreview: "GST001", role: "guest" }),
      invite({ id: "g2", codePreview: "GST002", role: "guest", revokedAtMs: NOW - 10 }),
      invite({ id: "m1", codePreview: "MEM001", role: "member" }),
    ]);
    const h = await render(false, true, korean);
    const rows = [...h.querySelectorAll('[data-testid="invite-list"] li')].map(
      (row) => row.textContent ?? ""
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("멈춤");
    expect(rows[0]).not.toContain("사용 가능");
    expect(rows[0]).toContain("손님");
    expect(rows[0]).not.toContain("guest");
    // 회수한 게스트 초대는 회수가 마지막 말이다.
    expect(rows[1]).toContain("해지됨");
    expect(rows[1]).not.toContain("멈춤");
    // 멤버 초대는 그대로다.
    expect(rows[2]).toContain("사용 가능");
    expect(rows[2]).toContain("멤버");
  });

  it("서버가 게스트 초대 멈춤을 말하면 사전 문구로 읽힌다 — 한국어와 영어", async () => {
    createInvite.mockRejectedValue(
      new ApiError(
        400,
        "guest invites are paused until channel-scoped invites are available",
        "guest_invites_paused"
      )
    );
    const submit = async (h: HTMLElement) => {
      await act(async () => {
        (byId(h, "invite-create") as HTMLButtonElement).click();
      });
      await vi.waitFor(() => expect(h.querySelector('[role="alert"]')).not.toBeNull());
      return h.querySelector('[role="alert"]')?.textContent ?? "";
    };
    // 한국어 로케일: 사전의 한국어 문장이고 서버의 영어 문장이 아니다.
    const ko = await submit(await render(false, true, korean));
    expect(ko).toBe("게스트 초대는 채널별 초대가 준비될 때까지 잠시 멈춰 있어요.");
    expect(ko).not.toContain("guest invites are paused");
    act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
    // 제공자가 없는 화면은 영어 사전으로 읽는다(영어 사전은 코어에 실려 있다).
    const en = await submit(await render(false, true, null));
    expect(en).toBe("Guest invites are paused until channel-specific invites are available.");
  });

  it("영어 화면 (#6473): 초대 역할 선택지와 발급 목록의 역할 이름이 영어 사전에서 나오고 한글이 없다", async () => {
    listInvites.mockResolvedValue([
      invite({ id: "m1", codePreview: "MEM001", role: "member" }),
      invite({ id: "a1", codePreview: "ADM001", role: "admin" }),
      invite({ id: "g1", codePreview: "GST001", role: "guest" }),
    ]);
    const h = await render(false, true, english);
    const radioLabels = [...h.querySelectorAll('input[name="invite-role"]')].map((input) =>
      input.closest("label")?.textContent ?? ""
    );
    expect(radioLabels).toHaveLength(2);
    expect(radioLabels[0]).toContain("Member");
    expect(radioLabels[0]).toContain("Read and post in channels.");
    expect(radioLabels[1]).toContain("Admin");
    expect(radioLabels[1]).toContain("Manage invites and workspace settings.");
    for (const text of radioLabels) {
      expect(text).not.toMatch(/[가-힣]/);
    }

    const roleTexts = [...h.querySelectorAll('[data-testid="invite-list"] li')].map(
      (li) => li.querySelectorAll("span")[2]?.textContent ?? ""
    );
    expect(roleTexts).toEqual(["Member", "Admin", "Guest"]);
    for (const text of roleTexts) {
      expect(text).not.toMatch(/[가-힣]/);
    }
  });
});

/** 영어 화면에 남은 한글 낱말(글 · 접근 이름 · 툴팁 · 자리표시). 사람이 정한 이름(`allowed`)은 뺀다. */
function hangulLeft(root: Element, allowed: readonly string[] = []): string[] {
  const parts = [root.textContent ?? ""];
  for (const el of root.querySelectorAll("*")) {
    for (const name of ["aria-label", "title", "placeholder", "aria-description", "alt"]) {
      const value = el.getAttribute(name);
      if (value) parts.push(value);
    }
  }
  let text = parts.join("\n");
  for (const name of allowed) text = text.split(name).join("");
  return text.match(/\p{Script=Hangul}+/gu) ?? [];
}

describe("영어 화면 (#6848): 설정 › 멤버와 초대에 한글이 없다", () => {
  it("목록 · 만들기 폼 · 방금 만든 카드가 영어 사전에서 나온다", async () => {
    listInvites.mockResolvedValue([invite({ id: "m1", codePreview: "MEM001", role: "member" })]);
    const created: CreatedInvite = { invite: invite({ codePreview: "AB12CD" }), code: "oort-AB12CD-secret-sample" };
    createInvite.mockResolvedValue(created);
    const h = await render(false, true, english);
    // 초대 줄의 상태 칩(「사용 가능」 · 「만료됨」 …)은 코어 설정 모형(`inviteStatus`)의 글이라 이 칸 밖이다(코어 설정 모형 조각이 옮긴다).
    const coreStatus = [inviteStatus(invite({ id: "m1", codePreview: "MEM001", role: "member" })).label];
    expect(hangulLeft(h, coreStatus)).toEqual([]);
    await act(async () => {
      (byId(h, "invite-create") as HTMLButtonElement).click();
    });
    await vi.waitFor(() => expect(byId(h, "invite-issued")).not.toBeNull());
    expect(byId(h, "invite-issued-card")?.querySelector("h2")?.textContent).toBe("Invite link you just created");
    expect(hangulLeft(h, coreStatus)).toEqual([]);
  });

  it("빈 목록 · 발급 실패도 영어다", async () => {
    listInvites.mockResolvedValue([]);
    createInvite.mockRejectedValue(new ApiError(500, "boom"));
    const h = await render(false, true, english);
    await act(async () => {
      (byId(h, "invite-create") as HTMLButtonElement).click();
    });
    await vi.waitFor(() => expect(h.querySelector('[role="alert"]')).not.toBeNull());
    expect(h.querySelector('[role="alert"]')?.textContent).toBe("Couldn't create the invite link. Try again in Settings › Members & invites.");
    expect(hangulLeft(h)).toEqual([]);
  });
});
