// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MembershipRole } from "@momo/core/lib/api";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { useIssueInvite } from "@/features/settings/useIssueInvite";
import { StartCards } from "./StartCards";
import {
  START_CARD_AI_PERSONAL_PATH,
  START_CARD_AI_TEAM_PATH,
  START_CARD_INVITE_HREF,
  shouldMountStartCards,
  startCardsView,
} from "./startCardsModel";
import {
  forgetStartCards,
  markStartCard,
  markStartCardsPending,
  readStartCards,
  startCardsKey,
} from "./startCardsStore";
import {
  clearPhoneLinkCardForTests,
  markPhoneLinkCardPending,
} from "./phoneLinkCardStore";

// =============================================================================
// 첫 대화의 「시작 카드」(#6840, ADR-0193 D26 · 시안 O6).
// 누구에게 어느 카드가 서는지(역할표 — 게스트 음성 대조 포함), 끝냄 · 닫음 · 다시 여는 곳 한 줄,
// 카드가 여는 곳, 상태 넷(읽는 중 · 못 읽음 · 0장 · 됨)을 잰다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";

const openAiConnectReentry = vi.hoisted(() => vi.fn());
vi.mock("./aiConnectReentry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./aiConnectReentry")>();
  return { ...actual, openAiConnectReentry: (...args: unknown[]) => openAiConnectReentry(...args) };
});

const createInvite = vi.hoisted(() => vi.fn());
const fetchProviderLink = vi.hoisted(() => vi.fn());
vi.mock("@momo/core/features/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/settings/api")>();
  return {
    ...actual,
    createInvite: (...args: unknown[]) => createInvite(...args),
    fetchProviderLink: (...args: unknown[]) => fetchProviderLink(...args),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const koLocale = await koreanLocale();

let root: Root | null = null;
let host: HTMLElement | null = null;
let location = "";

function LocationProbe() {
  const where = useLocation();
  location = `${where.pathname}${where.search}`;
  return null;
}

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  forgetStartCards(1, WS);
  clearPhoneLinkCardForTests(WS);
  openAiConnectReentry.mockReset();
  createInvite.mockReset();
  fetchProviderLink.mockReset();
  // 기본: 인스턴스 운영자(팀 AI 화면의 값을 읽을 수 있음).
  fetchProviderLink.mockResolvedValue({ provider: "anthropic" });
  location = "";
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  forgetStartCards(1, WS);
  clearPhoneLinkCardForTests(WS);
});

interface Props {
  roster?: "pending" | "error" | "ready";
  role?: MembershipRole;
  hasPersonalAgent?: boolean;
  english?: boolean;
}

