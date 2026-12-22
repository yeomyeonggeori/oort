// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadMessageCatalog, type LocalePreferencePort, type MessageCatalog } from "@momo/core/i18n";
import { GATE_PATIENCE_MS, LocaleGate } from "./LocaleGate";
import { createAppLocale, type AppLocale } from "./localeStore";

// 사전이 오기 전에는 화면을 세우지 않는다(#8029): 뼈대 → (늦으면 · 거절되면) 한 문장과 다시 시도 → 사전이 오면 화면.

let root: Root;
let host: HTMLDivElement;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const port = (preference: string): LocalePreferencePort => ({
  readPreference: () => preference,
  writePreference: () => {},
  readDevice: () => ({ languages: ["ko-KR"], timeZone: "Asia/Seoul" }),
});

async function booted(preference: string, loadCatalog: () => Promise<MessageCatalog>) {
  let locale: AppLocale | undefined;
  void createAppLocale(port(preference), { loadCatalog, applyLang: () => {} }).then((made) => { locale = made; });
  await vi.advanceTimersByTimeAsync(3_000);
  return locale!;
}
const mount = (locale: AppLocale, reload = vi.fn()) => {
  act(() => root.render(<LocaleGate locale={locale} reload={reload}><p>화면</p></LocaleGate>));
  return reload;
};
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`);

describe("LocaleGate", () => {
  it("늦는 동안은 뼈대만 두고, 사전이 오면 화면을 세운다", async () => {
    let answer!: (catalog: MessageCatalog) => void;
    // 브라우저처럼 같은 묶음의 두 번째 요청은 첫 요청에 합류한다.
    const chunk = new Promise<MessageCatalog>((resolve) => { answer = resolve; });
    const locale = await booted("ko-KR", () => chunk);
    mount(locale);
    expect(q("skeleton")?.getAttribute("aria-busy")).toBe("true");
    expect(q("locale-unavailable")).toBeNull();
    expect(host.textContent).toBe("");
    const korean = await loadMessageCatalog("ko-KR");
    await act(async () => { answer(korean); await vi.advanceTimersByTimeAsync(0); });
    expect(host.textContent).toBe("화면");
  });

  it("끝내 답이 없으면 고른 언어로 알리고 새 문서로 다시 시도한다", async () => {
    const locale = await booted("ko-KR", () => new Promise(() => {}));
    const reload = mount(locale);
    act(() => { vi.advanceTimersByTime(GATE_PATIENCE_MS); });
    expect(q("load-failed")?.textContent).toBe("화면을 불러오지 못했어요다시 시도");
    expect(q("locale-unavailable")?.getAttribute("lang")).toBe("ko-KR");
    act(() => { host.querySelector("button")!.click(); });
    expect(reload).toHaveBeenCalledOnce();
  });

  it("거절되면 기다리지 않고 바로 알린다", async () => {
    const locale = await booted("en-US", () => Promise.reject(new TypeError("refused")));
    mount(locale);
    expect(q("load-failed")?.textContent).toBe("Couldn't load this screenTry again");
    expect(host.textContent).not.toContain("화면");
  });
});
