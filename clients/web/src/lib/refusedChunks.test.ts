// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { BEFORE_RELAUNCH_EVENT } from "@/features/updates/relaunchFlush";
import { loadChunk, reloadForRefusedChunks } from "./refusedChunks";

afterEach(() => {
  vi.unstubAllGlobals();
  document.head.innerHTML = "";
});

/** Vite가 따로 받는 묶음을 부를 때 하는 일: 링크를 먼저 세우고 `import()`한다. */
function importing(href: string, result: () => Promise<unknown>) {
  return loadChunk(() => {
    const element = document.createElement("link");
    element.rel = "modulepreload";
    element.href = href;
    document.head.append(element);
    return result();
  });
}

describe("reloadForRefusedChunks (#8029)", () => {
  it("서버가 답하지 않으면 새 문서로 가지 않는다", async () => {
    const fetch = vi.fn(() => Promise.reject(new TypeError("offline")));
    vi.stubGlobal("fetch", fetch);
    expect(await reloadForRefusedChunks()).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("새 문서로 가기 전에 거절된 묶음만 캐시를 건너뛰고 다시 받는다", async () => {
    await importing("/assets/loaded.js", async () => "ok");
    await expect(importing("/assets/refused.js", () => Promise.reject(new TypeError("refused")))).rejects.toThrow("refused");
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(""));
    vi.stubGlobal("fetch", fetch);
    // jsdom의 새로고침은 아무 일도 하지 않는다(「구현되지 않음」만 적는다).
    vi.spyOn(console, "error").mockImplementation(() => {});
    const saved = vi.fn();
    window.addEventListener(BEFORE_RELAUNCH_EVENT, saved, { once: true });
    expect(await reloadForRefusedChunks()).toBe(true);
    // 쓰던 답글을 가진 입력창이 새 문서로 가기 전에 적어 둔다.
    expect(saved).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.slice(1)).toEqual([[new URL("/assets/refused.js", location.href).href, { cache: "reload" }]]);
  });
});
