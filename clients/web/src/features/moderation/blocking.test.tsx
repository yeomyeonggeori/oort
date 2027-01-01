// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within as inside } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RosterMember } from "@momo/core/lib/api";
import { createDeferred } from "@momo/core/testkit";
import { MemberProfileDialog } from "@/features/directory/LazyMemberProfileDialog";
import { MemberProfileProvider } from "@/features/directory/MemberProfileProvider";
import { useOpenMemberProfile } from "@/features/directory/memberProfileContext";
import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { SettingsRoute } from "@/features/settings/SettingsRoute";
import { Timeline } from "@/features/timeline/Timeline";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { HiddenProvider } from "./HiddenProvider";
import { HiddenRow } from "./hiddenParts";
import { BOT, CH, directory, hiding, installDom, leaks, loud, LOUD, MARK, ME, quietClient, roster, say, session, within, WS } from "./hiddenTestKit";
import { PRESS_GUARD_MS } from "./usePressGuard";

// 차단하기와 풀기 (ADR-0241 D6 · D11). 글의 메뉴 · 신고한 뒤 · 프로필 · 설정이 모두 같은 길을 지난다. 서버와 가상 목록만 가짜이고, 서버는 차단한
// 사람을 기억한다.

vi.mock("react-virtuoso", async () => ({ Virtuoso: (await import("./hiddenTestKit")).FlatVirtuoso }));
vi.mock("@/features/settings/ProfileSection", () => ({ ProfileSection: () => <div data-testid="section-profile" /> }));

type Reply = { status: number; body: unknown };
const BAD = 2;
const GONE = "00000000-0000-7000-8000-000000000199";
const ok = (body: unknown): Reply => ({ status: 200, body });
const refuse = (status: number, code: string): Reply => ({ status, body: { error: { code, message: "x" } } });

let ko: AppLocale;
let blocked: string[];
let server: { has: boolean; put: () => Reply | Promise<Reply> | null; remove: () => Reply | null; members: RosterMember[] };
let changes: string[];
let clock: number;
const later = (ms = PRESS_GUARD_MS) => { clock += ms; };

beforeAll(async () => {
  installDom();
  ko = await koreanLocale();
  await Promise.all([HiddenRow.preload(), MemberProfileDialog.preload()]);
});
beforeEach(() => {
  blocked = [];
  changes = [];
  clock = 10_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  server = { has: true, put: () => null, remove: () => null, members: roster };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://oort.test");
    const target = /\/blocks\/(.+)$/.exec(pathname)?.[1];
    const answer = async (): Promise<Reply> => {
      if (pathname.includes("/members/me/blocks") && !server.has) return refuse(404, "not_found");
      if (target !== undefined) {
        changes.push(`${init!.method} ${target}`);
        const said = await (init!.method === "PUT" ? server.put() : server.remove());
        if (said) return said;
        blocked = blocked.filter((id) => id !== target);
        if (init!.method === "DELETE") return { status: 204, body: null };
        blocked.unshift(target);
        return ok({ memberId: target, blockedAtMs: 5 });
      }
      if (pathname.endsWith("/members/me/blocks")) return ok({ blocks: blocked.map((memberId) => ({ memberId, blockedAtMs: 5 })) });
      if (pathname.endsWith("/reports/mine")) return ok({ reports: [] });
      if (pathname.endsWith("/reports/check")) return ok({ nameHidden: false });
      if (pathname.endsWith("/moderation/reports")) return ok({ sent: true, nameHidden: false, noteDropped: false });
      if (pathname.endsWith("/roster")) return ok({ members: server.members });
      if (pathname.endsWith("/channels")) return ok({ channels: [{ id: CH, workspaceId: WS, kind: "public", name: "제품", muted: false }] });
      return refuse(404, "not_found");
    };
    const { status, body } = await answer();
    return new Response(body === null ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const by = (id: string) => screen.getByTestId(id);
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
    { locale: ko, value: hiding([]), client: quietClient(), sessionValue: session }
  ));
  await waitFor(() => expect(screen.getAllByTestId("timeline-message")).toHaveLength(3));
}
async function menu(seq: number) {
  fireEvent.contextMenu(document.querySelector(`[data-testid="timeline-message"][data-seq="${seq}"]`)!);
  return screen.findByRole("menu");
}
const blockItem = (list: HTMLElement) => inside(list).queryByRole("menuitem", { name: "차단하기" });
/** 확인 단추는 제 시계로 두 번 누르기를 막는다. */
async function confirm() {
  await waitFor(() => expect(by("block-stage-confirm").dataset.armed).toBe("true"));
  later();
  fireEvent.click(by("block-stage-confirm"));
}

