import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
// @vitest-environment jsdom
// #5456: 이모티콘·GIF 를 누르면 사라지거나 흔들리던 것. 웹·데스크탑 반쪽(ExpressionImage).
// 이 시험이 재는 것: ① 정지 그림은 누르거나 화면 밖으로 나갔다 돌아와도 같은 노드·같은 그림이다, ② GIF 를 누르면 같은 노드에서 새 장면으로 바뀌고
// 저장소 캐시가 밀려나 있어도 그림 요청이 나가지 않는다, ③ 다시 돌 그림이 디코드되기 전에는 앞 그림이 DOM 에 그대로 남는다, ④ 칸 크기는
// 메타데이터의 가로·세로로 먼저 잡힌다, ⑤ 정말로 깨진 그림만 글자로 남고 다시 불러오기가 된다, ⑥ 오프라인·세대 교체·지나가는 실패는
// 글자가 아니라 같은 크기의 빈 칸이고 스스로 다시 받는다(#5575).
import { act } from "react";
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { FIXTURE_EXPRESSIONS, FIXTURE_MEMBER_ID, FIXTURE_WORKSPACE_ID } from "@momo/core/features/expressions/fixtures";
import { FIXTURE_MEDIA } from "@momo/core/features/expressions/fixtureMedia";
import { firstFrameDataUrl, loopForeverDataUrl } from "@momo/core/features/expressions/gifLoop";
import { expressionAltText } from "@momo/core/features/expressions/message";
import type { Expression, ExpressionImage as Picture } from "@momo/core/features/expressions/types";
import { ExpressionImageInterruptedError, ExpressionStore } from "./ExpressionStore";
import { ExpressionHttpError, type ExpressionTransport } from "./transport";
import { ExpressionsContext } from "./context";
import { ExpressionImage } from "./ExpressionImage";

const THUMB = "data:image/png;base64,THUMB";
const STILL = "data:image/png;base64,STILL";
const GIF = `data:image/gif;base64,${FIXTURE_MEDIA.gif.bodyBase64}`;
// 같은 logical screen과 전역 색 표에 두 번째(파랑) 그림 하나만 담은 GIF.
const LAST_FRAME = "data:image/gif;base64,R0lGODlhAQABAIAAAP+zAACg/yH5BAAKAAAALAAAAAABAAEAAAICTAEAOw==";
const STOP_AFTER_MS = 60_000 * 4;
const picture = (mime: Picture["mime"], width: number, height: number, durationMs: number): Picture => ({ mime, sha256: "a".repeat(64), bytes: 100, width, height, frameCount: durationMs ? 8 : 1, durationMs });
// 움직이는 표현(작은 128x96 · 큰 400x300 · 정지 thumb 128x96)과 정지 표현(전부 PNG). 한 번 재생 60초라 4회 뒤 정지 시각을 가짜 시계로 건너뛴다.
const gifItem: Expression = { ...FIXTURE_EXPRESSIONS[0], media: { small: picture("image/gif", 128, 96, 60_000), large: picture("image/gif", 400, 300, 60_000), thumb: picture("image/png", 128, 96, 0) } };
const stillItem: Expression = { ...FIXTURE_EXPRESSIONS[1], id: "00000000-0000-4000-8000-0000000000aa", media: { small: picture("image/png", 96, 96, 0), large: picture("image/png", 256, 256, 0), thumb: picture("image/png", 96, 96, 0) } };

function build() {
  const transport = {
    json: vi.fn(),
    image: vi.fn(async (path: string) => path.includes("size=thumb") ? THUMB : path.includes(stillItem.id) ? STILL : GIF),
  } satisfies ExpressionTransport;
  const store = new ExpressionStore(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID, transport);
  return { store, transport, lookups: vi.spyOn(store, "image") };
}
const wrapper = (store: ExpressionStore, content: React.ReactNode) => <LocaleProvider locale={ko}><ExpressionsContext.Provider value={store}>{content}</ExpressionsContext.Provider></LocaleProvider>;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
const flush = () => act(async () => {});
const evictStoreCache = (store: ExpressionStore) => (store as unknown as { images: Map<string, unknown> }).images.clear();

