// @vitest-environment jsdom

import "@/lib/coreHost";
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 채널의 업무를 골라 프로젝트로 옮기기 (#8080, ADR-0236 증보 2027-01-01의 8절 WV-7b). 요청은 HTTP에서 센다: 확정은 `preview: false`인 POST다.
const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const ME = uid(2), OTHER = uid(3), SHIP = uid(21), MENU = uid(22), WINTER = uid(31), BOX = uid(32);
const env = vi.hoisted(() => ({ offline: false, role: "member", channels: [] as { id: string; name: string; kind: string }[] }));
vi.mock("@/app/session", () => ({ useSession: () => ({ workspaceId: "ws", session: { member: { id: ME } }, realtime: null }) }));
vi.mock("@/app/SidebarDrawerToggle", () => ({ SidebarDrawerToggle: () => null }));
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => env.offline }));
vi.mock("@/features/workspace/useWorkspace", async () => {
  const { makeDirectory } = await import("@momo/core/features/workspace/directory");
  const person = (id: string, displayName: string, role: string) => ({ id, workspaceId: "ws", kind: "human", status: "active", displayName, handle: displayName, role, channelIds: [], channelCount: 0, capabilities: [], createdAtMs: 1, updatedAtMs: 1 });
  return {
    useDirectory: () => ({ directory: makeDirectory([person(ME, "Person A", env.role), person(OTHER, "Person B", "member")] as never), isPending: false }),
    useChannels: () => ({ isPending: false, groups: { channels: env.channels } }),
  };
});
const { WorkItemsRoute } = await import("./WorkItemsRoute");

interface Row { number: number; title: string; channel?: string; project?: string; assignee?: string; state?: string; handoff?: boolean; removed?: boolean; version?: string }
interface Sent { preview: boolean; channelId: string; projectId: string; numbers?: number[]; keepInChannel?: boolean; items?: { number: number; title?: string; textVersion: string }[] }
const server = {
  rows: [] as Row[], kept: [] as { number: number; title: string; status: string }[], projects: [] as object[],
  /** 길의 있고 없음. */
  route: true, projectsOn: true,
  viewers: [] as { id: string; name: string }[], isPrivate: false,
  /** 확정이 올 때의 답. 없으면 옮긴다. */
  refuse: null as (() => Response | Promise<Response>) | null,
  /** 채널마다 남긴 줄의 답. 없으면 `kept`다. */
  keptIn: {} as Record<string, () => Response | Promise<Response>>,
  /** 업무 목록과 미리 보기의 답을 늦춘다. */
  lists: null as Promise<void> | null, slow: null as Promise<void> | null,
  sent: [] as Sent[],
};
const confirms = () => server.sent.filter((b) => !b.preview);
const previews = () => server.sent.filter((b) => b.preview);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const missing = () => json({ error: { message: "work item not found" } }, 404);

/** 서버에서 옮긴다. 남기면 그때의 제목이 굳는다. */
function move(number: number, project: string, keep: boolean) {
  const item = server.rows.find((r) => r.number === number)!;
  Object.assign(item, { channel: undefined, project });
  if (keep) server.kept = [...server.kept, { number, title: item.title, status: "planned" }].sort((a, b) => b.number - a.number);
}

