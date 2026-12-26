// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { RestoringScreen } from "./RestoringScreen";

/**
 * 세션 복원 화면 (#3961 · #8097). 뼈대(높이를 지키는 막대)와 `session-restoring` 은 그대로다: 시험 여섯 곳이 그 testid 를 보고, 막대는 셸이 뜰 때
 * 아무것도 튀지 않게 하는 자리다. 코메토는 이 화면이 그리지 않는다 — 앱 바깥의 층(`WaitLayer`)이 그려야 두 화면을 이어 구르고 0.3초 물러난다.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
let root: Root;
let host: HTMLElement;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const locale = await koreanLocale();
  act(() => {
    root.render(
      <LocaleProvider locale={locale}>
        <RestoringScreen />
      </LocaleProvider>
    );
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("복원 화면", () => {
  it("session-restoring 가 그대로 있고 그 안에 높이를 지키는 막대가 그대로 있다", () => {
    const skeleton = host.querySelector('[data-testid="session-restoring"] .skel')!;
    expect(skeleton.getAttribute("data-ready")).toBe("false");
    expect(skeleton.querySelector(".skel-bars")).not.toBeNull();
  });

  it("화면을 읽어 주는 기능에는 「불러오는 중」 한 줄이고, 눈에는 막대뿐이다", () => {
    const status = host.querySelector('[role="status"]')!;
    expect(status.textContent).toBe("불러오는 중");
    expect(status.className).toBe("sr-only");
    expect([...host.querySelector('[data-testid="session-restoring"]')!.children]).toHaveLength(2);
    expect(host.querySelector("img, svg")).toBeNull();
  });

  it("App 의 restoring 분기가 이 화면을 쓰고, 코메토의 층은 앱 바깥에 한 번 선다", () => {
    const app = readFileSync(join(HERE, "App.tsx"), "utf8");
    expect(app).toMatch(/status === "restoring"\)\s*\{[\s\S]*?return <RestoringScreen \/>;/);
    expect(app).not.toMatch(/data-testid="session-restoring"/);
    expect(app).not.toContain("WaitLayer");
    expect(readFileSync(join(HERE, "../main.tsx"), "utf8").match(/<WaitLayer \/>/g)).toHaveLength(1);
  });
});
