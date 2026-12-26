// @vitest-environment jsdom

import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within as inside } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { createDeferred } from "@momo/core/testkit";
import { MemberProfileDialog } from "@/features/directory/LazyMemberProfileDialog";
import { MemberProfileProvider } from "@/features/directory/MemberProfileProvider";
import { useOpenMemberProfile } from "@/features/directory/memberProfileContext";
import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { Timeline } from "@/features/timeline/Timeline";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { HiddenProvider } from "./HiddenProvider";
import { HiddenRow } from "./hiddenParts";
import { BOT, CH, directory, hiding, installDom, leaks, loud, LOUD, MARK, ME, messageId, quietClient, roster, say, within, WS } from "./hiddenTestKit";
import { PRESS_GUARD_MS } from "./usePressGuard";

// 신고하기 (ADR-0241 D1 · D2 · D11). 메뉴에서 여는 것부터 보낸 뒤까지 제품의 길 그대로이고, 서버와 가상 목록만 가짜다. 문장의 글자는 코어의
// `report.test.ts`가 D11과 맞춰 본다: 여기는 어느 문장이 언제 서고, 언제 보낼 수 있는지다.

vi.mock("react-virtuoso", async () => ({ Virtuoso: (await import("./hiddenTestKit")).FlatVirtuoso }));

type Reply = { status: number; body: unknown };
const BAD = 2;
const ok = (body: unknown): Reply => ({ status: 200, body });
const refuse = (status: number, code: string): Reply => ({ status, body: { error: { code, message: "x" } } });
const outcome = (over: object = {}) => ok({ sent: true, nameHidden: false, noteDropped: false, ...over });

let ko: AppLocale;
let server: { mine: () => Reply; check: () => Reply | Promise<Reply>; send: () => Reply | Promise<Reply>; members: RosterMember[]; kind: string };
let sent: unknown[];
let checks: unknown[];
let clock: number;
const later = (ms = PRESS_GUARD_MS) => { clock += ms; };

