// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within as inside } from "@testing-library/react";
import { useState } from "react";
import { onlineManager, type QueryClient } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deskKey } from "@momo/core/features/moderation/deskList";
import type { RosterMember } from "@momo/core/lib/api";
import { createDeferred } from "@momo/core/testkit";
import type { SessionContextValue } from "@/app/session";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";
import { HiddenProvider } from "./HiddenProvider";
import { hiding, installDom, ME, PEER, quietClient, roster, session, within, WS } from "./hiddenTestKit";
import { ReportsDesk } from "./ReportsDesk";
import { useOpenReports } from "./useOpenReports";
import { PRESS_GUARD_MS } from "./usePressGuard";

// 처리함 (ADR-0241 D7 · D11). 서버만 가짜다: 목록은 아무것도 열지 않고, 자세히를 부른 것만 「열어 본 것」으로 세고, 끝난 것을 또 누르면 409다.
// 문장의 글자는 코어의 `desk.test.ts`가 D11과 맞춰 본다: 여기는 어느 말과 단추가 언제 서고, 무엇이 서버로 가는지다.

type Reply = { status: number; body: unknown };
interface Case {
  id: string;
  target: { kind: string; id: string };
  openedAtMs: number;
  outcome: string | null;
  history: { action: string; by?: { memberId: string; name: string }; atMs: number; messageDeleted: boolean; note?: string }[];
  [key: string]: unknown;
}
const ok = (body: unknown): Reply => ({ status: 200, body });
const refuse = (status: number, code = "x"): Reply => ({ status, body: { error: { code, message: "x" } } });

const NOW = Date.UTC(2026, 11, 26, 3), HOUR = 3_600_000;
const id = (n: number) => `0199cccc-0000-7000-8000-${String(n).padStart(12, "0")}`;
const TAE = id(101), OTHER = id(102), SHIP = id(103);
const other = { memberId: OTHER, name: "강도윤" }, mine = { memberId: ME.toUpperCase(), name: "서하늘" };
const report = (n: number, over: object = {}) => ({
  id: id(700 + n), reason: "harassment", reportedAtMs: NOW, by: { memberId: PEER, name: "도윤재" }, changed: false,
  copy: { name: "문태경", messageType: "text", body: `${n}번 글`, cardWords: [], edited: false, files: [] }, ...over,
});
const made = (n: number, over: Partial<Case> = {}): Case => ({
  id: id(n), target: { kind: "message", id: id(500 + n) }, openedAtMs: NOW - 10 * HOUR + n, outcome: null, nameHidden: false, gone: false,
  whose: { memberId: TAE, name: "문태경", kind: "human" }, place: { kind: "public", channelId: id(900), name: "낭독회" }, reports: [report(n)],
  takeDown: "you", removal: "allowed", history: [], ...over,
});
const ended = (n: number, outcome: string, by: typeof other, action: string): Case => made(n, { outcome, history: [{ action, by, atMs: NOW - 26 * HOUR, messageDeleted: false }] });
const OUTCOME: Record<string, string> = { keep: "kept", delete_message: "message_deleted", restore_expression: "expression_restored", delete_expression: "expression_deleted" };

interface Press { action: string; seen?: string; deleteMessage?: boolean; note?: string }
function finish(found: Case, by: typeof other, press: Press) {
  found.outcome = press.action === "remove_member" ? (press.deleteMessage ? "message_deleted_member_removed" : "member_removed") : OUTCOME[press.action]!;
  found.history.push({ action: press.action, by, atMs: Date.now(), messageDeleted: false });
}

let ko: AppLocale;
let cases: Case[];
let more: boolean;
let role: RosterMember["role"];
let answer: { list?: () => Reply; detail?: (n: number) => Reply | Promise<Reply> | undefined; press?: (found: Case, press: Press) => Reply | "cut" | undefined | Promise<undefined>; contact?: string; photo?: string };
let opened: number[];
let presses: (Press & { of: number })[];
let files: number;
let personal: { onFrame(frame: unknown): void } | null;