async function serve(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input instanceof Request ? input.url : input), "http://localhost");
  const path = url.pathname;
  if (path.endsWith("/projects")) return server.projectsOn ? json({ projects: url.searchParams.get("state") === "active" ? server.projects : [] }) : missing();
  const keptIn = path.endsWith("/transferred-work-items") ? server.keptIn[path.split("/").at(-2)!] : undefined;
  if (keptIn) return keptIn();
  if (path.endsWith("/transferred-work-items")) return server.route && server.projectsOn ? json({ items: path.includes(SHIP) ? server.kept : [], nextCursor: null }) : missing();
  if (path.endsWith("/work-items/transfer")) {
    const body = JSON.parse(String(init?.body)) as Sent;
    server.sent.push(body);
    if (body.preview) {
      if (server.slow) await server.slow;
      const items = body.numbers!.map((n) => server.rows.find((r) => r.number === n)!).map((r) => ({
        number: r.number, title: r.removed ? null : r.title, titleRequired: r.removed === true, description: null, dueDate: null, links: [], assigneeMemberId: r.assignee ?? ME, textVersion: r.version ?? "v1",
      }));
      return json({ items, isPrivate: server.isPrivate, newViewers: server.viewers, newViewerCount: server.viewers.length });
    }
    if (server.refuse) return server.refuse();
    for (const i of body.items!) move(i.number, body.projectId, body.keepInChannel === true);
    return json({ movedNumbers: body.items!.map((i) => i.number) });
  }
  if (path.endsWith("/work-items")) {
    if (server.lists) await server.lists;
    const done = url.searchParams.get("group") === "done";
    const ch = url.searchParams.get("channel");
    const all = server.rows.filter((r) => (ch === null || r.channel === ch) && (url.searchParams.get("view") === "team" || (r.assignee ?? ME) === ME));
    const rows = all.filter((r) => (r.state === "done") === done).sort((a, b) => b.number - a.number);
    return json({
      workItems: rows.map((r) => ({
        id: uid(100 + r.number), number: r.number, title: r.title, state: r.state ?? "open", homeChannelId: r.channel, projectId: r.project, assigneeMemberId: r.assignee ?? ME,
        requestedByMemberId: ME, onBehalfOfMemberId: ME, createdAtMs: 1, activity: "none", ...(r.handoff ? { pendingHandoff: { id: uid(9) } } : {}),
      })),
      counts: { open: 0, done: all.filter((r) => r.state === "done").length },
    });
  }
  return missing();
}

const id = (t: string) => screen.queryByTestId(t);
const pick = (n: number) => id(`work-item-pick-${n}`) as HTMLInputElement | null;
const mount = (entry = "/work") => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, { initialEntries: [entry] }, createElement(WorkItemsRoute))));
};
async function choose(...numbers: number[]) {
  fireEvent.click(await screen.findByTestId("work-items-move"));
  for (const n of numbers) fireEvent.click(pick(n)!);
}
const confirmButton = () => screen.getByTestId("work-transfer-confirm") as HTMLButtonElement;
/** 확인 창이 서고, 미리 보기가 오고, 확정 단추가 눌림을 받을 때까지. */
async function ask(ready = true) {
  fireEvent.click(screen.getByTestId("work-items-pick-ask"));
  await screen.findByTestId("work-transfer-items");
  await waitFor(() => expect(confirmButton().dataset.armed).toBe("true"), { timeout: 3000 });
  if (ready) await waitFor(() => expect(confirmButton().getAttribute("aria-disabled")).toBeNull());
}
/** 키를 누르면 브라우저가 하는 일: 막지 않은 Enter는 단추를 누른다. 누르고 있으면 `repeat`다. */
function enter(el: Element, repeat: boolean) {
  if (fireEvent.keyDown(el, { key: "Enter", repeat })) fireEvent.click(el);
}
const back = () => act(() => { window.dispatchEvent(new Event("focus")); });
const canConfirm = () => waitFor(() => { expect(confirmButton().getAttribute("aria-disabled")).toBeNull(); expect(confirmButton().dataset.armed).toBe("true"); }, { timeout: 3000 });
/** 보낸 것이 더 생길 틈을 준다. */
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });

