// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { SessionProvider, type SessionContextValue } from "@/app/session";

// =============================================================================
// 맥에서 말로 쓰기 (#8098, ADR-0232 증보 2). 진짜 `Composer` · `ThreadComposer`에 앱의 대역(`FakeDictationShell`)이 말한다.
//
// 지키는 것 넷: 쓰던 글은 한 글자도 잃지 않는다 · 들은 글은 한 번만 들어간다 · 사람이 보내기를 누르기 전에는 아무것도 나가지 않는다 ·
// 듣는 동안 이 화면은 밖으로 아무것도 묻지 않는다.
// =============================================================================

const shell = vi.hoisted(() => ({ mac: true, now: null as unknown as import("@/testing/dictationShell").FakeDictationShell }));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  isMacDesktop: () => shell.mac,
}));
vi.mock("@/lib/tauriDictation", () => ({
  startDictation: (...a: Parameters<typeof shell.now.bridge.startDictation>) => shell.now.bridge.startDictation(...a),
  finishDictation: (id: number) => shell.now.bridge.finishDictation(id),
  dropDictation: (what: "talk" | "download" | "kept") => shell.now.bridge.dropDictation(what),
  keptDictation: () => shell.now.bridge.keptDictation(),
}));
const call = vi.hoisted(() => ({ session: null as object | null }));
vi.mock("@/features/huddles/huddleSession", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/huddles/huddleSession")>()),
  useOptionalHuddleSession: () => (call.session === null ? null : { session: call.session }),
}));
vi.mock("@momo/core/features/scheduled/api", () => ({
  listAllScheduledMessages: async () => [],
  createScheduledMessage: vi.fn(),
  updateScheduledMessage: vi.fn(),
  sendScheduledMessageNow: vi.fn(),
  deleteScheduledMessage: vi.fn(),
}));
const api = vi.hoisted(() => ({
  sendThreadReply: vi.fn(async () => ({ id: "reply" })),
  fetchUnfurlPreview: vi.fn(async (_ws: string, _channel: string, _url: string) => Promise.reject(new Error("off"))),
}));
const stores = vi.hoisted(() => [] as import("@/features/dictation/voice").VoiceStore[]);
vi.mock("@/features/dictation/voice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/dictation/voice")>();
  return {
    ...actual,
    createVoiceStore: () => {
      const store = actual.createVoiceStore();
      stores.push(store);
      return store;
    },
  };
});
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  listChannels: async () => [],
  fetchRoster: async () => [],
  fetchWorkHosts: async () => [],
  ...api,
}));

import { OpenAgentProfileContext } from "@/features/routing/useAgentProfile";
import { clearDraft, clearThreadDraft, readDraft, readThreadDraft, writeDraft, writeThreadDraft } from "@/features/chat/draftStore";
import { OPEN_DOOR, RoomDoorContext } from "@/features/chat/roomDoor";
import { voiceMic } from "@/features/dictation/voice";
import { ThreadComposer } from "@/features/timeline/ThreadComposer";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { FakeDictationShell } from "@/testing/dictationShell";
import { Composer } from "./Composer";

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const CH = "00000000-0000-7000-8000-000000000201";
const OTHER = "00000000-0000-7000-8000-000000000202";
const ROOT = "00000000-0000-7000-8000-000000000301";
const ROOT2 = "00000000-0000-7000-8000-000000000302";
const CHANNELS = [
  { id: CH, workspaceId: WS, kind: "public", name: "일반", muted: false },
  { id: OTHER, workspaceId: WS, kind: "public", name: "배송", muted: false },
] as Channel[];
const SEOA = {
  id: "00000000-0000-7000-8000-000000000501", workspaceId: WS, kind: "human", status: "active", displayName: "서아", handle: "seoa",
  channelCount: 1, channelIds: [CH], capabilities: [], createdAtMs: 0, updatedAtMs: 0,
} as RosterMember;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const koLocale = await koreanLocale();
let root: Root | null = null;
let host: HTMLElement;
const sends: string[] = [];
let locked = false;
let onSent = () => {};