beforeAll(async () => {
  installDom();
  ko = await koreanLocale();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"], now: NOW });
  cases = [made(1), made(2), made(3)];
  more = false;
  role = "admin";
  answer = { contact: "https://ops.example.test" };
  opened = [];
  presses = [];
  files = 0;
  onScreen = new Set([id(1), id(2), id(3)]);
  vi.stubGlobal("IntersectionObserver", Watch);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { status, body } = await reply(new URL(String(input), "http://oort.test"), init);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function reply({ pathname, searchParams }: URL, init?: RequestInit): Promise<Reply> {
  if (pathname.endsWith(`/workspaces/${WS}`)) return ok({ workspace: { id: WS, slug: "w", name: "낭독 모임", updatedAtMs: 1, ...(answer.contact ? { operatorContactUrl: answer.contact } : {}) } });
  if (pathname.endsWith("/roster")) return ok({ members: [...roster.map((one) => (one.id === ME ? { ...one, role } : one)), { ...roster[1]!, id: TAE, displayName: "문태경", handle: "taekyung", avatarUrl: answer.photo }, { ...roster[1]!, id: SHIP, kind: "agent", displayName: "배송 길잡이", handle: "ship" }] });
  if (pathname.endsWith("/reports/mine")) return ok({ reports: [] });
  const [, caseId, tail] = pathname.split("/moderation/cases")[1]?.split("/") ?? [];
  if (!pathname.includes("/moderation/cases")) return refuse(404);
  if (caseId === undefined) {
    const list = answer.list?.();
    if (list) return list;
    const rows = cases.filter((one) => (one.outcome !== null) === (searchParams.get("list") === "ended"));
    return ok({ openCount: cases.filter((one) => one.outcome === null).length, cases: rows.map((one) => ({ id: one.id, kind: one.target.kind, openedAtMs: one.openedAtMs, outcome: one.outcome })), ...(more ? { nextCursor: "next" } : {}) });
  }
  const found = cases.find((one) => one.id === caseId);
  if (tail === "files") return (files += 1), refuse(500);
  if (tail === "actions") {
    const press = JSON.parse(String(init!.body)) as Press;
    presses.push({ of: Number(caseId.slice(-3)), ...press });
    if (!found) return refuse(404);
    const special = await answer.press?.(found, press);
    if (special === "cut") throw new TypeError("Failed to fetch");
    if (special) return special;
    if (press.action === "note") {
      found.history.push({ action: "note", by: mine, atMs: Date.now(), messageDeleted: false, note: press.note });
      return ok({ outcome: found.outcome });
    }
    if ((found.outcome ?? "open") !== press.seen) return refuse(409, "case_closed");
    finish(found, mine, press);
    return ok({ outcome: found.outcome });
  }
  const n = Number(caseId.slice(-3));
  opened.push(n);
  return (await answer.detail?.(n)) ?? (found ? ok(found) : refuse(404));
}

/** 화면에 보이는 것을 시험이 정한다. */
let onScreen: Set<string>;
const watches = new Set<Watch>();
class Watch {
  private readonly nodes = new Set<HTMLElement>();
  constructor(private readonly tell: (entries: { target: Element; intersectionRatio: number }[]) => void) {}
  readonly look = () => this.nodes.size > 0 && this.tell([...this.nodes].map((target) => ({ target, intersectionRatio: onScreen.has(target.dataset.case ?? "") ? 1 : 0 })));
  observe(node: HTMLElement) {
    watches.add(this);
    this.nodes.add(node);
    queueMicrotask(this.look);
  }
  disconnect() {
    watches.delete(this);
    this.nodes.clear();
  }
}

const go = (ms = 30) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** 끝난 말을 보여 둔 카드가 접혀 사라질 때까지. */
const fold = async () => {
  await go(1300);
  await go(240);
  await go();
};
const scroll = async (...numbers: number[]) => {
  onScreen = new Set(numbers.map(id));
  act(() => watches.forEach((watch) => watch.look()));
  await go();
};
const signal = async () => {
  act(() => personal!.onFrame({ type: "moderation.changed" }));
  await go();
};
const card = (n: number) => document.querySelector<HTMLElement>(`[data-case="${id(n)}"]`);
const at = (n: number, testId: string) => card(n)!.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const press = async (n: number, testId: string) => {
  fireEvent.click(at(n, testId)!);
  await go();
};
const menu = async (n: number) => {
  fireEvent.keyDown(at(n, "case-more")!, { key: "Enter" });
  await go();
  return screen.getByRole("menu");
};
const choose = async (n: number, testId: string) => {
  fireEvent.click(inside(await menu(n)).getByTestId(testId));
  await go();
  // 메뉴가 닫힌 뒤 새로 선 단추는 0.4초 동안 누르지 않은 것으로 친다.
  await go(PRESS_GUARD_MS);
};
const words = (n: number) => card(n)?.textContent ?? "";

let client: QueryClient;
let reports!: ReturnType<typeof useOpenReports>;
let leaveDesk!: () => void;
/** 배지는 늘 서 있고, 처리함은 인박스를 볼 때만 선다. */
function Place() {
  const [there, setThere] = useState(true);
  leaveDesk = () => setThere(false);
  reports = useOpenReports();
  return there ? <ReportsDesk /> : null;
}
async function desk({ wait = 1000 } = {}) {
  const sessionValue: SessionContextValue = {
    ...session,
    realtime: { subscribePersonal: (_id: string, on: NonNullable<typeof personal>) => { personal = on; return () => { personal = null; }; } } as never,
  };
  client = quietClient();
  render(within(<HiddenProvider><Place /></HiddenProvider>, { locale: ko, value: hiding([]), client, sessionValue }));
  await go();
  // 막 선 단추의 0.4초를 넘긴다.
  await go(wait);
}

describe("열어 본 것 (D7)", () => {
  it("화면에 보인 카드만, 위에서부터 하나씩 읽는다. 목록을 읽은 것과 안 보인 카드는 열어 본 것이 아니다", async () => {
    const first = createDeferred<Reply>();
    answer.detail = (n) => (n === 1 ? first.promise : undefined);
    onScreen = new Set([id(1), id(2)]);
    await desk({ wait: 0 });
    // 위 카드의 키를 알기 전에는 아래를 열지 않는다: 자라며 화면 밖으로 밀 수 있다.
    expect(opened).toEqual([1]);
    first.resolve(ok(cases[0]));
    await go();
    expect(opened).toEqual([1, 2]);
    expect(card(3)?.getAttribute("aria-busy")).toBe("true");
    await scroll(3);
    expect(opened).toEqual([1, 2, 3]);
  });

  it("위 카드의 답이 늦으면 아래 카드를 끝까지 세워 두지는 않는다", async () => {
    answer.detail = (n) => (n === 1 ? new Promise<Reply>(() => undefined) : undefined);
    await desk({ wait: 0 });
    expect(opened).toEqual([1]);
    await go(1500);
    expect(opened).toEqual([1, 2, 3]);
  });

  it("끝난 신고는 접혀 있고, 펴서 보인 줄만 읽는다", async () => {
    cases = [ended(11, "message_deleted", other, "delete_message"), ended(12, "kept", mine, "keep")];
    onScreen = new Set([id(12)]);
    await desk();
    const head = screen.getByTestId("desk-ended");
    expect([head.textContent, head.getAttribute("aria-expanded"), opened]).toEqual(["끝난 신고2", "false", []]);
    fireEvent.click(head);
    await go();
    expect(opened).toEqual([12]);
    await scroll(11, 12);
    const [first, second] = screen.getAllByTestId("case-ended");
    expect(first!.textContent).toContain("글을 지웠어요 · 강도윤 · 어제");
    expect(second!.textContent).toContain("그대로 뒀어요 · 서하늘 · 어제");
    // 그때의 글은 줄을 눌러야 보인다.
    expect(first!.textContent).not.toContain("11번 글");
    fireEvent.click(first!.querySelector("button")!);
    expect(first!.textContent).toContain("11번 글");
    expect(inside(first!).queryByTestId("case-actions")).toBeNull();
  });
});

describe("카드의 속 (D11)", () => {
  it("「신고한 뒤 고친 글」은 바뀌었을 때만, 「이미 지워진 글」은 지워졌을 때만 붙는다", async () => {
    cases = [made(1, { reports: [report(1, { changed: true })] }), made(2), made(3, { gone: true, reports: [report(3, { changed: true })] })];
    await desk();
    expect([1, 2, 3].map((n) => at(n, "case-mark")?.textContent ?? null)).toEqual(["신고한 뒤 고친 글", null, "이미 지워진 글"]);
  });

  it("누구의 것 · 어디 · 언제 · 사유 · 누가 · 한 줄이 서고, 「하루 지남」은 하루가 지났을 때만 붙는다", async () => {
    cases = [made(1, { openedAtMs: NOW - 24 * HOUR, reports: [report(1, { reason: "other", note: "또 그래요" })] }), made(2, { place: { kind: "private" }, nameHidden: true, reports: [report(2, { by: undefined })] })];
    await desk();
    for (const part of ["문태경", "#낭독회 · 어제 신고", "하루 지남", "1번 글", "기타", "도윤재 님이 신고", "또 그래요"]) expect(words(1), part).toContain(part);
    for (const part of ["비공개 채널 · 10시간 전 신고", "이름을 가린 신고 · 누가 시킨 글인지 몰라서예요"]) expect(words(2), part).toContain(part);
    expect(at(2, "case-late")).toBeNull();
  });

  it("신고된 글의 링크는 눌리지 않고, 붙은 그림은 누르기 전에는 받지도 않는다", async () => {
    const file = { id: id(801), name: "사진.png", mime: "image/png", sizeBytes: 100 };
    cases = [made(1, { reports: [report(1, { copy: { name: "문태경", body: "[여기](https://bad.example.test) https://bad.example.test", cardWords: ["https://card.example.test"], edited: false, files: [file] } })] })];
    await desk();
    expect(words(1)).toContain("[여기](https://bad.example.test)");
    expect(card(1)!.querySelector("a")).toBeNull();
    expect([files, at(1, "case-file")!.getAttribute("aria-expanded")]).toEqual([0, "false"]);
    await press(1, "case-file");
    // 내려받는 것이 아니라 카드 안에서 펴진다.
    expect([files, at(1, "case-file")!.getAttribute("aria-expanded")]).toEqual([1, "true"]);
  });

  it("사람의 신고에는 신고한 때의 모습만 선다. 그때 사진이 없었으면 지금의 사진을 대신 보이지 않는다", async () => {
    answer.photo = "/now.png";
    cases = [made(1, { target: { kind: "member", id: TAE }, place: undefined, takeDown: undefined })];
    await desk();
    expect(card(1)!.querySelectorAll("header img")).toHaveLength(1);
    expect(at(1, "case-subject")!.textContent).toContain("문태경@taekyung · 멤버");
    expect(at(1, "case-subject")!.querySelector("img")).toBeNull();
  });
});

describe("끝내기 (D7)", () => {
  it("「그대로 두기」는 묻지 않고 끝난다. 끝낸 말은 서버가 한 것이고, 카드는 접히고 남은 수가 준다", async () => {
    cases = [made(1)];
    await desk();
    expect(reports.count).toBe(1);
    const sent = createDeferred<undefined>();
    answer.press = () => sent.promise;
    await press(1, "case-keep");
    // 보내는 동안에는 또 눌러도 한 번이고, 다른 것도 누를 수 없다.
    await press(1, "case-keep");
    await press(1, "case-delete");
    expect(at(1, "case-ask")).toBeNull();
    sent.resolve(undefined);
    await go();
    expect(presses).toEqual([{ of: 1, action: "keep", seen: "open" }]);
    expect(at(1, "case-done")?.textContent).toBe("그대로 뒀어요");
    expect(at(1, "case-actions")).toBeNull();
    expect(reports.count).toBe(0);
    await fold();
    expect(card(1)).toBeNull();
    expect(screen.getByTestId("desk-empty").textContent).toBe("확인할 신고가 없어요");
  });

  it("「글 지우기」는 한 번 더 묻는다. 물리면 초점이 돌아오고, 지우면 초점은 다음 카드의 「더 보기」로 간다", async () => {
    await desk();
    at(1, "case-delete")!.focus();
    await press(1, "case-delete");
    expect(at(1, "case-ask")?.textContent).toBe("쓴 사람도 지워진 것을 알게 돼요. 되돌릴 수 없어요");
    expect(document.activeElement).toBe(at(1, "case-cancel"));
    await go(PRESS_GUARD_MS);
    await press(1, "case-cancel");
    expect(document.activeElement).toBe(at(1, "case-delete"));
    await go(PRESS_GUARD_MS);
    await press(1, "case-delete");
    // Esc도 「취소」와 같다.
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await go();
    expect([at(1, "case-ask"), document.activeElement === at(1, "case-delete"), presses]).toEqual([null, true, []]);
    await go(PRESS_GUARD_MS);
    await press(1, "case-delete");
    await go(PRESS_GUARD_MS);
    await press(1, "case-confirm");
    expect(presses).toEqual([{ of: 1, action: "delete_message", seen: "open" }]);
    expect(at(1, "case-done")?.textContent).toBe("글을 지웠어요");
    await fold();
    expect(document.activeElement).toBe(at(2, "case-more"));
  });

  it("0.4초 안의 두 번 누르기는 확인을 건너뛰지 않는다. 물린 자리에 다시 선 단추도 같다", async () => {
    await desk();
    fireEvent.click(at(1, "case-delete")!);
    fireEvent.click(at(1, "case-confirm")!);
    await go(PRESS_GUARD_MS - 50);
    fireEvent.click(at(1, "case-confirm")!);
    await go();
    expect(presses).toEqual([]);
    await go();
    fireEvent.click(at(1, "case-cancel")!);
    fireEvent.click(at(1, "case-keep")!);
    await go();
    expect(presses).toEqual([]);
    await go(PRESS_GUARD_MS);
    await press(1, "case-keep");
    expect(presses).toHaveLength(1);
  });

  it("윗 카드가 빠져 손 밑으로 막 올라온 카드의 누름은 버린다", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { top: 300 * [...document.querySelectorAll("[data-case]")].indexOf(this) } as DOMRect;
    });
    const mouse = (n: number) => {
      fireEvent.pointerDown(at(n, "case-keep")!);
      fireEvent.click(at(n, "case-keep")!, { detail: 1 });
    };
    await desk();
    mouse(1);
    await go();
    await fold();
    expect(card(1)).toBeNull();
    mouse(2);
    await go();
    expect(presses.map(({ of }) => of)).toEqual([1]);
    await go(1000);
    mouse(2);
    await go();
    expect(presses.map(({ of }) => of)).toEqual([1, 2]);
  });

  it("남이 먼저 끝냈으면(409) 다시 읽어 누가 무엇을 했는지 보이고, 「확인」을 누를 때까지 서 있다", async () => {
    await desk();
    finish(cases[0]!, other, { action: "delete_message" });
    const again = createDeferred<Reply>();
    answer.detail = (n) => (n === 1 ? again.promise : undefined);
    await press(1, "case-keep");
    expect(presses).toEqual([{ of: 1, action: "keep", seen: "open" }]);
    // 다시 읽는 동안에는 아직 보내는 중이다. 「확인하지 못했어요. 다시 눌러 주세요」가 스쳐 지나가지 않는다.
    expect([at(1, "case-failure"), at(1, "case-raced"), at(1, "case-keep")?.getAttribute("aria-busy")]).toEqual([null, null, "true"]);
    again.resolve(ok(cases[0]));
    await go();
    expect(at(1, "case-raced")?.textContent).toBe("강도윤 님이 먼저 끝냈어요글을 지웠어요확인");
    expect(at(1, "case-actions")).toBeNull();
    await go(5000);
    expect(card(1)).not.toBeNull();
    await press(1, "case-seen");
    await go(240);
    await go();
    expect(card(1)).toBeNull();
  });

  it("답을 못 받아 다시 누르면 성공으로 보인다: 409를 받고 다시 읽으니 끝낸 사람이 나이고 한 일이 같다", async () => {
    let lost = true;
    answer.press = (found, sent) => {
      if (!lost) return undefined;
      lost = false;
      finish(found, mine, sent);
      return "cut";
    };
    await desk();
    // 다시 읽기가 먼저 답을 알려 주지 않게 붙든다: 누른 사람이 보는 것은 「확인하지 못했어요」뿐이다.
    answer.detail = (n) => (n === 1 && lost === false && presses.length < 2 ? refuse(503) : undefined);
    await press(1, "case-delete");
    await go(PRESS_GUARD_MS);
    await press(1, "case-confirm");
    expect(at(1, "case-failure")?.textContent).toBe("끝났는지 확인하지 못했어요. 다시 눌러 주세요");
    expect(at(1, "case-raced")).toBeNull();
    await press(1, "case-confirm");
    expect(presses.map(({ action }) => action)).toEqual(["delete_message", "delete_message"]);
    expect(at(1, "case-done")?.textContent).toBe("글을 지웠어요");
  });

  it("끊긴 채 누르면 바로 못 했다고 말하고, 이어진 뒤에 혼자 나가지 않는다", async () => {
    await desk();
    answer.press = () => "cut";
    act(() => onlineManager.setOnline(false));
    await press(1, "case-keep");
    expect(at(1, "case-failure")?.textContent).toBe("끝났는지 확인하지 못했어요. 다시 눌러 주세요");
    answer.press = undefined;
    act(() => onlineManager.setOnline(true));
    await go();
    expect(presses).toHaveLength(1);
  });

  it("끝낸 사람이 나여도 한 일이 다르면 성공으로 보이지 않는다: 다른 기기에서 그대로 둔 것을 여기서 지웠다고 하지 않는다", async () => {
    await desk();
    finish(cases[0]!, mine, { action: "keep" });
    await press(1, "case-delete");
    await go(PRESS_GUARD_MS);
    await press(1, "case-confirm");
    expect(at(1, "case-done")).toBeNull();
    expect(at(1, "case-raced")?.textContent).toBe("서하늘 님이 먼저 끝냈어요그대로 뒀어요확인");
  });

  it("개인 통로의 신호가 오면 다시 읽는다: 보고 있던 카드가 끝나 있으면 누르기 전에 말하고, 새 신고가 오면 카드가 선다", async () => {
    cases = [made(1)];
    await desk();
    finish(cases[0]!, other, { action: "keep" });
    cases.push(made(4));
    await signal();
    expect(at(1, "case-raced")?.textContent).toBe("강도윤 님이 먼저 끝냈어요그대로 뒀어요확인");
    // 카드의 단추를 누르려던 손이 그 자리에 막 선 「확인」을 누르지 않는다.
    await press(1, "case-seen");
    await go(240);
    await go();
    expect(card(1)).not.toBeNull();
    expect(card(4)).not.toBeNull();
    expect(reports.count).toBe(1);
    // 화면에 없는 새 카드는 신호가 와도 열지 않는다.
    expect(opened).toEqual([1, 1]);
  });

  it("볼 수 없게 된 신고는 그렇다고 말하고 「확인」으로 거둔다", async () => {
    answer.detail = (n) => (n === 1 ? refuse(404) : undefined);
    await desk();
    expect(at(1, "case-missing") ?? card(1)).not.toBeNull();
    expect(words(1)).toBe("이제 볼 수 없는 신고예요확인");
    await press(1, "case-seen");
    await go(240);
    await go();
    expect(card(1)).toBeNull();
  });
});