beforeEach(() => {
  env.offline = false;
  env.role = "member";
  env.channels = [{ id: SHIP, name: "ship", kind: "private" }, { id: MENU, name: "menu", kind: "public" }];
  Object.assign(server, {
    keptIn: {}, lists: null, slow: null,
    rows: [{ number: 12, title: "T12", channel: SHIP }, { number: 14, title: "T14", channel: SHIP }, { number: 15, title: "T15", channel: SHIP }, { number: 9, title: "T9", channel: MENU }],
    kept: [], projects: [{ id: WINTER, name: "Winter", state: "active" }, { id: BOX, name: "Boxes", state: "active" }, { id: uid(33), name: "Mine only", state: "active", personalOwnerId: ME }],
    route: true, projectsOn: true, viewers: [], isPrivate: false, refuse: null, sent: [],
  });
  window.localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(serve));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("고르는 자리 (#8080)", () => {
  it.each([["길이 없는 서버", { route: false }], ["프로젝트를 끈 서버", { projectsOn: false }], ["옮길 팀 프로젝트가 없는 사람", { projects: [] }]])("%s에서는 서지 않는다", async (_name, state) => {
    Object.assign(server, state);
    mount();
    await screen.findByTestId("work-item-row-12");
    await settle();
    expect(id("work-items-move")).toBeNull();
    expect(server.sent).toEqual([]);
  });

  it("연결이 없으면 서지 않는다", async () => {
    env.offline = true;
    mount();
    await screen.findByTestId("work-item-row-12");
    await settle();
    expect(id("work-items-move")).toBeNull();
  });

  it("다른 채널은 함께 고를 수 없고, 담당이 떠난 업무는 까닭을 말한다", async () => {
    server.rows.push({ number: 16, title: "T16", channel: SHIP, handoff: true });
    mount();
    await choose(12);
    fireEvent.click(pick(9)!);
    fireEvent.click(pick(16)!);
    expect([pick(12)!.checked, pick(9)!.checked, pick(16)!.checked]).toEqual([true, false, false]);
    expect(pick(9)!.getAttribute("aria-disabled")).toBe("true");
    expect(id("work-item-row-16")!.textContent).toContain("The assignee left the workspace.");
    await ask();
    expect(previews()).toEqual([{ preview: true, channelId: SHIP, projectId: WINTER, numbers: [12] }]);
  });

  it("51번째는 고를 수 없고, 50건도 확인 창 한 장과 확정 요청 한 건이다", async () => {
    server.rows = Array.from({ length: 52 }, (_, i) => ({ number: i + 1, title: `T${i + 1}`, channel: SHIP }));
    mount();
    await choose();
    fireEvent.click(id("work-items-pick-all")!);
    const checked = () => screen.getAllByRole<HTMLInputElement>("checkbox").filter((b) => b.checked).length;
    expect(checked()).toBe(50);
    fireEvent.click(pick(1)!);
    expect(pick(1)!.checked).toBe(false);
    expect(checked()).toBe(50);
    await ask();
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
    expect(within(id("work-transfer-items")!).getAllByRole("listitem")).toHaveLength(50);
    fireEvent.click(confirmButton());
    await waitFor(() => expect(id("work-transfer")).toBeNull());
    await settle();
    expect(confirms()).toHaveLength(1);
    expect(confirms()[0]!.items).toHaveLength(50);
  });

  it("탭을 바꾸면 고른 것이 풀리고, 고르는 동안 Enter는 열지 않고 고르며, Esc로 그만둔다", async () => {
    mount();
    await choose();
    await waitFor(() => expect(document.activeElement).toBe(pick(15)));
    fireEvent.keyDown(pick(15)!, { key: "Enter" });
    expect(pick(15)!.checked).toBe(true);
    fireEvent.keyDown(pick(15)!, { key: "j" });
    expect(document.activeElement).toBe(pick(14));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(id("work-items-pick-bar")).toBeNull());
    expect(document.activeElement).toBe(id("work-items-move"));
    await choose(12);
    fireEvent.click(id("work-items-tab-team")!);
    expect(id("work-items-pick-bar")).toBeNull();
    await settle();
    expect(server.sent).toEqual([]);
  });
});