beforeAll(async () => {
  installDom();
  ko = await koreanLocale();
  await Promise.all([HiddenRow.preload(), MemberProfileDialog.preload()]);
});
beforeEach(() => {
  sent = [];
  checks = [];
  clock = 10_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  server = { mine: () => ok({ reports: [] }), check: () => ok({ nameHidden: false }), send: () => outcome(), members: roster, kind: "public" };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://oort.test");
    const answer = async (): Promise<Reply> => {
      if (pathname.endsWith("/reports/mine")) return server.mine();
      if (pathname.endsWith("/reports/check")) return checks.push(JSON.parse(String(init!.body))), server.check();
      if (pathname.endsWith("/moderation/reports")) return sent.push(JSON.parse(String(init!.body))), server.send();
      if (pathname.endsWith("/roster")) return ok({ members: server.members });
      if (pathname.endsWith("/channels")) return ok({ channels: [{ id: CH, workspaceId: WS, kind: server.kind, name: "제품", muted: false, memberIds: [ME, LOUD] }] });
      return refuse(404, "not_found");
    };
    const { status, body } = await answer();
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const by = (id: string) => screen.getByTestId(id);
const line = () => by("report-notice").textContent;

let openProfile!: (id: string) => void;
function OpenProfile() {
  openProfile = useOpenMemberProfile();
  return null;
}
async function room() {
  const actions = { myMemberId: ME, onToggleReaction: vi.fn(), onTogglePin: vi.fn(), onEditMessage: vi.fn(), onDeleteMessage: vi.fn() };
  render(within(
    <OpenAgentProfileContext.Provider value={() => undefined}>
      <HiddenProvider>
        <MemberProfileProvider>
          <OpenProfile />
          <Timeline messages={[say(1, ME, "내 글"), loud(BAD), say(3, BOT, "에이전트의 글")]} directory={directory} channelKind="public" status="ready" reachedStart actions={actions} />
        </MemberProfileProvider>
      </HiddenProvider>
    </OpenAgentProfileContext.Provider>,
    { locale: ko, value: hiding([]), client: quietClient() }
  ));
  await waitFor(() => expect(screen.getAllByTestId("timeline-message")).toHaveLength(3));
}
/** 그 글에서 오른쪽 단추로 여는 메뉴. */
async function menu(seq: number) {
  fireEvent.contextMenu(document.querySelector(`[data-testid="timeline-message"][data-seq="${seq}"]`)!);
  return screen.findByRole("menu");
}
const reportItem = (list: HTMLElement) => inside(list).queryByRole("menuitem", { name: "신고하기" });
async function openCard() {
  await room();
  fireEvent.click(reportItem(await menu(BAD))!);
  const card = await screen.findByTestId("report-card");
  await settle();
  return card;
}
const pick = (reason: string) => fireEvent.click(by(`report-reason-${reason}`));
const press = () => fireEvent.click(by("report-send"));

describe("메뉴", () => {
  it("남의 글에만 있고, 내 글에는 없다. 사람 · 에이전트를 가리지 않는다", async () => {
    await room();
    for (const [seq, has] of [[1, false], [BAD, true], [3, true]] as const) {
      const list = await menu(seq);
      expect(reportItem(list) !== null, `${seq}번 글`).toBe(has);
      fireEvent.keyDown(list, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
  });

  it("신고가 없는 옛 서버(404)에서는 메뉴에도 프로필에도 없다", async () => {
    server.mine = () => refuse(404, "not_found");
    await room();
    const list = await menu(BAD);
    expect(inside(list).getAllByRole("menuitem").length).toBeGreaterThan(2);
    expect(reportItem(list)).toBeNull();
    fireEvent.keyDown(list, { key: "Escape" });
    act(() => openProfile(LOUD));
    await screen.findByRole("dialog");
    await settle();
    expect(screen.queryByTestId("member-profile-report")).toBeNull();
  });
});

describe("글 신고", () => {
  it("이름을 가리는지 답이 오기 전에는 보낼 수 없다. 답이 오면 누가 무엇을 보는지 말하고, 보내면 그 글이 가려진다", async () => {
    const asked = createDeferred<Reply>();
    server.check = () => asked.promise;
    await openCard();
    later();
    pick("harassment");
    expect(line()).toBe("확인하고 있어요");
    expect(by("report-send").getAttribute("aria-disabled")).toBe("true");
    press();
    await settle();
    expect([checks, sent]).toEqual([[{ target: { kind: "message", id: messageId(BAD) } }], []]);

    await act(async () => asked.resolve(ok({ nameHidden: false })));
    await waitFor(() => expect(line()).toBe(`관리자에게 이 글과 내 이름만 보여요. ${MARK.name} 님에게는 알리지 않아요`));
    press();
    await waitFor(() => expect(by("report-result").textContent).toContain("신고했어요"));
    expect(sent).toEqual([{ target: { kind: "message", id: messageId(BAD) }, reason: "harassment" }]);
    expect(leaks(by("timeline-virtuoso"))).toEqual([]);
    expect(by("hidden-message").getAttribute("aria-label")).toBe("신고한 글 보기");
  });

  it("사유를 고르기 전에도 보낼 수 없다", async () => {
    await openCard();
    later();
    await waitFor(() => expect(line()).toContain("관리자에게"));
    press();
    await settle();
    expect(sent).toEqual([]);
  });

  it("못 물었으면 보낼 수 없고, 다시 물을 수 있다", async () => {
    server.check = () => refuse(503, "unavailable");
    await openCard();
    later();
    pick("spam");
    fireEvent.click(await screen.findByTestId("report-ask-again"));
    press();
    await settle();
    expect(sent).toEqual([]);
    expect(checks).toHaveLength(2);
    server.check = () => ok({ nameHidden: false });
    fireEvent.click(by("report-ask-again"));
    await waitFor(() => expect(line()).toContain("관리자에게"));
    press();
    await waitFor(() => expect(sent).toHaveLength(1));
  });

  it("한 줄 칸은 「기타」에서만 서고, 다른 사유로 바꾸면 쓴 말도 가지 않는다", async () => {
    await openCard();
    later();
    await waitFor(() => expect(line()).toContain("관리자에게"));
    for (const reason of ["harassment", "sexual", "spam", "violence", "privacy"]) {
      pick(reason);
      expect(screen.queryByTestId("report-note"), reason).toBeNull();
    }
    pick("other");
    fireEvent.change(by("report-note"), { target: { value: "자꾸 이래요" } });
    pick("spam");
    press();
    await waitFor(() => expect(sent).toEqual([{ target: { kind: "message", id: messageId(BAD) }, reason: "spam" }]));
  });

  it("이름을 가리는 신고에는 「기타」에도 칸이 없고, 보낸 뒤 그렇다고 말한다", async () => {
    server.check = () => ok({ nameHidden: true });
    server.send = () => outcome({ nameHidden: true });
    server.kind = "dm";
    await openCard();
    later();
    await waitFor(() => expect(line()).toBe("관리자에게 이 글만 보이고, 내 이름은 가려요. 그래도 짐작할 수 있어요"));
    pick("other");
    expect(screen.queryByTestId("report-note")).toBeNull();
    press();
    await waitFor(() => expect(by("report-result").textContent).toContain("내 이름은 가렸어요"));
  });

  it("관리자의 글이면 그 관리자를 뺀다고 말한다", async () => {
    server.members = roster.map((member) => (member.id === LOUD ? { ...member, role: "admin" as const } : member));
    await openCard();
    await waitFor(() => expect(line()).toBe(`${MARK.name} 님을 뺀 관리자에게 이 글과 내 이름만 보여요. 본인에게는 알리지 않아요`));
  });

  it("문장마다 줄을 나눠도 이름의 점까지 글자 그대로다", async () => {
    server.members = roster.map((member) => (member.id === LOUD ? { ...member, displayName: ".점 v2. 이름" } : member));
    await openCard();
    await waitFor(() => expect(line()).toBe("관리자에게 이 글과 내 이름만 보여요. .점 v2. 이름 님에게는 알리지 않아요"));
    expect(by("report-notice").querySelector("span")?.textContent).toBe("관리자에게 이 글과 내 이름만 보여요.");
  });

  it("볼 사람이 없으면 그렇다고 말하고 문의처를 준다. 그래도 내 화면에서는 가려진다", async () => {
    server.send = () => outcome({ sent: false, operatorContactUrl: "https://example.test/help" });
    await openCard();
    later();
    pick("spam");
    await waitFor(() => expect(line()).toContain("관리자에게"));
    press();
    await waitFor(() => expect(by("report-result").textContent).toContain("보내지 못했어요"));
    expect(by("report-result").dataset.sent).toBeUndefined();
    expect(by("report-result").textContent).toContain("이 신고를 볼 사람이 없어요. 내 화면에서는 가렸어요");
    expect(by("report-contact").textContent).toContain("운영자에게 문의");
    expect(leaks(by("timeline-virtuoso"))).toEqual([]);
  });

  it("하루 한도를 넘었으면 그렇다고 말하고 다시 보낼 수 없다. 글은 그대로다", async () => {
    server.send = () => refuse(429, "report_limit_reached");
    await openCard();
    later();
    pick("spam");
    await waitFor(() => expect(line()).toContain("관리자에게"));
    press();
    await waitFor(() => expect(by("report-refusal").textContent).toBe("오늘은 더 신고할 수 없어요. 내일 다시 신고해 주세요"));
    press();
    await settle();
    expect(sent).toHaveLength(1);
    expect(leaks(by("timeline-virtuoso"))).toContain(MARK.body);
  });

  it("보내는 동안에는 두 번 나가지 않고, Esc로 닫히지 않는다", async () => {
    const answer = createDeferred<Reply>();
    server.send = () => answer.promise;
    const card = await openCard();
    later();
    pick("spam");
    await waitFor(() => expect(line()).toContain("관리자에게"));
    press();
    await settle();
    press();
    fireEvent.keyDown(card, { key: "Escape" });
    await settle();
    expect(sent).toHaveLength(1);
    expect(screen.queryByTestId("report-card")).not.toBeNull();
    await act(async () => answer.resolve(outcome()));
    await waitFor(() => expect(by("report-result").textContent).toContain("신고했어요"));
  });

  it("끊긴 채 누르면 바로 안 됐다고 하고 창도 닫힌다. 이어진 뒤에 혼자 나가지 않는다", async () => {
    const card = await openCard();
    later();
    pick("spam");
    await waitFor(() => expect(line()).toContain("관리자에게"));
    act(() => onlineManager.setOnline(false));
    server.send = () => { throw new TypeError("Failed to fetch"); };
    press();
    await waitFor(() => expect(by("report-refusal").textContent).toContain("신고하지 못했어요"));
    server.send = () => outcome();
    fireEvent.keyDown(card, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("report-card")).toBeNull());
    act(() => onlineManager.setOnline(true));
    await settle();
    expect(sent).toHaveLength(1);
    expect(leaks(by("timeline-virtuoso"))).toContain(MARK.body);
  });

  it("끊긴 채 창을 열면 「확인하고 있어요」에 멈춰 있지 않고 다시 물을 수 있다", async () => {
    await room();
    const list = await menu(BAD);
    act(() => onlineManager.setOnline(false));
    server.check = () => { throw new TypeError("Failed to fetch"); };
    fireEvent.click(reportItem(list)!);
    const again = await screen.findByTestId("report-ask-again");
    server.check = () => ok({ nameHidden: false });
    later();
    fireEvent.click(again);
    await waitFor(() => expect(line()).toContain("관리자에게"));
  });
});

describe("0.4초 안의 두 번 누르기는 치지 않는다", () => {
  it("창이 선 뒤 0.4초 안의 누름은 사유를 고르지도 보내지도 않는다", async () => {
    expect(PRESS_GUARD_MS).toBe(400);
    await openCard();
    await waitFor(() => expect(line()).toContain("관리자에게"));
    later(PRESS_GUARD_MS - 1);
    pick("spam");
    press();
    await settle();
    expect((by("report-reason-spam") as HTMLInputElement).checked).toBe(false);
    expect(sent).toEqual([]);
    later(1);
    pick("spam");
    press();
    await waitFor(() => expect(sent).toHaveLength(1));
  });

  it("보내기를 두 번 눌러도, 그 자리에 들어선 문의 단추가 0.4초 안에는 눌리지 않는다", async () => {
    server.send = () => outcome({ sent: false, operatorContactUrl: "https://example.test/help" });
    await openCard();
    later();
    pick("spam");
    await waitFor(() => expect(line()).toContain("관리자에게"));
    press();
    const contact = await screen.findByTestId("report-contact");
    const click = () => {
      const event = createEvent.click(contact);
      fireEvent(contact, event);
      return event.defaultPrevented;
    };
    expect(click()).toBe(true);
    later();
    expect(click()).toBe(false);
  });
});

describe("사람 신고", () => {
  async function openStage(id: string) {
    await room();
    act(() => openProfile(id));
    fireEvent.click(await screen.findByTestId("member-profile-report"));
    await screen.findByTestId("member-report-stage");
    // 확인 단계의 단추는 제 시계(0.5초)로 두 번 누르기를 막는다.
    fireEvent.click(confirm());
    await waitFor(() => expect(confirm().dataset.armed).toBe("true"));
    later();
  }
  const confirm = () => inside(by("member-report-stage")).getByRole("button", { name: /^신고하기/ });

  it("프로필 창 안에서 같은 차례로 묻고 보낸다. 화면에서 가려지는 글은 없다", async () => {
    const asked = createDeferred<Reply>();
    server.check = () => asked.promise;
    await openStage(LOUD);
    pick("other");
    expect(line()).toBe("확인하고 있어요");
    fireEvent.click(confirm());
    await settle();
    expect(sent).toEqual([]);
    await act(async () => asked.resolve(ok({ nameHidden: false })));
    await waitFor(() => expect(line()).toBe(`관리자에게 이 사람의 이름과 사진과 내 이름만 보여요. ${MARK.name} 님에게는 알리지 않아요`));
    fireEvent.change(by("report-note"), { target: { value: "사진이 이상해요" } });
    fireEvent.click(confirm());
    await waitFor(() => expect(by("member-profile-reported").textContent).toContain("신고했어요"));
    expect(sent).toEqual([{ target: { kind: "member", id: LOUD }, reason: "other", note: "사진이 이상해요" }]);
    expect(leaks(by("timeline-virtuoso"))).toContain(MARK.body);
    expect(screen.queryByTestId("hidden-message")).toBeNull();
  });

  it("에이전트면 알리고 말고를 말하지 않는다", async () => {
    await openStage(BOT);
    await waitFor(() => expect(line()).toBe("관리자에게 이 에이전트의 이름과 사진과 내 이름만 보여요"));
  });

  it("볼 사람이 없으면 가렸다고 말하지 않는다", async () => {
    server.send = () => outcome({ sent: false, operatorContactUrl: "https://example.test/help" });
    await openStage(LOUD);
    pick("spam");
    await waitFor(() => expect(line()).toContain("관리자에게"));
    fireEvent.click(confirm());
    await waitFor(() => expect(by("member-profile-reported").textContent).toContain("이 신고를 볼 사람이 없어요"));
    expect(by("member-profile-reported").textContent).not.toContain("가렸어요");
  });

  it("내 프로필에는 없다", async () => {
    await room();
    act(() => openProfile(ME));
    await screen.findByRole("dialog");
    await settle();
    expect(screen.queryByTestId("member-profile-report")).toBeNull();
  });
});