beforeAll(async () => {
  // 누를 때 받는 부품을 먼저 받아 둔다: 시험의 가짜 시계 안에서 묶음을 읽지 않게.
  await import("@/features/dictation/VoiceParts");
  // jsdom에는 굴리기가 없다.
  Element.prototype.scrollIntoView = () => undefined;
  // 캔버스도 없다. 물결은 그리지 못하면 쉰다.
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});
beforeEach(() => {
  shell.mac = true;
  shell.now = new FakeDictationShell();
  call.session = null;
  sends.length = 0;
  api.sendThreadReply.mockClear();
  api.fetchUnfurlPreview.mockClear();
  stores.length = 0;
  locked = false;
  onSent = () => {};
  for (const id of [CH, OTHER]) clearDraft(WS, id);
  for (const id of [ROOT, ROOT2]) clearThreadDraft(WS, id);
  onlineManager.setOnline(true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const session = {
  session: { accessToken: "a", refreshToken: "r", member: { id: ME, workspaceId: WS, kind: "human", displayName: "박서연", handle: "seoyeon" } },
  workspaceId: WS, realtime: null, connStatus: "connected", logout: () => undefined, replaceSessionMember: () => undefined,
} as unknown as SessionContextValue;
const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
const directory = makeDirectory([SEOA]);

function draw(thread = false, channelId = CH, rootId = ROOT) {
  const composer = thread
    ? createElement(ThreadComposer, { workspaceId: WS, channelId, rootId, directory, channels: CHANNELS, onSent: () => onSent() })
    : createElement(Composer, {
        workspaceId: WS, channelId, directory, channels: CHANNELS, channelLabel: "일반", recipient: "place", dmAgent: null, quote: null,
        onCancelQuote: () => undefined, onSend: (body: string) => void sends.push(body),
      });
  root?.render(
    createElement(LocaleProvider, {
      locale: koLocale,
      children: createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null,
        createElement(OpenAgentProfileContext.Provider, { value: () => undefined }, createElement(SessionProvider, { value: session },
          createElement(RoomDoorContext.Provider, { value: { ...OPEN_DOOR, locked } }, composer))))),
    })
  );
}
async function show(...where: Parameters<typeof draw>) {
  await act(async () => draw(...where));
  await idle();
}

const idle = (ms = 5) => act(async () => void (await new Promise((resolve) => setTimeout(resolve, ms))));
const at = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const input = (id = "composer") => at(`${id}-input`) as HTMLTextAreaElement;
const named = (label: string) => [...host.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent === label)!;
const press = async (el: Element) => {
  await act(async () => void el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
  await idle();
};
const key = (name: string, on: EventTarget = document.activeElement ?? document.body, repeat = false) =>
  act(async () => void on.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, repeat })));
const settled = (text: string) => async () => {
  await say(() => shell.now.tell({ kind: "ended", why: "done", text }));
  await idle(900);
};
const say = (then: () => void) => act(async () => then());
async function type(value: string, id = "composer") {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(id), value);
    input(id).dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function listen(draft: string, caret = draft.length, id = "composer") {
  if (draft !== "") await type(draft, id);
  input(id).setSelectionRange(caret, caret);
  await press(at(`${id}-mic`)!);
}