describe("확인 한 장 (#8080)", () => {
  it("새로 보게 되는 사람 모두의 이름과 수, 비공개 안내 한 줄이 서고, 채널에서도 보기는 처음에 켜져 있다", async () => {
    Object.assign(server, { isPrivate: true, viewers: [{ id: uid(5), name: "Person C" }, { id: uid(6), name: "Person D" }] });
    mount();
    await choose(12, 14);
    await ask();
    expect(id("work-transfer-viewers")!.textContent).toBe("2 people will newly see this: Person C, Person D");
    expect(screen.getAllByText("People in the project will be able to see work from a private channel")).toHaveLength(1);
    expect(screen.getByText("Moving can't be undone")).not.toBeNull();
    expect(confirmButton().textContent).toBe("Move 2 items");
    expect(id("work-transfer-keep")!.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(confirmButton());
    await waitFor(() => expect(confirms()).toHaveLength(1));
    expect(confirms()[0]).toMatchObject({ keepInChannel: true, newViewerIds: [uid(5), uid(6)] });
  });

  it("개인 프로젝트는 고를 수 없고, 프로젝트를 바꾸면 그 프로젝트로 다시 읽어 그리로 옮긴다. 끄면 끈 대로 간다", async () => {
    mount();
    await choose(12);
    await ask();
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    fireEvent.click(id(`work-transfer-project-${BOX}`)!);
    fireEvent.click(id("work-transfer-keep")!);
    await waitFor(() => expect(previews().map((p) => p.projectId)).toEqual([WINTER, BOX]));
    await canConfirm();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(confirms()).toHaveLength(1));
    expect(confirms()[0]).toMatchObject({ projectId: BOX, keepInChannel: false });
  });

  it("원문이 지워진 업무만 제목을 적고, 하나라도 비면 확정 요청이 없다", async () => {
    server.rows[0]!.removed = true;
    server.rows[1]!.removed = true;
    mount();
    await choose(12, 14, 15);
    await ask(false);
    expect(within(id("work-transfer-items")!).getAllByRole("textbox")).toHaveLength(2);
    fireEvent.click(confirmButton());
    fireEvent.change(id("work-transfer-title-12")!, { target: { value: "New title" } });
    fireEvent.change(id("work-transfer-title-14")!, { target: { value: "   " } });
    fireEvent.click(confirmButton());
    await settle();
    expect(confirms()).toEqual([]);
    // 왜 못 누르는지 글로 보인다: 빈 칸이 목록 안쪽에 있을 수 있다.
    expect(screen.getByText("Enter a title").className).not.toContain("sr-only");
    fireEvent.change(id("work-transfer-title-14")!, { target: { value: "Second" } });
    fireEvent.click(confirmButton());
    await waitFor(() => expect(confirms()).toHaveLength(1));
    expect(confirms()[0]!.items!.map((i) => i.title)).toEqual(["New title", "Second", undefined]);
  });

  it("한 그림 안에서 두 번 눌러도 확정 요청은 한 건이다", async () => {
    let finish: () => void = () => undefined;
    server.refuse = () => new Promise((r) => { finish = () => r(json({ movedNumbers: [12] })); });
    mount();
    await choose(12);
    await ask();
    act(() => { confirmButton().click(); confirmButton().click(); });
    await settle();
    fireEvent.click(confirmButton());
    await settle();
    expect(confirms()).toHaveLength(1);
    act(() => finish());
    await waitFor(() => expect(id("work-transfer")).toBeNull());
    expect(confirms()).toHaveLength(1);
  });

  it("창을 닫으면 확정 요청이 없고 고른 것은 남는다", async () => {
    mount();
    await choose(12);
    await ask();
    fireEvent.click(id("work-transfer-cancel")!);
    await waitFor(() => expect(id("work-transfer")).toBeNull());
    await settle();
    expect(confirms()).toEqual([]);
    expect(pick(12)!.checked).toBe(true);
  });

  it("409면 창과 적은 제목 · 스위치를 그대로 두고 달라진 것만 새로 읽는다. 다시 누르기 전에는 보내지 않는다", async () => {
    server.rows[1]!.removed = true;
    server.refuse = () => {
      server.refuse = null;
      Object.assign(server.rows[0]!, { title: "T12 changed", version: "v2" });
      return json({ errors: [{ number: 12, reason: "confirmation_changed" }] }, 409);
    };
    mount();
    await choose(12, 14);
    await ask(false);
    fireEvent.change(id("work-transfer-title-14")!, { target: { value: "Typed" } });
    fireEvent.click(id("work-transfer-keep")!);
    fireEvent.click(confirmButton());
    await screen.findByText("T12 changed");
    expect(id("work-transfer-error")!.textContent).toContain("Work item 12 changed");
    expect(within(id("work-transfer-item-12")!).getByText("Changed")).not.toBeNull();
    expect(within(id("work-transfer-item-14")!).queryByText("Changed")).toBeNull();
    expect((id("work-transfer-title-14") as HTMLInputElement).value).toBe("Typed");
    expect(id("work-transfer-keep")!.getAttribute("aria-checked")).toBe("false");
    await settle();
    expect(confirms()).toHaveLength(1);
    expect(previews()).toHaveLength(2);
    await canConfirm();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(confirms()).toHaveLength(2));
    expect(confirms()[1]!.items!.map((i) => [i.number, i.textVersion, i.title])).toEqual([[12, "v2", undefined], [14, "v1", "Typed"]]);
  });

  it("409 뒤에는 떼지 않은 Enter도 잇단 누름도 새 명단을 확정하지 않는다. 초점은 새 명단의 자리에 있다", async () => {
    server.refuse = () => {
      server.refuse = null;
      server.viewers = [{ id: uid(5), name: "Person C" }];
      return json({ errors: [{ number: 12, reason: "viewers_changed" }] }, 409);
    };
    mount();
    await choose(12);
    await ask();
    confirmButton().focus();
    enter(confirmButton(), false);
    await screen.findByTestId("work-transfer-viewers");
    // 새 명단이 선 바로 그때: 두 번 누르기의 둘째 누름.
    fireEvent.click(confirmButton());
    expect(document.activeElement).toBe(id("work-transfer-region"));
    await canConfirm();
    enter(document.activeElement!, true);
    enter(confirmButton(), true);
    await settle();
    expect(id("work-transfer")).not.toBeNull();
    expect(confirms()).toHaveLength(1);
    enter(confirmButton(), false);
    await waitFor(() => expect(confirms()).toHaveLength(2));
    expect(confirms()[1]).toMatchObject({ newViewerIds: [uid(5)] });
  });

  it("확정이 401이면 한 번만 가고, 새로 읽은 뒤 사람이 다시 누른다", async () => {
    server.refuse = () => { server.refuse = null; return json({}, 401); };
    mount();
    await choose(12);
    await ask();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(previews()).toHaveLength(2));
    await canConfirm();
    await settle();
    expect(confirms()).toHaveLength(1);
    expect(id("work-transfer-error")!.textContent).toContain("Couldn't move");
    fireEvent.click(confirmButton());
    await waitFor(() => expect(id("work-transfer")).toBeNull());
    expect(confirms()).toHaveLength(2);
  });

  it("답을 못 받은 확정은 스스로 다시 보내지 않고 본 것을 그대로 둔다", async () => {
    server.refuse = () => Promise.reject(new TypeError("net"));
    mount();
    await choose(12);
    await ask();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(id("work-transfer-error")!.textContent).toContain("Couldn't confirm whether"));
    await settle();
    expect(confirms()).toHaveLength(1);
    expect(previews()).toHaveLength(1);
    server.refuse = null;
    fireEvent.click(confirmButton());
    await waitFor(() => expect(id("work-transfer")).toBeNull());
    expect(confirms()).toHaveLength(2);
    expect(confirms()[1]).toEqual(confirms()[0]);
  });

  it("답을 못 받은 뒤에는 처음 보낸 그대로만 다시 간다. 바쁜 서버의 409가 이어져도 같고, 바꾸려면 새로 읽는다", async () => {
    server.rows[0]!.removed = true;
    const replies = [() => Promise.reject(new TypeError("net")), () => json({ error: { message: "busy" } }, 409)];
    server.refuse = () => replies.shift()!();
    mount();
    await choose(12);
    await ask(false);
    fireEvent.change(id("work-transfer-title-12")!, { target: { value: "First" } });
    fireEvent.click(confirmButton());
    await waitFor(() => expect(id("work-transfer-reload")).not.toBeNull());
    for (const say of ["Couldn't move", null]) {
      fireEvent.click(id("work-transfer-keep")!);
      fireEvent.click(id(`work-transfer-project-${BOX}`)!);
      expect((id("work-transfer-title-12") as HTMLInputElement).readOnly).toBe(true);
      if (say === null) break;
      fireEvent.click(confirmButton());
      await waitFor(() => expect(id("work-transfer-error")!.textContent).toContain(say));
    }
    expect(previews()).toHaveLength(1);
    expect(confirms()).toHaveLength(2);
    expect(confirms()[1]).toEqual(confirms()[0]);
    fireEvent.click(id("work-transfer-reload")!);
    await waitFor(() => expect(previews()).toHaveLength(2));
    await canConfirm();
    expect(id("work-transfer-reload")).toBeNull();
    fireEvent.click(id("work-transfer-keep")!);
    server.refuse = null;
    fireEvent.click(confirmButton());
    await waitFor(() => expect(confirms()).toHaveLength(3));
    expect(confirms().map((c) => c.keepInChannel)).toEqual([true, true, false]);
  });

  it.each([403, 404])("확정이 %i이면 명단을 지우고, 새로 읽기 전에는 확정이 없다", async (status) => {
    server.viewers = [{ id: uid(5), name: "Person C" }];
    server.refuse = () => { server.refuse = null; return json({}, status); };
    mount();
    await choose(12);
    await ask();
    fireEvent.click(confirmButton());
    await screen.findByTestId("work-transfer-unread");
    expect([id("work-transfer-items"), id("work-transfer-viewers")]).toEqual([null, null]);
    expect(within(id("work-transfer")!).queryByText("T12")).toBeNull();
    await settle();
    fireEvent.click(confirmButton());
    await settle();
    expect(confirms()).toHaveLength(1);
    expect(previews()).toHaveLength(1);
    fireEvent.click(id("work-transfer-reread")!);
    await screen.findByTestId("work-transfer-items");
    await canConfirm();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(confirms()).toHaveLength(2));
  });

  it("고른 프로젝트가 목록에서 빠지면 명단을 지운다. 돌아와도 새로 읽은 것만 확정한다", async () => {
    const all = server.projects;
    mount();
    await choose(12);
    await ask();
    server.projects = all.slice(1);
    back();
    await waitFor(() => expect(id("work-transfer-items")).toBeNull());
    expect(id("work-transfer-unread")!.textContent).toBe("Work item or project not found.");
    fireEvent.click(confirmButton());
    await settle();
    expect(confirms()).toEqual([]);
    Object.assign(server.rows[0]!, { title: "T12 later", version: "v2" });
    server.projects = all;
    let arrive: () => void = () => undefined;
    server.slow = new Promise((r) => { arrive = r; });
    back();
    await waitFor(() => expect(id(`work-transfer-project-${WINTER}`)).not.toBeNull());
    expect([id("work-transfer-items"), id("work-transfer-unread")]).toEqual([null, null]);
    arrive();
    await waitFor(() => expect(within(id("work-transfer-items")!).getByText("T12 later")).not.toBeNull());
    expect(previews()).toHaveLength(2);
    await canConfirm();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(confirms()).toHaveLength(1));
    expect(confirms()[0]!.items![0]!.textVersion).toBe("v2");
  });

  it("새 제목은 서버와 같은 규칙이다: 이모지 101개는 다 들어가고, 보이지 않는 글자만으로는 보내지 않는다", async () => {
    server.rows[0]!.removed = true;
    mount();
    await choose(12);
    await ask(false);
    const input = id("work-transfer-title-12") as HTMLInputElement;
    const user = userEvent.setup();
    await user.click(input);
    await user.paste("\u200b");
    fireEvent.click(confirmButton());
    await settle();
    expect(confirms()).toEqual([]);
    await user.paste("😀".repeat(101));
    await canConfirm();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(confirms()).toHaveLength(1));
    expect(confirms()[0]!.items![0]!.title).toBe("😀".repeat(101));
  });

  it("마지막 업무를 옮긴 뒤 늦게 온 목록에서 「옮기기」가 사라지면 초점은 고른 탭이다", async () => {
    server.rows = [{ number: 12, title: "T12", channel: SHIP }];
    mount();
    await choose(12);
    await ask();
    let arrive: () => void = () => undefined;
    server.lists = new Promise((r) => { arrive = r; });
    fireEvent.click(confirmButton());
    await waitFor(() => expect(document.activeElement).toBe(id("work-items-move")));
    await act(async () => arrive());
    await waitFor(() => expect(id("work-items-move")).toBeNull());
    expect(document.activeElement).toBe(id("work-items-tab-mine"));
  });

  it("옮긴 뒤에는 프로젝트 이름이 붙고 초점이 「옮기기」로 돌아온다", async () => {
    mount();
    await choose(12);
    await ask();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(within(id("work-item-row-12")!).getByTestId("work-item-project").textContent).toBe("Winter"));
    expect(id("work-items-moved")!.textContent).toBe("Moved 1 work item");
    await waitFor(() => expect(document.activeElement).toBe(id("work-items-move")));
  });
});