// 제어되는 관찰자: 보임(IntersectionObserver)은 시험이 낸다.
function controlledVisibility() {
  const callbacks: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) { callbacks.push(callback); }
    observe() {} disconnect() {}
  });
  return { report: (...seen: boolean[]) => act(() => { for (const callback of callbacks) callback(seen.map((isIntersecting) => ({ isIntersecting }))); }) };
}
// 디코드는 jsdom 에 없다. 쥐고 있다가(hold) 시험이 풀어 주는 가짜: 풀리기 전의 화면을 잰다.
function controlledDecode() {
  const state = { hold: false, release: () => {} };
  Object.defineProperty(HTMLImageElement.prototype, "decode", {
    configurable: true, writable: true,
    value: vi.fn(() => state.hold ? new Promise<void>((resolve) => { state.release = resolve; }) : Promise.resolve()),
  });
  return state;
}
// 그림이 사라지거나(img 제거) 글자 자리표시가 선 적이 한 번이라도 있는지 센다.
function watchGaps(root: HTMLElement, name: string) {
  const seen = { imagesRemoved: 0, placeholders: 0 };
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      record.removedNodes.forEach((node) => { if (node instanceof Element && (node.tagName === "IMG" || node.querySelector("img"))) seen.imagesRemoved += 1; });
      record.addedNodes.forEach((node) => { if ((node.textContent ?? "") === `:${name}:`) seen.placeholders += 1; });
    }
  });
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  return { seen, stop: () => observer.disconnect() };
}
const image = (root: HTMLElement) => root.querySelector("img");
// 4회 재생이 끝나 멈춘 상태까지: 가짜 시계가 4회 뒤 시각을 소유하도록 한 번 새로 마운트한다(기존 시험과 같은 방법).
async function reachStopped(store: ExpressionStore, view: ReturnType<typeof render>) {
  await waitFor(() => expect(image(view.container)?.src).toBe(GIF));
  vi.useFakeTimers();
  view.rerender(wrapper(store, <ExpressionImage key="clock" item={gifItem} size="large" />));
  await flush();
  expect(image(view.container)?.src).toBe(GIF);
  await act(async () => { vi.advanceTimersByTime(STOP_AFTER_MS); });
  await flush();
  expect(image(view.container)?.src).toBe(LAST_FRAME);
  return view.getByRole("button", { name: `${gifItem.displayName} 다시 재생` });
}

let ko: Awaited<ReturnType<typeof koreanLocale>>;
beforeAll(async () => { ko = await koreanLocale(); });
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
});
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals();
  delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
});