describe("글의 메뉴", () => {
  it("다른 사람의 글에만 있다. 내 글과 에이전트의 글에는 없다", async () => {
    await room();
    for (const [seq, has] of [[1, false], [BAD, true], [3, false]] as const) {
      const list = await menu(seq);
      expect(blockItem(list) !== null, `${seq}번 글`).toBe(has);
      fireEvent.keyDown(list, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
  });

  it("묻는 한 장에 세 줄이 서고, 차단하면 그 글이 가려지고 바로 풀 수 있다", async () => {
    await room();
    fireEvent.click(blockItem(await menu(BAD))!);
    await screen.findByTestId("block-stage");
    expect(by("block-stage").textContent).toContain(`${MARK.name} 님을 차단할까요?`);
    expect([...by("block-lines").querySelectorAll("li")].map((line) => line.textContent)).toEqual([
      "1:1은 서로 보낼 수 없어요. 알리지는 않지만 짐작할 수 있어요",
      "이 사람의 글과 알림을 가려요",
      "업무와 승인은 그대로예요",
    ]);
    expect(changes).toEqual([]);
    await confirm();
    await waitFor(() => expect(by("block-done").textContent).toBe(`${MARK.name} 님을 차단했어요`));
    expect(changes).toEqual([`PUT ${LOUD}`]);
    expect(leaks(by("timeline-virtuoso"))).toEqual([]);
    expect(by("hidden-message").getAttribute("aria-label")).toBe("차단한 사람의 글 보기");

    // 두 번 누르기가 「차단 풀기」까지 넘어가지 않는다.
    fireEvent.click(by("block-undo"));
    await settle();
    expect(changes).toHaveLength(1);
    later();
    fireEvent.click(by("block-undo"));
    await waitFor(() => expect(leaks(by("timeline-virtuoso"))).toContain(MARK.body));
    expect(changes[1]).toBe(`DELETE ${LOUD}`);
    await waitFor(() => expect(screen.queryByTestId("report-card")).toBeNull());
  });

  it("관리자나 소유자면 공지도 가린다고 말한다", async () => {
    for (const role of ["admin", "owner"] as const) {
      server.members = roster.map((member) => (member.id === LOUD ? { ...member, role } : member));
      await room();
      fireEvent.click(blockItem(await menu(BAD))!);
      await waitFor(() => expect(screen.getByTestId("block-lines").textContent).toContain("이 사람의 글과 공지, 알림을 가려요"));
      cleanup();
    }
  });

  it.each([
    [refuse(500, "internal"), "차단하지 못했어요"],
    [refuse(409, "block_limit_reached"), "더 차단할 수 없어요"],
    [refuse(404, "not_found"), "지금은 차단할 수 없는 멤버예요"],
  ])("안 됐으면 까닭을 한 줄로 말하고 글은 그대로다 — %j", async (answer, line) => {
    server.put = () => answer;
    await room();
    fireEvent.click(blockItem(await menu(BAD))!);
    await screen.findByTestId("block-stage");
    await confirm();
    await waitFor(() => expect(by("block-stage-error").textContent).toBe(line));
    expect(leaks(by("timeline-virtuoso"))).toContain(MARK.body);
  });

  it("보내는 동안에는 두 번 나가지 않고, Esc로 닫히지 않는다", async () => {
    const answer = createDeferred<Reply>();
    server.put = () => answer.promise;
    await room();
    fireEvent.click(blockItem(await menu(BAD))!);
    await screen.findByTestId("block-stage");
    await confirm();
    await settle();
    fireEvent.click(by("block-stage-confirm"));
    fireEvent.keyDown(by("report-card"), { key: "Escape" });
    await settle();
    expect(changes).toHaveLength(1);
    expect(screen.queryByTestId("block-stage")).not.toBeNull();
    await act(async () => answer.resolve(ok({ memberId: LOUD, blockedAtMs: 5 })));
    await screen.findByTestId("block-done");
  });
});

describe("차단이 없는 옛 서버(404)", () => {
  it("메뉴에도 프로필에도 설정에도 없다. 신고는 그대로 있다", async () => {
    server.has = false;
    await room();
    const list = await menu(BAD);
    expect(blockItem(list)).toBeNull();
    expect(inside(list).queryByRole("menuitem", { name: "신고하기" })).not.toBeNull();
    fireEvent.keyDown(list, { key: "Escape" });
    act(() => openProfile(LOUD));
    await screen.findByTestId("member-profile-report");
    expect(screen.queryByTestId("member-profile-block")).toBeNull();
    cleanup();
    settings();
    await screen.findByRole("button", { name: "내가 한 신고" });
    expect(screen.queryByRole("button", { name: "차단한 사람" })).toBeNull();
  });
});

describe("신고한 뒤", () => {
  const report = async (seq: number) => {
    await room();
    fireEvent.click(inside(await menu(seq)).getByRole("menuitem", { name: "신고하기" }));
    await screen.findByTestId("report-card");
    await waitFor(() => expect(by("report-notice").textContent).toContain("관리자에게"));
    later();
    fireEvent.click(by("report-reason-spam"));
    fireEvent.click(by("report-send"));
    await screen.findByTestId("report-result");
    later();
  };

  it("「○○ 님 차단하기」로 같은 물음에 이어진다. 묻지 않고 차단하지는 않는다", async () => {
    await report(BAD);
    expect(by("report-then-block").textContent).toBe(`${MARK.name} 님 차단하기`);
    fireEvent.click(by("report-then-block"));
    await screen.findByTestId("block-stage");
    await settle();
    expect(changes).toEqual([]);
    await confirm();
    await screen.findByTestId("block-done");
    expect(changes).toEqual([`PUT ${LOUD}`]);
  });

  it("에이전트의 글이면 없다", async () => {
    await report(3);
    expect(screen.queryByTestId("report-then-block")).toBeNull();
  });
});

describe("프로필", () => {
  const profile = async (id: string) => {
    await room();
    act(() => openProfile(id));
    await screen.findByRole("dialog");
    await settle();
    later();
  };

  it("차단하면 「차단했어요」와 금지 표시가 서고, 같은 자리에서 바로 푼다", async () => {
    await profile(LOUD);
    fireEvent.click(by("member-profile-block"));
    await screen.findByTestId("block-stage");
    // 물음이 얼굴 자리를 대신한다(확정 시안). 얼굴과 본문은 걷히기만 하고 X 는 남는다.
    for (const id of ["member-profile-hero", "member-profile-body"]) expect(by(id).closest(".hidden"), id).not.toBeNull();
    expect(by("member-profile-close")).not.toBeNull();
    await confirm();
    await waitFor(() => expect(by("member-profile-blocked").textContent).toBe("차단했어요"));
    expect(by("member-profile-hero").closest(".hidden")).toBeNull();
    // 표시는 핸들 바로 아래에 금지 그림과 함께 선다. 폰과 같다.
    expect(by("member-profile-handle").nextElementSibling).toBe(by("member-profile-blocked"));
    expect(by("member-profile-blocked").querySelector("svg.lucide-ban")).not.toBeNull();
    expect(by("member-profile-dm").textContent).toBe("대화 보기");
    expect(by("member-profile-hero").querySelector(".block-face svg.lucide-ban")).not.toBeNull();
    expect(by("member-profile-unblock").textContent).toBe("차단 풀기");
    expect(document.activeElement).toBe(by("member-profile-unblock"));
    later();
    fireEvent.click(by("member-profile-unblock"));
    await waitFor(() => expect(by("member-profile-block").textContent).toBe("차단하기"));
    expect(screen.queryByTestId("member-profile-blocked")).toBeNull();
    expect(changes).toEqual([`PUT ${LOUD}`, `DELETE ${LOUD}`]);
  });

  it("취소와 Esc는 단계만 내리고 초점을 「차단하기」로 돌린다", async () => {
    await profile(LOUD);
    for (const leave of [() => fireEvent.click(by("block-stage-cancel")), () => fireEvent.keyDown(by("block-stage"), { key: "Escape" })]) {
      later();
      fireEvent.click(by("member-profile-block"));
      await screen.findByTestId("block-stage");
      leave();
      await waitFor(() => expect(screen.queryByTestId("block-stage")).toBeNull());
      expect(document.activeElement).toBe(by("member-profile-block"));
    }
    expect(changes).toEqual([]);
  });

  it("X는 묻는 동안 창을 닫고, 보내는 동안에는 듣지 않는다", async () => {
    const answer = createDeferred<Reply>();
    server.put = () => answer.promise;
    await profile(LOUD);
    fireEvent.click(by("member-profile-block"));
    await screen.findByTestId("block-stage");
    await confirm();
    await waitFor(() => expect(changes).toHaveLength(1));
    fireEvent.click(by("member-profile-close"));
    expect(screen.queryByRole("dialog")).not.toBeNull();
    await act(async () => answer.resolve(refuse(500, "internal")));
    await waitFor(() => expect(by("block-stage-error")).not.toBeNull());
    fireEvent.click(by("member-profile-close"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("에이전트와 나에게는 없다", async () => {
    for (const id of [BOT, ME]) {
      await profile(id);
      expect(screen.queryByTestId("member-profile-block"), id).toBeNull();
      cleanup();
    }
  });
});

function settings() {
  render(within(<HiddenProvider><SettingsRoute /></HiddenProvider>, { locale: ko, value: hiding([]), client: quietClient(), route: "/settings?section=blockedPeople" }));
}

describe("설정의 「차단한 사람」", () => {
  const rows = () => screen.queryAllByTestId("blocked-person");

  it("이름과 「차단 풀기」가 서고, 떠난 사람은 「떠난 멤버」다. 풀면 그 줄만 사라진다", async () => {
    blocked = [LOUD, GONE];
    settings();
    await waitFor(() => expect(rows().map((row) => inside(row).getByRole("button").textContent)).toEqual(["차단 풀기", "차단 풀기"]));
    await waitFor(() => expect(rows()[0]!.textContent).toContain(MARK.name));
    expect(rows()[1]!.textContent).toContain("떠난 멤버");
    // 좁은 카드에서도 단추가 이름 아래로 내려가지 않는다.
    expect(rows().every((row) => row.hasAttribute("data-keep"))).toBe(true);
    fireEvent.click(inside(rows()[1]!).getByRole("button"));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]!.textContent).toContain(MARK.name);
    expect(changes).toEqual([`DELETE ${GONE}`]);
  });

  it("아무도 없으면 그렇다고 말한다", async () => {
    settings();
    await waitFor(() => expect(by("blocked-people-empty").textContent).toBe("차단한 사람이 없어요"));
  });

  it("못 풀었으면 그 줄이 남고 까닭을 말한다", async () => {
    blocked = [LOUD];
    server.remove = () => refuse(500, "internal");
    settings();
    await waitFor(() => expect(rows()).toHaveLength(1));
    fireEvent.click(by("blocked-person-undo"));
    await waitFor(() => expect(rows()[0]!.textContent).toContain("차단을 풀지 못했어요"));
  });
});