function render(props: Props = {}): HTMLElement {
  if (!host) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  const cards = createElement(StartCards, {
    workspaceId: WS,
    roster: props.roster ?? "ready",
    role: props.role,
    hasPersonalAgent: props.hasPersonalAgent ?? false,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = createElement(
    QueryClientProvider,
    { client },
    createElement(MemoryRouter, { initialEntries: ["/c/general"] }, createElement(LocationProbe), cards)
  );
  act(() => {
    root?.render(props.english ? tree : createElement(LocaleProvider, { locale: koLocale, children: tree }));
  });
  return host;
}

function unmount(): void {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
}

function q(id: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${id}"]`);
}

function cardIds(): string[] {
  return [...document.querySelectorAll("[data-testid='start-cards'] > ul > li")].map((li) => {
    const id = li.getAttribute("data-testid") ?? li.firstElementChild?.getAttribute("data-testid") ?? "";
    return id.replace(/^start-card-/, "");
  });
}

function click(id: string): void {
  const node = q(id);
  expect(node, id).not.toBeNull();
  act(() => {
    node?.click();
  });
}

function newArrival(): void {
  markStartCardsPending(WS);
  markPhoneLinkCardPending(WS);
}

describe("startCardsView — 누구에게 어느 카드가 서는가 (D26 표)", () => {
  const base = { roster: "ready" as const, hasPersonalAgent: false, phone: "pending" as const, doc: {} };

  it("소유자 · 관리자: 넷 모두, AI 붙이기는 팀 AI 길의 후보(운영자 판정은 화면이 마저 묻는다)", () => {
    for (const role of ["owner", "admin"] as const) {
      const view = startCardsView({ ...base, role });
      expect(view.cards.map((c) => c.id), role).toEqual(["invite", "ai", "phone", "agent"]);
      expect(view.aiTeamCandidate, role).toBe(true);
      expect(view.state).toBe("ready");
    }
  });

  it("멤버: 초대 카드는 서지 않고(꺼진 단추도 아님), AI 붙이기는 팀 AI 후보가 아니다(내 에이전트의 길)", () => {
    const view = startCardsView({ ...base, role: "member" });
    expect(view.cards.map((c) => c.id)).toEqual(["ai", "phone", "agent"]);
    expect(view.aiTeamCandidate).toBe(false);
  });

  it("게스트: 내 에이전트의 길 0 — 에이전트 카드 · AI 붙이기(개인 길) · 초대가 모두 서지 않는다 (음성 대조)", () => {
    const view = startCardsView({ ...base, role: "guest" });
    expect(view.cards.map((c) => c.id)).toEqual(["phone"]);
    expect(view.aiTeamCandidate).toBe(false);
  });

  it("역할을 모르면 역할이 드는 카드는 서지 않는다(닫힌 쪽)", () => {
    const view = startCardsView({ ...base, role: undefined });
    expect(view.cards.map((c) => c.id)).toEqual(["phone"]);
  });

  it("내 개인 에이전트가 켜져 있으면 「내 컴퓨터의 에이전트」 카드는 서지 않는다", () => {
    const view = startCardsView({ ...base, role: "member", hasPersonalAgent: true });
    expect(view.cards.map((c) => c.id)).toEqual(["ai", "phone"]);
  });

  it("새로 들어온 사람이 아니면(카드 문서 없음) 초대 · AI · 에이전트 카드가 서지 않는다", () => {
    const view = startCardsView({ ...base, role: "owner", doc: null, phone: null });
    expect(view.cards).toEqual([]);
    expect(view.state).toBe("empty");
  });

  it("끝낸 카드는 done, 닫은 카드는 빠진다", () => {
    const view = startCardsView({ ...base, role: "owner", doc: { invite: "done", agent: "dismissed" } });
    expect(view.cards).toEqual([
      { id: "invite", status: "done" },
      { id: "ai", status: "todo" },
      { id: "phone", status: "todo" },
    ]);
  });

  it("상태: 읽는 중 · 못 읽음은 카드 0장", () => {
    expect(startCardsView({ ...base, role: "owner", roster: "pending" })).toEqual({ state: "loading", cards: [], aiTeamCandidate: false });
    expect(startCardsView({ ...base, role: "owner", roster: "error" })).toEqual({ state: "failed", cards: [], aiTeamCandidate: false });
  });

  it("묶음은 첫 대화 채널(기본 공개 채널 general)에만 선다", () => {
    expect(shouldMountStartCards({ kind: "public", name: "general" })).toBe(true);
    expect(shouldMountStartCards({ kind: "public", name: "엔진" })).toBe(false);
    expect(shouldMountStartCards({ kind: "dm", name: "general" })).toBe(false);
    expect(shouldMountStartCards(null)).toBe(false);
  });
});

describe("StartCards — 화면", () => {
  it("소유자: 머리 줄 「시작 카드」 · 「끝낸 카드는 접혀요」와 카드 넷이 시안 차례로 선다", () => {
    newArrival();
    const el = render({ role: "owner" });
    expect(q("start-cards")).not.toBeNull();
    expect(el.textContent).toContain("시작 카드");
    expect(q("start-cards-fold-note")?.textContent).toBe("끝낸 카드는 접혀요");
    expect(cardIds()).toEqual(["invite", "ai", "phone", "agent"]);
  });

  it("멤버에게 초대 카드는 DOM에 없다(꺼진 단추로 남지 않음)", () => {
    newArrival();
    render({ role: "member" });
    expect(q("start-card-invite")).toBeNull();
    expect(document.querySelector("[data-testid='start-cards'] [disabled], [data-testid='start-cards'] [aria-disabled='true']")).toBeNull();
    expect(cardIds()).toEqual(["ai", "phone", "agent"]);
  });

  it("게스트이고 폰 카드도 없으면 묶음 머리까지 서지 않는다(0장)", () => {
    markStartCardsPending(WS);
    render({ role: "guest" });
    expect(q("start-cards")).toBeNull();
  });

  it("읽는 중 · 못 읽음에는 아무것도 그리지 않는다(골격 · 오류 띠 0)", () => {
    newArrival();
    render({ role: "owner", roster: "pending" });
    expect(q("start-cards")).toBeNull();
    render({ role: "owner", roster: "error" });
    expect(q("start-cards")).toBeNull();
    expect(document.querySelector("[role='alert']")).toBeNull();
  });

  it("AI 붙이기: 팀 AI를 정할 수 있는 소유자(운영자 판정 200)는 팀 AI 길로 가고 카드가 끝남으로 접힌다", async () => {
    newArrival();
    render({ role: "owner" });
    await vi.waitFor(() => expect(q("start-card-ai-action")?.getAttribute("data-path")).toBe(START_CARD_AI_TEAM_PATH));
    click("start-card-ai-action");
    expect(location).toBe(START_CARD_AI_TEAM_PATH);
    expect(readStartCards(WS)?.ai).toBe("done");
    expect(q("start-card-ai")?.getAttribute("data-status")).toBe("done");
    expect(q("start-card-ai-done")?.textContent).toBe("AI 화면을 열었어요");
  });

  it("AI 붙이기: 운영자가 아닌 관리자(판정 403)는 내 에이전트의 길로 간다 — 「운영자에게 물어보세요」 화면에 떨어지지 않게", async () => {
    fetchProviderLink.mockRejectedValue(Object.assign(new Error("forbidden"), { status: 403 }));
    newArrival();
    render({ role: "admin" });
    await vi.waitFor(() => expect(fetchProviderLink).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(q("start-card-ai-action")?.getAttribute("data-path")).toBe(START_CARD_AI_PERSONAL_PATH);
    click("start-card-ai-action");
    expect(location).toBe(START_CARD_AI_PERSONAL_PATH);
  });

  it("AI 붙이기: 멤버는 내 에이전트의 길(내 도구)로 가고, 운영자 물음을 보내지 않는다", async () => {
    newArrival();
    render({ role: "member" });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchProviderLink).toHaveBeenCalledTimes(0);
    click("start-card-ai-action");
    expect(location).toBe(START_CARD_AI_PERSONAL_PATH);
  });

  it("팀원 초대: 지금의 초대 만들기(설정 › 멤버와 초대)를 연다 — 여는 것만으로는 끝나지 않는다", () => {
    newArrival();
    render({ role: "owner" });
    click("start-card-invite-action");
    expect(location).toBe(START_CARD_INVITE_HREF);
    // 카드를 누른 것만으로는 발급하지 않는다(발급은 열린 화면에서 사람이 누를 때).
    expect(createInvite).toHaveBeenCalledTimes(0);
    expect(readStartCards(WS)?.invite).toBeUndefined();
    expect(q("start-card-invite")?.getAttribute("data-status")).toBe("todo");
  });

  it("내 컴퓨터의 에이전트: 누를 때만 에이전트 연결 장을 연다(0 → 1)", () => {
    newArrival();
    render({ role: "member" });
    expect(openAiConnectReentry).toHaveBeenCalledTimes(0);
    click("start-card-agent-action");
    expect(openAiConnectReentry).toHaveBeenCalledTimes(1);
    expect(openAiConnectReentry).toHaveBeenCalledWith("agents");
  });

  it("닫으면 다시 여는 곳 한 줄이 서고 초점이 그 줄로 간다, 다시 그려도 카드는 서지 않는다", () => {
    newArrival();
    render({ role: "owner" });
    const close = q("start-card-invite-close") as HTMLButtonElement;
    act(() => close.focus());
    click("start-card-invite-close");
    const line = q("start-card-invite-reentry");
    expect(line?.textContent).toBe("설정 › 멤버와 초대에서 언제든 초대할 수 있어요.");
    expect(document.activeElement).toBe(line);
    expect(document.activeElement).not.toBe(document.body);
    expect(readStartCards(WS)?.invite).toBe("dismissed");
    unmount();
    render({ role: "owner" });
    expect(q("start-card-invite")).toBeNull();
    expect(q("start-card-invite-reentry")).toBeNull();
    expect(cardIds()).toEqual(["ai", "phone", "agent"]);
  });

  it("카드의 단추는 키보드로 닿는다(button, tabindex 음수 아님)", () => {
    newArrival();
    render({ role: "owner" });
    for (const id of ["invite", "ai", "agent"]) {
      for (const part of ["action", "close"]) {
        const node = q(`start-card-${id}-${part}`);
        expect(node?.tagName, `${id}-${part}`).toBe("BUTTON");
        expect(node?.getAttribute("tabindex"), `${id}-${part}`).not.toBe("-1");
      }
    }
  });

  it("「폰에서도」는 지금 카드의 동작 그대로, 겉모양은 시작 카드(폰 오브제, 코메토 없음)", () => {
    newArrival();
    render({ role: "member" });
    const phone = q("phone-link-card");
    expect(phone?.getAttribute("data-look")).toBe("card");
    expect(phone?.querySelector('[data-objet="phone"]')).not.toBeNull();
    expect(phone?.querySelector('[data-testid="phone-link-card-kometto"]')).toBeNull();
    expect(q("phone-link-card-create")).not.toBeNull();
    expect(q("phone-link-card-later")).not.toBeNull();
  });

  it("영어 화면에 한글 0", () => {
    newArrival();
    const el = render({ role: "owner", english: true });
    expect(q("start-cards")).not.toBeNull();
    const labels = [...el.querySelectorAll("[aria-label]")].map((n) => n.getAttribute("aria-label") ?? "");
    expect(`${el.textContent ?? ""} ${labels.join(" ")}`).not.toMatch(/[\u3131-\u318E\uAC00-\uD7A3]/);
  });
});

describe("시작 카드 저장소 — 이 기기 · 이 계정 · 이 워크스페이스", () => {
  it("열쇠는 칸 · 워크스페이스마다이고, 새로 들어온 사람이 아니면 끝냄을 적지 않는다", () => {
    expect(startCardsKey(WS, 1)).not.toBe(startCardsKey(WS, 2));
    markStartCard(WS, "invite", "done");
    expect(readStartCards(WS)).toBeNull();
    markStartCardsPending(WS);
    markStartCard(WS, "invite", "done");
    markStartCard(WS, "invite", "dismissed");
    markStartCard(WS, "invite", "done");
    // 닫음은 끝냄보다 강하다.
    expect(readStartCards(WS)).toEqual({ invite: "dismissed" });
    // 다시 찍어도(재가입) 앞 기록을 되살리지 않는다.
    markStartCardsPending(WS);
    expect(readStartCards(WS)).toEqual({ invite: "dismissed" });
  });
});

describe("초대 링크를 만들면 「팀원 초대」 카드가 끝난다 (설정 › 멤버와 초대와 같은 발급)", () => {
  function InviteProbe({ run }: { run: (create: ReturnType<typeof useIssueInvite>["create"]) => void }): ReactElement | null {
    const { create } = useIssueInvite(WS);
    run(create);
    return null;
  }

  async function issueOnce(): Promise<void> {
    let mutate: ((input: { role: string; maxUses: number; expiresAtMs: number }) => void) | null = null;
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(InviteProbe, {
            run: (create) => {
              mutate = (input) => create.mutate(input);
            },
          })
        )
      );
    });
    await act(async () => {
      mutate?.({ role: "member", maxUses: 1, expiresAtMs: 1 });
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(createInvite).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("새로 들어온 사람: 링크 발급이 성공하면 invite = done", async () => {
    createInvite.mockResolvedValue({ id: "inv-1", code: "CODE", role: "member", maxUses: 1, expiresAtMs: 1 });
    markStartCardsPending(WS);
    await issueOnce();
    await vi.waitFor(() => expect(readStartCards(WS)?.invite).toBe("done"));
  });

  it("이미 쓰던 사람(카드 문서 없음): 발급해도 카드 문서가 생기지 않는다", async () => {
    createInvite.mockResolvedValue({ id: "inv-1", code: "CODE", role: "member", maxUses: 1, expiresAtMs: 1 });
    await issueOnce();
    expect(readStartCards(WS)).toBeNull();
  });

  it("발급이 실패하면 끝나지 않는다", async () => {
    createInvite.mockRejectedValue(new Error("boom"));
    markStartCardsPending(WS);
    await issueOnce();
    expect(readStartCards(WS)).toEqual({});
  });
});