describe("채널에 남긴 한 줄 (#8080)", () => {
  const keptLines = () => screen.queryAllByTestId(/^work-item-kept-/);
  const section = (el: Element) => el.closest("section")!.querySelector("h2")!.textContent;

  it("켜고 옮기면 그 채널에 번호마다 읽기 전용 한 줄이고, 프로젝트에서 제목과 상태를 바꾸면 옛 제목과 새 상태가 선다", async () => {
    mount(`/work?tab=team&channel=${SHIP}`);
    await choose(12, 14);
    await ask();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(keptLines().map((l) => l.dataset.testid)).toEqual(["work-item-kept-14", "work-item-kept-12"]));
    expect(keptLines().every((l) => l.querySelector("a, button, input, [tabindex]") === null)).toBe(true);
    expect([id("work-item-row-12"), id("work-item-row-14")]).toEqual([null, null]);
    expect(section(id("work-item-kept-12")!)).toBe("Planned3");
    server.rows[0]!.title = "Renamed in the project";
    server.kept = server.kept.map((l) => (l.number === 12 ? { ...l, status: "inProgress" } : l));
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(section(id("work-item-kept-12")!)).toBe("In progress1"));
    expect(id("work-item-kept-12")!.textContent).toContain("T12");
    expect(screen.queryByText("Renamed in the project")).toBeNull();
    expect(keptLines()).toHaveLength(2);
  });

  it.each([["실패해도", () => json({}, 503)], ["답하지 않아도", () => new Promise<Response>(() => undefined)]])("볼 수 없게 된 채널의 줄은 다른 채널이 %s 바로 걷힌다", async (_name, other) => {
    const one = (number: number) => () => json({ items: [{ number, title: `K${number}`, status: "planned" }], nextCursor: null });
    server.keptIn = { [SHIP]: one(7), [MENU]: one(6) };
    mount("/work?tab=team");
    await waitFor(() => expect(keptLines()).toHaveLength(2));
    server.keptIn = { [SHIP]: missing, [MENU]: other };
    back();
    await waitFor(() => expect(id("work-item-kept-7")).toBeNull());
    await settle();
    expect(id("work-item-kept-6")).not.toBeNull();
  });

  it("거르지 않은 팀 작업은 25번째를 넘는 채널의 줄도 읽는다", async () => {
    env.channels = Array.from({ length: 40 }, (_, i) => ({ id: uid(500 + i), name: `c${i}`, kind: "public" }));
    server.keptIn = { [uid(539)]: () => json({ items: [{ number: 7, title: "Far", status: "planned" }], nextCursor: null }) };
    mount("/work?tab=team");
    expect((await screen.findByTestId("work-item-kept-7")).textContent).toContain("Far");
  });

  it("끄고 옮기면 그 채널에 한 줄도 남지 않는다", async () => {
    mount(`/work?tab=team&channel=${SHIP}`);
    await choose(12, 14);
    await ask();
    fireEvent.click(id("work-transfer-keep")!);
    fireEvent.click(confirmButton());
    await waitFor(() => expect(id("work-item-row-12")).toBeNull());
    await settle();
    expect(keptLines()).toEqual([]);
    expect(id("work-item-row-15")).not.toBeNull();
  });

  it("남이 옮긴 업무는 창으로 돌아올 때 열리는 줄이 사라지고 남긴 한 줄이 선다", async () => {
    server.projects = [];
    mount("/work?tab=team");
    await screen.findByTestId("work-item-row-12");
    await settle();
    move(12, BOX, true);
    server.rows = server.rows.filter((r) => r.number !== 12);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await screen.findByTestId("work-item-kept-12");
    expect(id("work-item-row-12")).toBeNull();
  });

  it("옛 제목과 새 상태의 읽기 전용 한 줄이고, 내 프로젝트의 업무로 이미 선 번호는 한 번만 선다", async () => {
    server.rows.push({ number: 8, title: "Project title", project: WINTER });
    server.kept = [{ number: 8, title: "Old title", status: "planned" }, { number: 7, title: "Kept title", status: "inProgress" }, { number: 6, title: "Ended", status: "done" }];
    mount("/work?tab=team");
    const line = await screen.findByTestId("work-item-kept-7");
    expect(line.textContent).toBe("7Kept titleship");
    expect(line.querySelector("a, button, input, [tabindex]")).toBeNull();
    expect(id("work-item-kept-8")).toBeNull();
    expect(screen.getByTestId("work-item-row-8").textContent).toContain("Project title");
    expect(line.closest("section")!.querySelector("h2")!.textContent).toBe("In progress1");
    await waitFor(() => expect(id("work-items-fold")!.textContent).toContain("1"));
  });

  it("그 채널로 거르면 확인한 제목의 줄로 서고, 내 작업과 담당 · 점으로 거른 목록에는 서지 않는다", async () => {
    server.rows.push({ number: 8, title: "Project title", project: WINTER });
    server.kept = [{ number: 8, title: "Old title", status: "planned" }];
    mount(`/work?tab=team&channel=${SHIP}`);
    expect((await screen.findByTestId("work-item-kept-8")).textContent).toContain("Old title");
    expect(screen.queryByText("Project title")).toBeNull();
    for (const entry of ["/work", `/work?tab=team&doer=agent`, `/work?tab=team&channel=${MENU}`]) {
      cleanup();
      mount(entry);
      await screen.findByTestId("work-items-list");
      await settle();
      expect(id("work-item-kept-8"), entry).toBeNull();
    }
  });
});