describe("마이크가 서는 곳", () => {
  it("맥 앱에서만 선다: 시계 왼쪽, 이름은 「말로 쓰기」", async () => {
    await show();
    expect(at("composer-mic")?.getAttribute("aria-label")).toBe("말로 쓰기");
    const after = at("composer-mic")!.compareDocumentPosition(at("composer-send")!);
    expect(after & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("브라우저에는 없다", async () => {
    shell.mac = false;
    await show();
    expect(at("composer-mic")).toBeNull();
  });
});

describe("말하는 동안", () => {
  it("글은 커서 자리에 서고, 아직 바뀔 수 있는 글만 흐리다. 초안은 그대로다", async () => {
    await show();
    await listen("회의는 세 시예요.", 3);
    await say(() => shell.now.words("내일", "아침"));
    expect(at("composer-voice-text")?.textContent).toBe("듣고 있어요회의는 내일 아침 세 시예요.");
    expect(host.querySelector("[data-voice-open]")?.textContent).toBe("아침");
    expect(input().value).toBe("회의는 세 시예요.");
    expect(readDraft(WS, CH)).toBe("회의는 세 시예요.");
    expect(input().hidden).toBe(true);
  });

  it("「끝」 뒤 확정된 글이 한 번만 들어가고, 쓰던 글은 그대로다", async () => {
    await show();
    await listen("회의는 세 시예요.", 3);
    await say(() => shell.now.words("내일", "아치"));
    await press(at("composer-voice-row-done")!);
    await press(at("composer-voice-row-done")!);
    expect(shell.now.asked).toEqual(["start", "finish"]);
    await say(() => {
      shell.now.tell({ kind: "ended", why: "done", text: "내일 아침" });
      shell.now.tell({ kind: "ended", why: "done", text: "내일 아침" });
      shell.now.words("내일 아침 또");
    });
    await idle(450);
    expect(input().value).toBe("회의는 내일 아침 세 시예요.");
    expect(readDraft(WS, CH)).toBe("회의는 내일 아침 세 시예요.");
    expect(input().hidden).toBe(false);
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe("회의는 내일 아침".length);
    await say(() => shell.now.tell({ kind: "ended", why: "done", text: "내일 아침" }));
    await idle(450);
    expect(input().value).toBe("회의는 내일 아침 세 시예요.");
  });

  it("Enter는 「끝」이고 보내지 않는다. 글이 들어온 바로 뒤에도 나가지 않는다", async () => {
    await show();
    await listen("");
    await say(() => shell.now.words("점심 먹고"));
    await key("Enter");
    expect(shell.now.asked).toEqual(["start", "finish"]);
    await key("Enter");
    await say(() => shell.now.tell({ kind: "ended", why: "done", text: "점심 먹고 갈게요." }));
    await idle(410);
    expect(input().value).toBe("점심 먹고 갈게요.");
    await key("Enter", input());
    await act(async () => void host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(sends).toEqual([]);
    await idle(450);
    expect(sends).toEqual([]);
    await key("Enter", input());
    expect(sends).toEqual(["점심 먹고 갈게요."]);
    // 같은 글을 다시 보내려 해도 글은 1건이다: 칸이 비었다.
    await key("Enter", input());
    await act(async () => void host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(sends).toEqual(["점심 먹고 갈게요."]);
  });

  it("끝내려고 누른 Enter를 놓기 전에는 보내지 않는다. 새로 누른 Enter만 보낸다", async () => {
    for (const [thread, id] of [[false, "composer"], [true, "thread-composer"]] as const) {
      await show(thread);
      await listen("", 0, id);
      await key("Enter");
      await settled("점심 먹고 갈게요.")();
      const sent = () => (thread ? api.sendThreadReply.mock.calls.length : sends.length);
      for (let n = 0; n < 3; n += 1) await key("Enter", input(id), true);
      expect(sent()).toBe(0);
      expect(input(id).value).toBe("점심 먹고 갈게요.");
      await key("Enter", input(id));
      await idle(50);
      expect(sent()).toBe(1);
    }
  });

  it("Esc는 마이크를 누른 때부터, 초점이 어디에 있든 듣는다", async () => {
    // 시작의 답이 오기 전: 늦게 열린 마이크도 닫는다.
    let answer = () => {};
    shell.now.waits = new Promise((resolve) => (answer = resolve));
    await show();
    await listen("쓰던 글");
    await key("Escape", input());
    await idle();
    expect(shell.now.asked).toEqual(["start", "drop talk"]);
    await act(async () => answer());
    await idle();
    expect(shell.now.asked).toEqual(["start", "drop talk", "drop talk"]);
    expect(at("composer-voice-row")).toBeNull();
    // 카드 밖의 단추에 초점이 있을 때.
    shell.now.waits = null;
    shell.now.asked.length = 0;
    await press(at("composer-mic")!);
    const outside = document.body.appendChild(document.createElement("button"));
    outside.focus();
    await key("Escape", outside);
    await idle();
    outside.remove();
    expect(shell.now.asked).toEqual(["start", "drop talk"]);
    expect(input().value).toBe("쓰던 글");
  });

  it("누르고 있는 Esc는 말만 버리고, 돌아온 글 칸의 다른 것을 닫지 않는다", async () => {
    await show();
    await listen("");
    await key("Escape");
    const reached = vi.fn();
    host.addEventListener("keydown", reached);
    await key("Escape", input(), true);
    expect(reached).not.toHaveBeenCalled();
    await act(async () => void input().dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true })));
    await key("Escape", input());
    expect(reached).toHaveBeenCalledTimes(1);
  });

  it("듣던 대화가 잠기면 바로 마이크를 닫고, 들은 데까지 초안에 남긴다", async () => {
    for (const [thread, id] of [[false, "composer"], [true, "thread-composer"]] as const) {
      locked = false;
      shell.now.asked.length = 0;
      await show(thread);
      await listen("쓰던 글", 4, id);
      await say(() => shell.now.words("확정된 말", "아직"));
      locked = true;
      await show(thread);
      expect(shell.now.asked).toEqual(["start", "drop talk"]);
      locked = false;
      await show(thread);
      expect(input(id).value).toBe("쓰던 글 확정된 말");
    }
  });

  it("끝낸 말은 어디에도 남지 않는다", async () => {
    const words = () => stores.map((store) => store.get()).map(({ fixed, open }) => fixed + open).join("");
    await show();
    await listen("");
    await say(() => shell.now.words("버릴 말", "더"));
    expect(words()).toBe("버릴 말더");
    await key("Escape");
    expect(words()).toBe("");
    await press(at("composer-mic")!);
    await say(() => shell.now.words("넣을 말"));
    await settled("넣을 말")();
    expect(words()).toBe("");
    await press(at("composer-mic")!);
    await say(() => shell.now.words("옮길 말"));
    await show(false, OTHER);
    expect(words()).toBe("");
  });

  it("앱이 「끝」을 거절하면 마이크를 닫은 뒤에 끝낸다", async () => {
    shell.now.refuses = { finish: 1, drop: 1 };
    await show();
    await listen("");
    await say(() => shell.now.words("들은 데까지", "아직"));
    await key("Enter");
    await idle(50);
    // 아직 닫히지 않았다: 화면도 끝났다고 하지 않는다.
    expect(shell.now.asked).toEqual(["start", "finish", "drop talk"]);
    expect(at("composer-voice-row")).not.toBeNull();
    await idle(800);
    expect(shell.now.asked).toEqual(["start", "finish", "drop talk", "drop talk"]);
    expect(at("composer-voice-row")).toBeNull();
    expect(input().value).toBe("들은 데까지");
  });

  it("마지막 글이 오지 않으면 마이크를 닫고 끝낸다", async () => {
    await show();
    await listen("");
    await say(() => shell.now.words("들은 데까지"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await key("Enter");
    await act(() => vi.advanceTimersByTimeAsync(14_900));
    expect(shell.now.asked).toEqual(["start", "finish"]);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(shell.now.asked).toEqual(["start", "finish", "drop talk"]);
    expect(input().value).toBe("들은 데까지");
  });

  it("Esc는 이번 말만 버린다", async () => {
    await show();
    await listen("쓰던 글", 2);
    await say(() => shell.now.words("버릴 말", "더"));
    await key("Escape");
    await idle();
    expect(shell.now.asked).toEqual(["start", "drop talk"]);
    await say(() => shell.now.tell({ kind: "ended", why: "done", text: "버릴 말 더" }));
    await idle(450);
    expect(input().value).toBe("쓰던 글");
    expect(at("composer-voice-row")).toBeNull();
    expect(input().selectionStart).toBe(2);
  });

  it("저절로 끝나도(60초 · 잠금 · 장치) 글은 남고 보내지 않는다", async () => {
    for (const why of ["limit", "away", "device"] as const) {
      await show();
      await listen("");
      await say(() => shell.now.tell({ kind: "ended", why, text: "여기까지" }));
      await idle(450);
      expect(input().value).toContain("여기까지");
    }
    expect(sends).toEqual([]);
  });

  it("대화를 옮기면 마이크를 닫고, 확정된 글까지만 떠난 대화의 초안에 남긴다", async () => {
    writeDraft(WS, OTHER, "다른 글", Date.now());
    await show();
    await listen("쓰던 글");
    await say(() => shell.now.words("확정된 말", "아직"));
    await show(false, OTHER);
    expect(shell.now.asked).toEqual(["start", "drop talk"]);
    expect(readDraft(WS, CH)).toBe("쓰던 글 확정된 말");
    await say(() => shell.now.tell({ kind: "ended", why: "done", text: "확정된 말 아직" }));
    await idle(450);
    expect(input().value).toBe("다른 글");
    expect(readDraft(WS, CH)).toBe("쓰던 글 확정된 말");
  });

  it("입력창이 내려가도 같다", async () => {
    await show();
    await listen("쓰던 글");
    await say(() => shell.now.words("확정된 말"));
    await act(async () => root?.render(null));
    await idle();
    expect(shell.now.asked).toEqual(["start", "drop talk"]);
    expect(readDraft(WS, CH)).toBe("쓰던 글 확정된 말");
  });

  it("듣는 동안 이 화면은 밖으로 아무것도 묻지 않고, 앱에는 언어와 번호만 건넨다", async () => {
    await show();
    await type("https://oort.example/ 쓰던 글");
    await idle(1_200);
    const fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("off"));
    const opened = vi.spyOn(XMLHttpRequest.prototype, "open");
    const beacon = vi.fn();
    Object.assign(navigator, { sendBeacon: beacon });
    await press(at("composer-mic")!);
    await say(() => shell.now.words("https://oort.example/two 를", "봐 주세요"));
    await idle(1_200);
    await key("Enter");
    expect(fetched).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    expect(beacon).not.toHaveBeenCalled();
    expect(shell.now.heard).toEqual(["ko", false, 7]);
  });

  it.each([["대화", false, "composer"], ["스레드", true, "thread-composer"]] as const)("듣는 동안에는 링크 미리 보기도 묻지 않는다. 「끝」 뒤의 글은 친 글과 같다(%s)", async (_where, thread, id) => {
    const spoken = "https://oort.example/spoken";
    await show(thread);
    // 친 주소를 묻기 전에 마이크를 눌렀다.
    await listen("https://oort.example/typed 봐 주세요", undefined, id);
    await say(() => shell.now.words(`${spoken} 도`, "https://oort.example/open"));
    await idle(700);
    await key("Enter");
    await idle(700);
    expect(api.fetchUnfurlPreview).not.toHaveBeenCalled();
    await settled(`${spoken} 도`)();
    await idle(500);
    expect(api.fetchUnfurlPreview.mock.calls.map(([, , url]) => url)).toContain(spoken);
  });
});

describe("이미 묻던 링크", () => {
  it("묻는 중에 마이크를 누르면 나머지 주소를 묻지 않는다", async () => {
    let fail = (_: Error) => {};
    api.fetchUnfurlPreview.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    await show();
    await type("https://oort.example/1 https://oort.example/2");
    await idle(500);
    expect(api.fetchUnfurlPreview).toHaveBeenCalledTimes(1);
    await press(at("composer-mic")!);
    await act(async () => fail(new Error("off")));
    await idle(700);
    expect(api.fetchUnfurlPreview).toHaveBeenCalledTimes(1);
    await key("Escape");
    await idle(500);
    expect(api.fetchUnfurlPreview.mock.calls.length).toBeGreaterThan(1);
  });
});

describe("처음 한 번", () => {
  it("받는 동안 글을 쓰고 보낼 수 있고, 다 받아도 스스로 듣지 않는다", async () => {
    shell.now.next = { kind: "getting", total: 39_708_507 };
    await show();
    await press(at("composer-mic")!);
    await say(() => shell.now.tell({ kind: "getting", got: 9_600_000, total: 39_708_507 }));
    const notice = at("composer-voice-notice")!;
    expect(notice.textContent).toBe("한국어 받아쓰기를 준비하고 있어요9 / 40MB");
    expect((at("composer-mic") as HTMLButtonElement).disabled).toBe(true);
    await type("그동안 쓴 글");
    await key("Enter", input());
    expect(sends).toEqual(["그동안 쓴 글"]);
    await say(() => shell.now.tell({ kind: "got" }));
    expect(at("composer-voice-notice")?.textContent).toBe("이제 말로 쓸 수 있어요말하기");
    expect(at("composer-voice-row")).toBeNull();
    expect(shell.now.asked).toEqual(["start"]);
    shell.now.next = { kind: "listening", id: 8 };
    await press(named("말하기"));
    expect(at("composer-voice-row")).not.toBeNull();
    expect(at("composer-voice-notice")).toBeNull();
  });

  it("그만 받기 · 멈춤 · 다시 받기", async () => {
    shell.now.next = { kind: "getting", total: 39_708_507 };
    await show();
    await press(at("composer-mic")!);
    await press(named("그만 받기"));
    expect(shell.now.asked).toEqual(["start", "drop download"]);
    expect(at("composer-voice-notice")).toBeNull();
    await press(at("composer-mic")!);
    await say(() => shell.now.tell({ kind: "halted" }));
    expect(at("composer-voice-notice")?.textContent).toContain("받다가 멈췄어요");
    await press(named("다시 받기"));
    expect(at("composer-voice-notice")?.dataset.notice).toBe("getting");
  });

  it("허락하지 않았으면 한 줄로 말하고 설정을 연다", async () => {
    shell.now.next = { kind: "denied" };
    await show();
    await listen("쓰던 글");
    expect(at("composer-voice-notice")?.textContent).toBe("마이크를 허용해야 들을 수 있어요설정 열기");
    await press(named("설정 열기"));
    expect(shell.now.heard).toEqual(["ko", false, "ko", true]);
    expect(input().value).toBe("쓰던 글");
  });

  it("모델이 없는 언어면 그렇게 말한다", async () => {
    shell.now.next = { kind: "noLanguage" };
    await show();
    await press(at("composer-mic")!);
    expect(at("composer-voice-notice")?.textContent).toBe("아직 한국어만 돼요");
  });
});

describe("통화와 함께", () => {
  it("통화 중에는 앱에 묻지도 않고, 통화가 끝나면 안내를 걷는다", async () => {
    call.session = {};
    await show();
    await press(at("composer-mic")!);
    expect(at("composer-voice-notice")?.textContent).toBe("통화 중에는 쓸 수 없어요");
    expect(shell.now.asked).toEqual([]);
    call.session = null;
    await show();
    expect(at("composer-voice-notice")).toBeNull();
  });

  it("듣다가 통화에 들어가면 들은 데까지 끝맺는다", async () => {
    await show();
    await listen("");
    call.session = {};
    await show();
    expect(shell.now.asked).toEqual(["start", "finish"]);
  });

  it("시작을 기다리다 통화에 들어가면 그만둔다", async () => {
    let answer = () => {};
    shell.now.waits = new Promise((resolve) => (answer = resolve));
    await show();
    await listen("쓰던 글");
    call.session = {};
    await show();
    expect(shell.now.asked).toEqual(["start", "drop talk"]);
    await act(async () => answer());
    await idle();
    expect(shell.now.asked).toEqual(["start", "drop talk", "drop talk"]);
    expect(input().value).toBe("쓰던 글");
  });

  it("통화는 마이크가 닫혔다는 답을 기다린다", async () => {
    expect(voiceMic.quiet()).toBeNull();
    shell.now.refuses = { finish: 1, drop: 1 };
    await show();
    await listen("");
    const quiet = vi.fn();
    await act(async () => void voiceMic.quiet()!.then(quiet));
    await idle(50);
    expect(shell.now.asked).toEqual(["start", "finish", "drop talk"]);
    expect(quiet).not.toHaveBeenCalled();
    await idle(800);
    expect(shell.now.asked).toEqual(["start", "finish", "drop talk", "drop talk"]);
    expect(quiet).toHaveBeenCalled();
  });
});

describe("비슷하게 들린 이름", () => {
  const ended = async (text: string) => {
    await say(() => shell.now.tell({ kind: "ended", why: "done", text }));
    await idle(450);
  };

  it("권하기만 하고, 누르면 그 낱말만 바꾼다", async () => {
    await show();
    await listen("서한님이 누구예요?");
    await ended("서한님이 보낸 파일");
    expect(input().value).toBe("서한님이 누구예요? 서한님이 보낸 파일");
    expect(at("composer-voice-near")?.textContent).toContain("「서아 님이」로 바꾸기");
    await press(named("「서아 님이」로 바꾸기") ?? at("composer-voice-near")!.querySelector("button")!);
    expect(input().value).toBe("서한님이 누구예요? 서아 님이 보낸 파일");
    expect(at("composer-voice-near")).toBeNull();
  });

  it("「그대로 두기」면 글은 그대로다", async () => {
    await show();
    await listen("");
    await ended("서한님이 보낸 파일을 서한님이 봐요");
    await press(named("그대로 두기"));
    expect(input().value).toBe("서한님이 보낸 파일을 서한님이 봐요");
    expect(at("composer-voice-near")).toBeNull();
  });
});

describe("스레드의 입력창", () => {
  it("듣다가 내려가면 들은 데까지 그 스레드의 초안에 남는다. 친 글만 있으면 예전처럼 남기지 않는다", async () => {
    await show(true);
    await listen("쓰던 글", 4, "thread-composer");
    await say(() => shell.now.words("확정된 말"));
    await act(async () => root?.render(null));
    expect(readThreadDraft(WS, ROOT)).toBe("쓰던 글 확정된 말");
    // 대화에서 나가며 지운 초안을, 그 뒤에 내려가는 입력창이 되살리지 않는다.
    await show(true);
    clearThreadDraft(WS, ROOT);
    await act(async () => root?.render(null));
    expect(readThreadDraft(WS, ROOT)).toBe("");
  });

  it("보낸 글은 보내자마자 스레드를 옮겨도 초안으로 되살아나지 않는다", async () => {
    await show(true);
    onSent = () => draw(true, CH, ROOT2);
    await type("보낸 글", "thread-composer");
    await key("Enter", input("thread-composer"));
    await idle(50);
    expect(api.sendThreadReply).toHaveBeenCalledTimes(1);
    expect(input("thread-composer").value).toBe("");
    expect(readThreadDraft(WS, ROOT)).toBe("");
  });

  it("앞 스레드의 답글이 나가도 옮겨 온 스레드의 같은 글은 지우지 않는다", async () => {
    let sent = (_: { id: string }) => {};
    api.sendThreadReply.mockImplementationOnce(() => new Promise((resolve) => (sent = resolve)));
    writeThreadDraft(WS, ROOT2, "같은 글", Date.now(), CH);
    await show(true);
    await type("같은 글", "thread-composer");
    await key("Enter", input("thread-composer"));
    await show(true, CH, ROOT2);
    await act(async () => sent({ id: "reply" }));
    await idle(50);
    expect(input("thread-composer").value).toBe("같은 글");
    expect(readThreadDraft(WS, ROOT)).toBe("");
  });

  it("스레드를 옮기면 들은 말은 떠난 스레드의 초안에만 남고, 새 스레드는 제 초안으로 선다", async () => {
    writeThreadDraft(WS, ROOT2, "새 스레드의 글", Date.now(), CH);
    await show(true);
    await listen("이전", 2, "thread-composer");
    await say(() => shell.now.words("첫번째"));
    await show(true, CH, ROOT2);
    expect(shell.now.asked).toEqual(["start", "drop talk"]);
    expect(input("thread-composer").value).toBe("새 스레드의 글");
    expect(readThreadDraft(WS, ROOT)).toBe("이전 첫번째");
    await show(true, CH, ROOT);
    expect(input("thread-composer").value).toBe("이전 첫번째");
    expect(readThreadDraft(WS, ROOT2)).toBe("새 스레드의 글");
  });

  it("같은 마이크, 같은 규칙이다: 한 번 들어가고 보내지 않는다", async () => {
    await show(true);
    await listen("답글", 2, "thread-composer");
    await say(() => shell.now.words("이어서"));
    expect(at("thread-composer-voice-text")?.textContent).toContain("답글 이어서");
    await key("Enter");
    await say(() => shell.now.tell({ kind: "ended", why: "done", text: "이어서 쓴 말" }));
    await idle(410);
    expect(input("thread-composer").value).toBe("답글 이어서 쓴 말");
    await key("Enter", input("thread-composer"));
    await idle(450);
    expect(api.sendThreadReply).not.toHaveBeenCalled();
  });
});