describe("ExpressionImage: 누르면 사라지거나 흔들리던 것 (#5456)", () => {
  it.each([false, true])("정지 이모티콘은 누르거나 화면 밖을 오가도 큰 그림을 유지한다 (동작 줄이기 %s)", async (reduce) => {
    vi.mocked(window.matchMedia).mockImplementation(() => ({ matches: reduce, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    const sight = controlledVisibility(); const { store, transport } = build();
    const view = render(wrapper(store, <ExpressionImage item={stillItem} size="large" />));
    await settle(); await waitFor(() => expect(image(view.container)?.src).toBe(STILL));
    await sight.report(true); await waitFor(() => expect(image(view.container)?.src).toBe(STILL));
    const node = image(view.container)!; const gaps = watchGaps(view.container, stillItem.name);
    const requests = transport.image.mock.calls.length;
    fireEvent.click(node); fireEvent.pointerDown(node); fireEvent.pointerUp(node); await settle();
    expect(image(view.container)).toBe(node); expect(node.src).toBe(STILL);
    // 화면 밖에서도 같은 큰 정지 그림을 쓴다.
    await sight.report(false); await settle(); expect(image(view.container)).toBe(node); expect(node.src).toBe(STILL);
    await sight.report(true); await settle(); expect(image(view.container)).toBe(node); expect(node.src).toBe(STILL);
    expect(view.container.querySelectorAll("img")).toHaveLength(1); expect(view.queryByRole("button")).toBeNull();
    expect(gaps.seen).toEqual({ imagesRemoved: 0, placeholders: 0 }); gaps.stop();
    expect(transport.image.mock.calls.length).toBe(requests);
  });

  it("화면이 바빠 두 기록이 한꺼번에 오면(밖에 있었다 · 들어왔다) 지금 보인다고 읽고, 본 그림이라고 알린다", async () => {
    const sight = controlledVisibility(); const { store } = build(); const ready = vi.fn();
    const view = render(wrapper(store, <ExpressionImage item={gifItem} size="large" onReady={ready} />));
    await settle(); await waitFor(() => expect(image(view.container)).toBeTruthy());
    fireEvent.load(image(view.container)!);
    expect(ready).not.toHaveBeenCalled();
    await sight.report(false, true);
    await waitFor(() => expect(image(view.container)?.src).toBe(GIF));
    fireEvent.load(image(view.container)!);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("GIF 를 누르면 같은 노드에서 새 장면으로 바뀌고, 저장소 캐시가 밀려나 있어도 그림 요청이 나가지 않는다", async () => {
    const { store, transport, lookups } = build();
    const view = render(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    const button = await reachStopped(store, view);
    const node = image(view.container)!;
    // 96칸 캐시에서 이 GIF 가 밀려난 상태(저장소의 선입선출): 옛 판은 여기서 그림을 다시 내려받으며 글자 자리표시를 세웠다.
    evictStoreCache(store);
    const before = { lookups: lookups.mock.calls.length, transport: transport.image.mock.calls.length };
    const gaps = watchGaps(view.container, gifItem.name);
    fireEvent.click(button); await flush();
    expect(lookups.mock.calls.length).toBe(before.lookups); expect(transport.image.mock.calls.length).toBe(before.transport);
    expect(image(view.container)).toBe(node); expect(node.src).toBe(`data:image/gif;replay=1;base64,${GIF.slice("data:image/gif;base64,".length)}`);
    expect(gaps.seen).toEqual({ imagesRemoved: 0, placeholders: 0 });
    // 다시 멈추고 또 누르면 또 다른 주소(replay=2): 같은 주소는 엔진이 한 그림으로 묶어 중간 장면에서 시작한다.
    await act(async () => { vi.advanceTimersByTime(STOP_AFTER_MS); }); await flush();
    expect(node.src).toBe(LAST_FRAME);
    fireEvent.click(view.getByRole("button", { name: `${gifItem.displayName} 다시 재생` })); await flush();
    expect(image(view.container)).toBe(node); expect(node.src).toContain("data:image/gif;replay=2;base64,");
    expect(gaps.seen).toEqual({ imagesRemoved: 0, placeholders: 0 }); gaps.stop();
    expect(lookups.mock.calls.length).toBe(before.lookups); expect(transport.image.mock.calls.length).toBe(before.transport);
  });

  it("다시 돌 그림이 디코드되기 전에는 앞 그림이 같은 노드로 DOM 에 남아 있다", async () => {
    const decode = controlledDecode(); const { store } = build();
    const view = render(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    const button = await reachStopped(store, view);
    const node = image(view.container)!;
    decode.hold = true;
    fireEvent.click(button); await flush();
    // 다시 돌 그림을 준비하는 동안 마지막 장면을 그대로 둔다.
    expect(image(view.container)).toBe(node); expect(node.src).toBe(LAST_FRAME);
    expect(view.container.textContent).toBe(""); expect(view.container.querySelector("canvas")).toBeNull();
    expect(view.queryByRole("button", { name: `${gifItem.displayName} 다시 재생` })).toBeNull();
    decode.hold = false; await act(async () => { decode.release(); });
    expect(image(view.container)).toBe(node); expect(node.src).toContain("data:image/gif;replay=1;base64,");
  });

  it.each([false, true])("멈춘 큰 GIF는 다시 받고 화면 밖을 오가도 사람이 눌러야 다시 돈다 (일시 실패 %s)", async (retry) => {
    const sight = controlledVisibility();
    const { store, transport } = build();
    vi.useFakeTimers();
    const view = render(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    await sight.report(true); await flush();
    const replayButton = { name: `${gifItem.displayName} 다시 재생` };
    const original = image(view.container);
    await act(async () => { vi.advanceTimersByTime(STOP_AFTER_MS - 1); });
    expect(original?.src).toBe(GIF);
    expect(view.queryByRole("button", replayButton)).toBeNull();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(view.getByRole("button", replayButton)).toBeTruthy();
    expect(image(view.container)).toBe(original);

    const requests = transport.image.mock.calls.length;
    if (retry) transport.image.mockRejectedValueOnce(new TypeError("Load failed"));
    await act(async () => { store.clearImages(); });
    if (retry) {
      expect(image(view.container)).toBeNull();
      await act(async () => { vi.advanceTimersByTime(1_500); });
    }
    expect(transport.image.mock.calls.length - requests).toBe(retry ? 2 : 1);
    expect(view.getByRole("button", replayButton)).toBeTruthy();
    expect(image(view.container)?.src).toBe(LAST_FRAME);
    await sight.report(false); await flush();
    expect(image(view.container)?.src).toBe(LAST_FRAME);
    await sight.report(true); await flush();
    expect(image(view.container)?.src).toBe(LAST_FRAME);
    fireEvent.click(view.getByRole("button", replayButton)); await flush();
    expect(image(view.container)?.src).toContain("data:image/gif;replay=1;base64,");
  });

  it("재생 중 동작 줄이기를 켜면 첫 장면의 디코드를 기다리는 동안에도 같은 크기의 칸에서 움직임을 걷는다", async () => {
    const query = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", () => query);
    const decode = controlledDecode();
    const { store } = build();
    const view = render(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    await waitFor(() => expect(image(view.container)?.src).toBe(GIF));
    decode.hold = true;
    await act(async () => { query.matches = true; query.dispatchEvent(new Event("change")); });
    expect(image(view.container)).toBeNull();
    expect(view.container.querySelector("canvas")).toMatchObject({ width: 200, height: 150 });
    decode.hold = false;
    await act(async () => { decode.release(); });
    expect(image(view.container)).toMatchObject({ width: 200, height: 150 });
    expect(image(view.container)?.src).toBe(firstFrameDataUrl(GIF));
  });

  it("칸 크기는 받기 전에 메타데이터의 가로·세로로 먼저 잡히고, 그림이 와도 그대로다", async () => {
    const decode = controlledDecode(); decode.hold = true; const { store } = build();
    const view = render(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    // 아직 아무것도 못 받았다: 글자가 아니라 큰 그림이 앉을 칸(400x300 을 200 안에 맞춘 200x150)이 서 있다.
    const slot = view.container.querySelector("canvas")!;
    expect(slot.getAttribute("width")).toBe("200"); expect(slot.getAttribute("height")).toBe("150");
    expect(view.container.textContent).toBe("");
    decode.hold = false; await act(async () => { decode.release(); }); await settle();
    const node = await waitFor(() => { const found = image(view.container); expect(found?.src).toBe(GIF); return found!; });
    expect(node.getAttribute("width")).toBe("200"); expect(node.getAttribute("height")).toBe("150");
    // 가운데 크기는 64 안에, 글 사이·반응은 CSS 가 높이를 정하므로 속성을 달지 않는다.
    cleanup(); decode.hold = false;
    const medium = render(wrapper(store, <ExpressionImage item={gifItem} size="medium" />));
    await waitFor(() => expect(image(medium.container)?.src).toBe(GIF));
    expect(image(medium.container)!.getAttribute("width")).toBe("64"); expect(image(medium.container)!.getAttribute("height")).toBe("48");
    cleanup();
    const inline = render(wrapper(store, <ExpressionImage item={gifItem} size="inline" />));
    await waitFor(() => expect(image(inline.container)?.src).toBe(GIF));
    expect(image(inline.container)!.hasAttribute("width")).toBe(false);
    // 동작 줄이기에서도 큰 그림과 같은 칸을 예약한다.
    cleanup(); vi.mocked(window.matchMedia).mockImplementation(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    const reduced = render(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    await waitFor(() => expect(image(reduced.container)?.src).toContain("data:image/gif"));
    expect(image(reduced.container)!.getAttribute("width")).toBe("200");
    // 같은 자리에 다른 표현이 오면(본문 편집) 앞 표현의 그림을 대신 걸어 두지 않는다: 받는 동안은 새 표현의 빈 칸이다.
    cleanup(); vi.mocked(window.matchMedia).mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    const swap = render(wrapper(store, <ExpressionImage item={stillItem} size="large" />));
    await waitFor(() => expect(image(swap.container)?.src).toBe(STILL));
    decode.hold = true;
    swap.rerender(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    expect(image(swap.container)).toBeNull(); expect(swap.container.querySelector("canvas")).not.toBeNull();
  });

  it("정말로 깨진 그림(형식·디코드·4xx)은 글자로 남고, 그림 다시 불러오기로 받아 온다", async () => {
    const { store, transport } = build();
    transport.image.mockImplementation(async () => { throw new ExpressionHttpError(404, undefined); });
    const view = render(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    await settle();
    expect(image(view.container)).toBeNull(); expect(view.container.textContent).toContain(`:${gifItem.name}:`);
    // 받을 수 있게 되면 단추로 다시 받아 온다(저장소는 실패한 읽기를 캐시에 남기지 않는다).
    transport.image.mockImplementation(async (path: string) => path.includes("size=thumb") ? THUMB : GIF);
    fireEvent.click(view.getByRole("button", { name: "그림 다시 불러오기" }));
    await waitFor(() => expect(image(view.container)?.src).toBe(GIF));
    expect(view.queryByRole("button", { name: "그림 다시 불러오기" })).toBeNull();
  });

  // #5575: 데스크탑에서 가만히 있어도 대화가 튀던 것. 오프라인·세대 교체 뒤 다시 받기 실패에 그림이 `:이름:` 글자가 됐다가 되돌아오며
  // 목록 높이가 뛰었다. 이제 이 상태들은 같은 크기의 빈 칸(정지 자리표시)이고 글자는 한 번도 서지 않는다.
  it("오프라인: 그림을 내리고 같은 크기의 빈 칸을 세운다 — 글자가 아니다. 돌아오면 다시 받는다 (#5575)", async () => {
    const { store } = build();
    const view = render(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    await waitFor(() => expect(image(view.container)?.src).toBe(GIF));
    const gaps = watchGaps(view.container, gifItem.name);
    await act(async () => { store.setOffline(true); });
    // ADR-0218 「offline에서는 문자열/정지 자리표시만」: 그림은 내리고(바이트를 보이지 않는다) 칸은 그대로다.
    expect(image(view.container)).toBeNull();
    const box = view.container.querySelector("canvas")!;
    expect(box.getAttribute("width")).toBe("200"); expect(box.getAttribute("height")).toBe("150");
    expect(box.getAttribute("role")).toBe("img"); expect(box.getAttribute("aria-label")).toBe(expressionAltText(gifItem));
    expect(view.container.textContent).toBe("");
    expect(view.queryByRole("button", { name: "그림 다시 불러오기" })).toBeNull();
    await act(async () => { store.setOffline(false); });
    await waitFor(() => expect(image(view.container)?.src).toBe(GIF));
    expect(gaps.seen.placeholders).toBe(0); gaps.stop();
  });

  it("세대 교체 뒤 다시 받기가 응답 없이 실패해도(서버 재시작) 빈 칸으로 기다렸다 스스로 다시 받는다 (#5575)", async () => {
    const { store, transport } = build();
    const view = render(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    await waitFor(() => expect(image(view.container)?.src).toBe(GIF));
    const gaps = watchGaps(view.container, gifItem.name);
    // 실시간이 다시 붙어 저장소가 그림 세대를 통째로 바꿨는데, 그 순간 서버가 응답하지 않는다(fetch 의 TypeError).
    transport.image.mockImplementation(async () => { throw new TypeError("Load failed"); });
    await act(async () => { store.clearImages(); });
    await settle();
    expect(image(view.container)).toBeNull();
    expect(view.container.querySelector("canvas")?.getAttribute("height")).toBe("150");
    expect(view.container.textContent).toBe("");
    expect(view.queryByRole("button", { name: "그림 다시 불러오기" })).toBeNull();
    // 서버가 돌아오면 사람 손 없이 다시 받는다(1.5초 뒤 첫 재시도).
    transport.image.mockImplementation(async (path: string) => path.includes("size=thumb") ? THUMB : GIF);
    await waitFor(() => expect(image(view.container)?.src).toBe(GIF), { timeout: 4_000 });
    expect(gaps.seen.placeholders).toBe(0); gaps.stop();
  });

  it("지나가는 실패와 깨진 그림을 가른다: 응답 없음·시간 초과·408·429·5xx·세대 교체 경합은 지나가는 것이다 (#5575)", async () => {
    const cases: Array<[string, unknown, boolean]> = [
      ["fetch 응답 없음", new TypeError("Load failed"), true],
      ["시간 초과", new DOMException("aborted", "AbortError"), true],
      ["디코드 실패", new DOMException("bad image", "EncodingError"), false],
      ["503", new ExpressionHttpError(503, undefined), true],
      ["429", new ExpressionHttpError(429, undefined), true],
      ["오프라인", new ExpressionImageInterruptedError("offline"), true],
      ["받는 도중 걷힘", new ExpressionImageInterruptedError("evicted expression"), true],
      ["같은 글의 보통 오류", new Error("offline"), false],
      ["404(숨김·틀린 sha)", new ExpressionHttpError(404, undefined), false],
      ["형식이 다름", new Error("expression image type"), false],
    ];
    for (const [label, error, transient] of cases) {
      const { store, transport } = build();
      transport.image.mockImplementation(async () => { throw error; });
      const view = render(wrapper(store, <ExpressionImage item={stillItem} size="large" />));
      await settle();
      const text = view.container.textContent ?? "";
      expect([label, text.includes(`:${stillItem.name}:`)]).toEqual([label, !transient]);
      expect([label, view.container.querySelector("canvas") !== null]).toEqual([label, transient]);
      cleanup();
    }
  });
});

// #5504: 반응 칩의 GIF 는 4번 돌고 멈추지 않는다(owner 2026-11-07). 서버 GIF 는 반복 횟수가 4번(NETSCAPE 3)이라 타이머만 빼서는 엔진이 마지막 장면에서 멈추므로,
// 반응 칩은 같은 그림의 반복 횟수만 무한으로 바꾼 주소를 그린다. 엔진이 정말 계속 도는지는 `ReactionChips.motion.browser.test.ts` 가 실제 엔진으로 잰다.
describe("ExpressionImage: 반응 칩의 GIF 는 계속 움직인다 (#5504)", () => {
  const SERVER_GIF = `data:image/gif;base64,${FIXTURE_MEDIA.gif.bodyBase64}`;
  const LOOPING_GIF = loopForeverDataUrl(SERVER_GIF);
  function buildReal() {
    const transport = {
      json: vi.fn(),
      image: vi.fn(async (path: string) => path.includes("size=thumb") ? THUMB : SERVER_GIF),
    } satisfies ExpressionTransport;
    const store = new ExpressionStore(FIXTURE_WORKSPACE_ID, FIXTURE_MEMBER_ID, transport);
    return { store, transport };
  }
  const smallCalls = (transport: { image: { mock: { calls: unknown[][] } } }) => transport.image.mock.calls.filter(([path]) => String(path).includes("size=small")).length;
  // 가짜 시계 아래에서 새로 마운트해 4회 뒤 시각을 건너뛴다(기존 시험과 같은 방법).
  async function afterFourPlays(store: ExpressionStore, size: "reaction" | "large", view: ReturnType<typeof render>) {
    await waitFor(() => expect(image(view.container)?.src).not.toBe(THUMB));
    vi.useFakeTimers();
    view.rerender(wrapper(store, <ExpressionImage key="clock" item={gifItem} size={size} />));
    await flush();
    await act(async () => { vi.advanceTimersByTime(STOP_AFTER_MS + 1_000); });
    await flush();
  }

  it("반응 칩은 4번 돌 시간이 지나도 멈춘 그림(thumb)으로 바뀌지 않고, 같은 시간이 지난 큰 그림은 멈춘다", async () => {
    const { store } = buildReal();
    const chip = render(wrapper(store, <ExpressionImage item={gifItem} size="reaction" />));
    await afterFourPlays(store, "reaction", chip);
    expect(image(chip.container)?.src).toBe(LOOPING_GIF);
    expect(chip.queryByRole("button")).toBeNull();
    cleanup(); vi.useRealTimers();
    // 큰 그림은 마지막 장면 한 장을 유지한다.
    const large = render(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    await afterFourPlays(store, "large", large);
    expect(image(large.container)?.src).toBe(LAST_FRAME);
    expect(large.getByRole("button", { name: `${gifItem.displayName} 다시 재생` })).toBeTruthy();
  });

  it("반응 칩은 원본이 아니라 반복 횟수가 바뀐 주소를 그린다: 원본 GIF 와 주소가 다르고 그림 요청은 같다", async () => {
    const { store, transport } = buildReal();
    expect(LOOPING_GIF).not.toBe(SERVER_GIF);
    const chip = render(wrapper(store, <ExpressionImage item={gifItem} size="reaction" />));
    await waitFor(() => expect(image(chip.container)?.src).toBe(LOOPING_GIF));
    cleanup();
    const inline = render(wrapper(store, <ExpressionImage item={gifItem} size="inline" />));
    await waitFor(() => expect(image(inline.container)?.src).toBe(SERVER_GIF));
    // 반응 칩도 글 사이 그림도 서버 그림 한 번(small)만 받는다: 반복 횟수만 바꾼 주소는 받은 그림에서 만든다.
    expect(smallCalls(transport)).toBe(1);
  });

  it("같은 그림의 반응 칩 여럿은 한 번 받고 한 주소를 나눠 쓴다(디코드를 한 번만)", async () => {
    const { store, transport } = buildReal();
    const row = render(wrapper(store, <>{[0, 1, 2, 3, 4, 5].map((index) => <ExpressionImage key={index} item={gifItem} size="reaction" />)}</>));
    await waitFor(() => expect(row.container.querySelectorAll("img")).toHaveLength(6));
    await waitFor(() => expect([...row.container.querySelectorAll("img")].every((node) => node.src === LOOPING_GIF)).toBe(true));
    expect(smallCalls(transport)).toBe(1);
  });

  it("동작 줄이기는 멈춘 첫 장면(thumb)이고 반복 횟수를 바꾼 그림을 만들지도 않는다", async () => {
    vi.mocked(window.matchMedia).mockImplementation(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    const { store, transport } = buildReal();
    const chip = render(wrapper(store, <ExpressionImage item={gifItem} size="reaction" />));
    await waitFor(() => expect(image(chip.container)?.src).toBe(THUMB));
    await settle();
    expect(image(chip.container)?.src).toBe(THUMB);
    expect(smallCalls(transport)).toBe(0);
  });

  it("화면 밖의 반응 칩은 멈춘 그림이고 돌아오면 계속 도는 그림이다", async () => {
    const sight = controlledVisibility(); const { store } = buildReal();
    const chip = render(wrapper(store, <ExpressionImage item={gifItem} size="reaction" />));
    await sight.report(true); await waitFor(() => expect(image(chip.container)?.src).toBe(LOOPING_GIF));
    const node = image(chip.container)!;
    await sight.report(false); await settle(); expect(image(chip.container)).toBe(node); expect(node.src).toBe(THUMB);
    await sight.report(true); await settle(); expect(image(chip.container)).toBe(node); expect(node.src).toBe(LOOPING_GIF);
  });
});

// #5575 M1·M2 (design-review 1회차): 짧은 빈 칸은 투명하게 두되, 오래 이어지는 빈 칸(오프라인 몇 분 · 그림 길이 계속 실패)이 「빈 메시지 · 숫자만 남은 칩 ·
// 빈 격자」로 읽히지 않게 한다. 이 시험이 재는 것: ① 3초 전에는 투명한 빈 칸, 3초 뒤에는 **같은 칸** 안에 `:이름:`(칸 노드·크기·낭독 이름 그대로),
// ② 지나가는 실패의 자동 다시 받기는 세 번(1.5·3·6초)에서 끝나고 칸 안에 실패를 말한다(큰 칸은 「그림 다시 불러오기」), ③ 작은 칸(반응 · 글 사이)은
// 이름 글자 대신 정지 자리표시와 `title` 이다.
describe("ExpressionImage: 오래 이어지는 빈 칸과 다시 받기의 끝 (#5575 M1·M2)", () => {
  /** `ExpressionImage` 의 `LABEL_DELAY_MS`(첫 자동 재시도 1.5초의 두 배). */
  const LABEL_DELAY_MS = 3_000;
  const labelOf = (root: HTMLElement) => root.querySelector("[data-expression-label]");
  const rootOf = (root: HTMLElement) => root.querySelector<HTMLElement>("[data-expression-name]")!;
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const failing = () => { throw new TypeError("Load failed"); };
  /** 이 변형(`size=`)의 그림 읽기 수. 처음에는 화면 밖(thumb)으로 한 번 읽고 보이면 큰 그림을 읽으므로 변형별로 센다. */
  const reads = (transport: { image: { mock: { calls: unknown[][] } } }, variant: string) => transport.image.mock.calls.filter(([path]) => String(path).includes(`size=${variant}`)).length;

  it("오프라인이 3초를 넘기면 같은 크기 칸 안에 :이름: 이 서고, 그 전에는 투명한 빈 칸이며, 돌아오면 걷힌다 (M1)", async () => {
    const { store } = build();
    const view = render(wrapper(store, <ExpressionImage item={gifItem} size="large" />));
    await waitFor(() => expect(image(view.container)?.src).toBe(GIF));
    vi.useFakeTimers();
    await act(async () => { store.setOffline(true); });
    const box = view.container.querySelector("canvas")!;
    const root = rootOf(view.container);
    await advance(LABEL_DELAY_MS - 100);
    // 짧은 상태: 글자도 그릇도 없다(재연결마다 깜빡이지 않는다).
    expect(labelOf(view.container)).toBeNull();
    expect(root.hasAttribute("data-expression-lingering")).toBe(false);
    expect(view.container.textContent).toBe("");
    await advance(200);
    const label = labelOf(view.container)!;
    expect(label.textContent).toBe(`:${gifItem.name}:`);
    expect(label.getAttribute("aria-hidden")).toBe("true");
    expect(root.hasAttribute("data-expression-lingering")).toBe(true);
    expect(root.hasAttribute("data-expression-failed")).toBe(false);
    // 칸은 같은 노드·같은 크기이고 낭독 이름도 그대로다: 글자는 칸 위에 얹힐 뿐이다. 오프라인에는 누를 단추도 없다.
    expect(view.container.querySelector("canvas")).toBe(box);
    expect([box.getAttribute("width"), box.getAttribute("height")]).toEqual(["200", "150"]);
    expect(box.getAttribute("aria-label")).toBe(expressionAltText(gifItem));
    expect(view.queryByRole("button", { name: "그림 다시 불러오기" })).toBeNull();
    // 돌아오면 그림이 다시 서고 이름은 걷힌다.
    vi.useRealTimers();
    await act(async () => { store.setOffline(false); });
    await waitFor(() => expect(image(view.container)?.src).toBe(GIF));
    expect(labelOf(view.container)).toBeNull();
    expect(root.hasAttribute("data-expression-lingering")).toBe(false);
  });

  it("지나가는 실패가 세 번 다시 받아도(1.5·3·6초) 이어지면 멈추고, 같은 크기 칸 안에 이름과 「그림 다시 불러오기」를 바로 낸다 (M2)", async () => {
    vi.useFakeTimers();
    const { store, transport } = build();
    transport.image.mockImplementation(async () => failing());
    const view = render(wrapper(store, <ExpressionImage item={stillItem} size="large" />));
    await advance(0);
    expect(reads(transport, "large")).toBe(1);
    const root = rootOf(view.container);
    await advance(1_500);
    expect(reads(transport, "large")).toBe(2);
    await advance(3_000);
    expect(reads(transport, "large")).toBe(3);
    // 아직 세 번째 다시 받기 전: 실패를 말하지 않는다(3초가 지나 칸 안 이름만 서 있다).
    expect(root.hasAttribute("data-expression-failed")).toBe(false);
    expect(view.queryByRole("button", { name: "그림 다시 불러오기" })).toBeNull();
    await advance(6_000);
    expect(reads(transport, "large")).toBe(4);
    expect(root.hasAttribute("data-expression-failed")).toBe(true);
    expect(labelOf(view.container)?.textContent).toBe(`:${stillItem.name}:`);
    // 실패도 같은 크기 칸 안이다: 글자 한 줄로 바뀌지 않는다(칸은 256×256 을 200 안에 맞춘 200×200).
    const box = view.container.querySelector("canvas")!;
    expect([box.getAttribute("width"), box.getAttribute("height")]).toEqual(["200", "200"]);
    expect(box.getAttribute("role")).toBe("img");
    const retry = view.getByRole("button", { name: "그림 다시 불러오기" });
    // 끝난 뒤에는 스스로 받지 않는다.
    await advance(120_000);
    expect(reads(transport, "large")).toBe(4);
    // 사람이 누르면 횟수가 0으로 돌아가고 다시 받는다.
    transport.image.mockImplementation(async (path: string) => path.includes("size=thumb") ? THUMB : STILL);
    fireEvent.click(retry);
    await advance(0);
    expect(image(view.container)?.src).toBe(STILL);
    expect(labelOf(view.container)).toBeNull();
    expect(root.hasAttribute("data-expression-failed")).toBe(false);
    expect(view.queryByRole("button", { name: "그림 다시 불러오기" })).toBeNull();
  });

  it("고르개 칸(가운데 크기)도 다시 받기를 다 쓰면 칸 안에 이름만 남기고, 연결이 돌아와 한 번 더 실패해도 새로 세 번을 기다리지 않는다 (M2)", async () => {
    vi.useFakeTimers();
    const { store, transport } = build();
    transport.image.mockImplementation(async () => failing());
    const view = render(wrapper(store, <ExpressionImage item={stillItem} size="medium" still />));
    await advance(0);
    await advance(1_500);
    await advance(3_000);
    await advance(6_000);
    expect(reads(transport, "thumb")).toBe(4);
    const root = rootOf(view.container);
    expect(root.hasAttribute("data-expression-failed")).toBe(true);
    expect(labelOf(view.container)?.textContent).toBe(`:${stillItem.name}:`);
    // 고르개 칸에는 다시 불러오기 단추가 없다(칸 전체가 고르는 단추다).
    expect(view.queryByRole("button")).toBeNull();
    // 오프라인 → 온라인: 효과가 한 번 더 받는다. 또 실패하면 곧장 실패 칸이다.
    await act(async () => { store.setOffline(true); });
    await act(async () => { store.setOffline(false); });
    await advance(0);
    expect(reads(transport, "thumb")).toBe(5);
    expect(root.hasAttribute("data-expression-failed")).toBe(true);
    await advance(60_000);
    expect(reads(transport, "thumb")).toBe(5);
  });

  it("반응 칩·글 사이의 작은 칸은 이름 글자 대신 같은 칸의 정지 자리표시와 title 이다 (M1)", async () => {
    const { store } = build();
    const view = render(wrapper(store, <ExpressionImage item={stillItem} size="reaction" />));
    await waitFor(() => expect(image(view.container)).not.toBeNull());
    vi.useFakeTimers();
    await act(async () => { store.setOffline(true); });
    const root = rootOf(view.container);
    await advance(LABEL_DELAY_MS - 100);
    expect(root.hasAttribute("data-expression-lingering")).toBe(false);
    expect(root.hasAttribute("title")).toBe(false);
    await advance(200);
    // 20px 칸에는 글자 두세 개도 안 든다: 칸(canvas) 자신이 옅은 그릇과 테두리를 입고(`expressions.css`), 이름은 title·낭독 이름에 있다.
    expect(root.hasAttribute("data-expression-lingering")).toBe(true);
    expect(root.getAttribute("title")).toBe(`:${stillItem.name}:`);
    expect(labelOf(view.container)).toBeNull();
    expect(view.container.textContent).toBe("");
    const box = view.container.querySelector("canvas")!;
    expect(box.getAttribute("role")).toBe("img");
    expect(box.getAttribute("aria-label")).toBe(expressionAltText(stillItem));
  });
});