describe("더 보기", () => {
  it("메모는 끝내지 않고, 바로 카드에 선다. 빈 메모는 보내지 않는다. 못 남겼으면 적은 말이 칸에 남는다", async () => {
    await desk();
    await choose(1, "case-menu-note");
    const field = () => at(1, "case-note") as HTMLInputElement;
    expect([field().placeholder, document.activeElement === field()]).toEqual(["메모 (관리자만 봐요)", true]);
    answer.press = () => refuse(500);
    fireEvent.change(field(), { target: { value: " 내일 다시 볼게요 " } });
    fireEvent.submit(field().form!);
    await go();
    expect([at(1, "case-failure")?.textContent, field().value]).toEqual(["메모를 남기지 못했어요", " 내일 다시 볼게요 "]);
    answer.press = undefined;
    const again = createDeferred<Reply>();
    answer.detail = () => again.promise;
    fireEvent.submit(field().form!);
    await go();
    expect(presses.at(-1)).toEqual({ of: 1, action: "note", note: "내일 다시 볼게요" });
    // 카드에 설 때까지는 칸에 그대로 있다. 적은 말이 아무 데도 없는 때가 없다.
    expect([at(1, "case-notes"), field().value]).toEqual([null, " 내일 다시 볼게요 "]);
    again.resolve(ok(cases[0]));
    await go();
    expect(at(1, "case-notes")?.textContent).toBe("서하늘 내일 다시 볼게요");
    expect(at(1, "case-note")).toBeNull();
    expect(at(1, "case-keep")).not.toBeNull();
    await go(PRESS_GUARD_MS);
    await choose(1, "case-menu-note");
    fireEvent.submit(field().form!);
    await go();
    expect(presses).toHaveLength(2);
  });

  it("내보내기는 한 번 더 묻고, 「이 글도 지우기」는 처음에 켜져 있다. 끝낸 말은 서버가 한 것이다", async () => {
    await desk();
    expect(inside(await menu(1)).getByTestId("case-menu-remove").textContent).toBe("문태경 님 내보내기");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await go();
    await choose(1, "case-menu-remove");
    expect(at(1, "case-ask")?.textContent).toBe("모든 채널에서 빠지고 바로 로그아웃돼요. 같은 이메일로는 다시 못 들어와요");
    expect((at(1, "case-also-delete") as HTMLInputElement).checked).toBe(true);
    const rosters = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/roster")).length;
    const before = rosters();
    await press(1, "case-confirm");
    expect(presses).toEqual([{ of: 1, action: "remove_member", deleteMessage: true, seen: "open" }]);
    // 나간 사람이 멤버 목록에도 남지 않게 명부를 다시 읽는다.
    expect(rosters()).toBe(before + 1);
    expect(at(1, "case-done")?.textContent).toBe("문태경 님을 내보내고 글도 지웠어요");

    // 이미 나간 사람이라 서버가 글만 지웠다.
    answer.press = (found, sent) => (finish(found, mine, { ...sent, action: "delete_message" }), ok({ outcome: found.outcome }));
    await choose(2, "case-menu-remove");
    await press(2, "case-confirm");
    expect(at(2, "case-done")?.textContent).toBe("글을 지웠어요");
    answer.press = undefined;

    await choose(3, "case-menu-remove");
    fireEvent.click(at(3, "case-also-delete")!);
    // 물렸다가 다시 물으면 처음처럼 켜져 있다.
    await press(3, "case-cancel");
    await go(PRESS_GUARD_MS);
    await choose(3, "case-menu-remove");
    expect((at(3, "case-also-delete") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(at(3, "case-also-delete")!);
    await press(3, "case-confirm");
    expect(presses.at(-1)).toEqual({ of: 3, action: "remove_member", deleteMessage: false, seen: "open" });
    expect(at(3, "case-done")?.textContent).toBe("문태경 님을 내보냈어요");
  });

  it("소유자는 못 내보낸다고 말한다. 에이전트와 나보다 아래가 아닌 사람에게는 내보내기가 없다", async () => {
    cases = [made(1, { removal: "owner" }), made(2, { removal: undefined, whose: { memberId: SHIP, name: "배송 길잡이", kind: "agent" } }), made(3, { removal: "rank" })];
    await desk();
    const owner = inside(await menu(1)).getByTestId("case-menu-owner");
    expect([owner.textContent, owner.getAttribute("aria-disabled")]).toEqual(["소유자는 내보낼 수 없어요", "true"]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await go();
    for (const n of [2, 3]) {
      expect(inside(await menu(n)).getAllByRole("menuitem").map((item) => item.textContent), `${n}번`).toEqual(["메모 남기기"]);
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      await go();
    }
  });
});

describe("지우기 자리", () => {
  it("내가 신고했고 볼 사람이 또 있으면 못 지운다고 말하고, 내보내기에도 「이 글도 지우기」가 없다", async () => {
    cases = [made(1, { takeDown: "another" })];
    await desk();
    expect([at(1, "case-another")?.textContent, at(1, "case-delete")]).toEqual(["내가 신고한 글이라 다른 관리자가 지워야 해요", null]);
    await choose(1, "case-menu-remove");
    expect(at(1, "case-also-delete")).toBeNull();
    await press(1, "case-confirm");
    expect(presses).toEqual([{ of: 1, action: "remove_member", deleteMessage: false, seen: "open" }]);
  });

  it("나 혼자 보는 내 신고와 사람의 신고에는 운영자 문의처가 선다. 문의처가 없는 서버면 글에서만 없다고 말한다", async () => {
    cases = [made(1, { takeDown: "nobody" }), made(2, { target: { kind: "member", id: TAE }, place: undefined, takeDown: undefined })];
    await desk();
    for (const n of [1, 2]) {
      expect(at(n, "case-delete"), `${n}번`).toBeNull();
      expect(at(n, "report-contact")?.getAttribute("href"), `${n}번`).toBe("https://ops.example.test");
    }
    cleanup();
    answer.contact = undefined;
    await desk();
    expect([at(1, "report-contact")?.textContent, at(2, "report-contact")]).toEqual(["운영자 연락처가 없어요", null]);
  });

  it("이모티콘은 숨긴 채 두기 · 되살리기 · 지우기다. 사유에 「기타」 아닌 것이 있으면 되살리기가 없다", async () => {
    const expression = (n: number, reason: string) => made(n, { target: { kind: "expression", id: id(600 + n) }, place: undefined, removal: undefined, reports: [report(n, { reason, copy: { name: "졸린 고양이", cardWords: [], edited: false, files: [] } })] });
    cases = [expression(1, "other"), expression(2, "copyright"), expression(3, "other")];
    await desk();
    expect([at(1, "case-keep")?.textContent, at(1, "case-restore")?.textContent, at(1, "case-delete")?.textContent]).toEqual(["숨긴 채 두기", "되살리기", "이모티콘 지우기"]);
    expect(at(2, "case-restore")).toBeNull();
    await press(1, "case-restore");
    await press(3, "case-delete");
    expect(at(3, "case-ask")?.textContent).toBe("되돌릴 수 없어요");
    await go(PRESS_GUARD_MS);
    await press(3, "case-confirm");
    expect(presses.map(({ of, action }) => [of, action])).toEqual([[1, "restore_expression"], [3, "delete_expression"]]);
  });
});

describe("끝난 신고에서", () => {
  it("「그대로 두기」였으면 마저 지울 수 있고, 앱이 본 상태(`kept`)를 함께 보낸다", async () => {
    cases = [ended(12, "kept", other, "keep")];
    onScreen = new Set([id(12)]);
    await desk();
    fireEvent.click(screen.getByTestId("desk-ended"));
    await go();
    const row = screen.getByTestId("case-ended");
    fireEvent.click(row.querySelector("button")!);
    await go(PRESS_GUARD_MS);
    expect(inside(row).queryByTestId("case-keep")).toBeNull();
    fireEvent.click(inside(row).getByTestId("case-delete"));
    await go(PRESS_GUARD_MS);
    fireEvent.click(inside(row).getByTestId("case-confirm"));
    await go();
    expect(presses).toEqual([{ of: 12, action: "delete_message", seen: "kept" }]);
    expect(row.textContent).toContain("글을 지웠어요 · 서하늘 · 방금");
    expect(inside(row).queryByTestId("case-actions")).toBeNull();
    // 누른 단추가 사라졌으니 초점은 그 줄로 간다.
    expect(document.activeElement).toBe(row.querySelector("button"));
  });

  it("받은 것보다 더 있으면 수를 지어내지 않고 더 있다고만 한다", async () => {
    cases = [ended(12, "kept", other, "keep")];
    more = true;
    await desk();
    expect(screen.getByTestId("desk-ended").textContent).toBe("끝난 신고1+");
  });
});

describe("칸이 서는 때 (D11)", () => {
  const states = () => [reports.desk, reports.count];

  it("관리자와 소유자만 묻는다", async () => {
    role = "member";
    await desk();
    expect(states()).toEqual(["none", 0]);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("list=open"))).toEqual([]);
    cleanup();
    role = "owner";
    await desk();
    expect(states()).toEqual(["reports", 3]);
  });

  it("처리함이 없는 옛 서버(404)와 볼 수 없다는 답(403)이면 칸이 없다. 못 읽은 것은 없는 것이 아니다", async () => {
    for (const [status, expected] of [[404, "none"], [403, "none"], [500, "reports"]] as const) {
      answer.list = () => refuse(status);
      await desk();
      expect(states(), String(status)).toEqual([expected, 0]);
      if (status === 500) {
        // 「확인할 신고가 없어요」가 아니라 못 읽었다고 말한다.
        expect([screen.queryByTestId("desk-empty"), screen.getByTestId("desk-failed").textContent]).toEqual([null, expect.stringContaining("신고를 불러오지 못했어요")]);
        // 빈 화면과 같은 칸에 선다(#8126). 그 칸의 가운데는 `deskNone.browser.test.ts`가 잰다.
        expect(screen.getByTestId("desk-failed").parentElement!.className).toBe("desk-none");
      }
      cleanup();
    }
  });

  it("볼 수 없게 되면(403) 받아 둔 글도 함께 버린다. 처리함을 떠난 뒤에도 같다", async () => {
    await desk();
    const kept = () => JSON.stringify(client.getQueryCache().findAll({ queryKey: deskKey(WS, ME) }).map(({ state }) => state.data));
    act(() => leaveDesk());
    expect([screen.queryByTestId("reports-desk"), kept()]).toEqual([null, expect.stringContaining("1번 글")]);
    answer.list = () => refuse(403);
    await signal();
    expect(states()).toEqual(["none", 0]);
    expect(kept()).not.toContain("번 글");
  });
});
