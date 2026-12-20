// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/i18n/useFormatMessage", async () => {
  const { koreanFormatMessage } = await import("@/testing/koLocale");
  return { useFormatMessage: () => koreanFormatMessage };
});

const tauri = vi.hoisted(() => ({
  check: vi.fn(),
  install: vi.fn(),
  relaunch: vi.fn(),
  onProgress: vi.fn(),
}));

vi.mock("@/lib/tauri", () => ({
  isDesktop: () => true,
  appVersion: () => Promise.resolve("0.1.19"),
  desktopUpdater: {
    check: tauri.check,
    install: tauri.install,
    relaunch: tauri.relaunch,
    onProgress: tauri.onProgress,
  },
}));

import { SETTINGS_SECTIONS } from "@/features/settings/settingsNav";
import { SettingsNav } from "@/features/settings/shell/SettingsNav";
import { UpdateNotice } from "./UpdateNotice";
import { UpdateSection } from "./UpdateSection";
import {
  checkForUpdate,
  installUpdate,
  resetUpdateStoreForTest,
  seedUpdateStateForTest,
  startUpdateWatch,
} from "./store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UPDATE = {
  version: "0.1.20",
  currentVersion: "0.1.19",
  notes: "인박스 필터가 새로고침 뒤에도 유지돼요.",
  publishedAt: "2026-10-07T09:00:00Z",
};

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  resetUpdateStoreForTest();
  tauri.check.mockReset();
  tauri.install.mockReset();
  tauri.relaunch.mockReset();
  tauri.onProgress.mockReset();
  tauri.onProgress.mockResolvedValue(() => undefined);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

async function mount(): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(UpdateSection));
    await Promise.resolve();
  });
  return host;
}

const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`);

describe("설정 > 업데이트 (#3578 S5a)", () => {
  it("모르는 상태에서는 확인 단추만 있고 현재 버전을 보여 준다", async () => {
    await act(async () => {
      startUpdateWatch();
      await Promise.resolve();
    });
    tauri.check.mockResolvedValue(null);
    const el = await mount();
    expect(el.textContent).toContain("0.1.19");
    expect(q(el, "update-check")).not.toBeNull();
    expect(q(el, "update-install")).toBeNull();
  });

  it("새 버전이 있으면 새 버전·공개일·노트와 설치 단추를 보인다", async () => {
    tauri.check.mockResolvedValue(UPDATE);
    await act(async () => {
      await checkForUpdate();
    });
    const el = await mount();
    expect(el.textContent).toContain("0.1.20");
    expect(el.textContent).toContain("공개일");
    expect(q(el, "update-notes")?.textContent).toContain("인박스 필터");
    expect(q(el, "update-status")?.textContent).toContain("새 버전 있음");
    expect(q(el, "update-install")).not.toBeNull();
  });

  it("설치가 끝나면 다시 시작 단추와 해요체 안내를 보인다", async () => {
    tauri.check.mockResolvedValue(UPDATE);
    tauri.install.mockResolvedValue(undefined);
    await act(async () => {
      await checkForUpdate();
      await installUpdate();
    });
    const el = await mount();
    expect(q(el, "update-installed")?.textContent).toContain("곧 다시 시작되고 0.1.20(으)로 열려요");
    expect(q(el, "update-relaunch")).not.toBeNull();
  });

  it("확인에 실패하면 이유와 다시 시도를 보이고 문장은 해요체다", async () => {
    tauri.check.mockRejectedValue(new Error("network down"));
    await act(async () => {
      await checkForUpdate();
    });
    const el = await mount();
    const error = q(el, "update-error");
    expect(error?.textContent).toContain("업데이트 서버에 닿지 못했어요");
    expect(el.textContent).toContain("network down");
  });

  it("설치에 실패한 문장도 해요체다", async () => {
    tauri.check.mockResolvedValue(UPDATE);
    tauri.install.mockRejectedValue(new Error("signature mismatch"));
    await act(async () => {
      await checkForUpdate();
      await installUpdate();
    });
    const el = await mount();
    expect(q(el, "update-error")?.textContent).toContain("그대로예요");
  });

  it("어느 상태에서도 합쇼체(…습니다)가 화면에 없다", async () => {
    const seen: string[] = [];
    // 새 버전 → 설치 완료 → 실패 세 장면을 한 번씩 그린다.
    tauri.check.mockResolvedValue(UPDATE);
    tauri.install.mockResolvedValue(undefined);
    await act(async () => {
      await checkForUpdate();
    });
    seen.push((await mount()).textContent ?? "");
    await act(async () => {
      await installUpdate();
    });
    seen.push(host?.textContent ?? "");
    tauri.check.mockRejectedValue(new Error("x"));
    await act(async () => {
      await checkForUpdate();
    });
    seen.push(host?.textContent ?? "");
    expect(seen.every((text) => text.length > 0)).toBe(true);
    for (const text of seen) expect(text).not.toMatch(/습니다/);
  });
});

describe("다시 시작이 이 맥의 작업을 기다리는 동안 (#5661)", () => {
  const HOLD = { cut: { kind: "busy" as const, panes: 1, sessions: 1, unknown: false } };

  it("설정 > 업데이트: 상태 문장은 「작업이 끝나면」이고, 다시 시작 줄은 끊길 것 한 줄과 「지금 다시 시작」이다", async () => {
    act(() => seedUpdateStateForTest({ kind: "installed", update: UPDATE }, null, HOLD));
    const el = await mount();
    expect(el.textContent).toContain("이 맥의 작업이 끝나면 다시 시작해요");
    expect(el.textContent).toContain("지금 다시 시작하면 끊겨요: 터미널 칸 1개, 작업 세션 1개");
    expect(q(el, "update-relaunch")?.textContent).toBe("지금 다시 시작");
  });

  it("연결 화면 띠: 같은 문장과 「지금 다시 시작」", async () => {
    act(() => seedUpdateStateForTest({ kind: "installed", update: UPDATE }, null, HOLD));
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(UpdateNotice));
      await Promise.resolve();
    });
    const notice = q(host, "connect-update-notice");
    expect(notice?.textContent).toContain("이 맥의 작업이 끝나면 다시 시작해요");
    expect(notice?.textContent).toContain("지금 다시 시작");
  });
});

describe("자동 다시 시작이 돌지 않는 동안은 「곧 다시 시작」이라고 하지 않는다 (#5661 수리 2회차)", () => {
  it("「지금 말고」 뒤(카운트다운·기다림 없음): 칩 「다시 시작 대기」, 문장 「다시 시작하면 새 버전으로」, 「곧」 없음", async () => {
    act(() => seedUpdateStateForTest({ kind: "installed", update: UPDATE }, null, null));
    const el = await mount();
    expect(q(el, "update-status")?.textContent).toBe("다시 시작 대기");
    expect(el.textContent).toContain("설치를 마쳤어요. 다시 시작하면 새 버전으로 열려요.");
    expect(el.textContent).not.toContain("곧");
    expect(q(el, "update-relaunch")).not.toBeNull();
  });

  it("기다리는 동안도 칩은 「다시 시작 대기」다", async () => {
    act(() =>
      seedUpdateStateForTest({ kind: "installed", update: UPDATE }, null, { cut: { kind: "busy", panes: 1, sessions: 0, unknown: false } })
    );
    const el = await mount();
    expect(q(el, "update-status")?.textContent).toBe("다시 시작 대기");
    expect(el.textContent).not.toContain("곧");
  });

  it("연결 화면 띠도 같다", async () => {
    act(() => seedUpdateStateForTest({ kind: "installed", update: UPDATE }, null, null));
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(UpdateNotice));
      await Promise.resolve();
    });
    expect(q(host, "connect-update-notice")?.textContent).toContain("설치를 마쳤어요. 다시 시작하면 새 버전으로 열려요.");
    expect(host.textContent).not.toContain("곧");
  });
});

describe("설정 전면에서도 다시 시작 예고가 보인다 (#5661 수리 2회차)", () => {
  async function mountNav(): Promise<HTMLElement> {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        createElement(SettingsNav, {
          sections: SETTINGS_SECTIONS.filter((item) => item.link === undefined),
          current: "profile",
          onSelect: () => undefined,
          onBack: () => undefined,
          onKeyDown: () => undefined,
          registerRef: () => undefined,
        })
      );
      await Promise.resolve();
    });
    return host;
  }

  it("다시 시작 카운트다운이 도는 동안 설정 목록 아래에 알약이 서고 예고 카드가 열린다", async () => {
    act(() => seedUpdateStateForTest({ kind: "installed", update: UPDATE }, 30, null));
    const el = await mountNav();
    expect(el.querySelector('[data-testid="settings-restart-notice"] [data-testid="update-pill"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="update-card-title"]')?.textContent).toBe("곧 다시 시작돼요");
  });

  it("새 판을 알리기만 하는 동안(받기 전)에는 설정에 알약을 세우지 않는다", async () => {
    act(() => seedUpdateStateForTest({ kind: "available", update: UPDATE }));
    const el = await mountNav();
    expect(el.querySelector('[data-testid="settings-restart-notice"]')).toBeNull();
  });
});

// 지키는 것(#6919): 연결 화면 띠가 로그인 열의 둥근 안내 줄(LoginNoticeRow)로 옮겨 가도 단추의 동작은 그대로다 —
// 「지금 업데이트」는 설치를 한 번 부르고, 「지금 다시 시작」은 다시 시작을 부른다.
describe("연결 화면 띠의 단추 (#6919)", () => {
  async function mountNotice(): Promise<HTMLElement> {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(UpdateNotice));
      await Promise.resolve();
    });
    return host;
  }

  it("새 버전이 있으면 「지금 업데이트」가 설치를 부른다", async () => {
    tauri.install.mockResolvedValue(undefined);
    act(() => seedUpdateStateForTest({ kind: "available", update: UPDATE }));
    const el = await mountNotice();
    const row = q(el, "connect-update-notice") as HTMLElement | null;
    expect(row?.getAttribute("data-inline-banner-variant")).toBe("band");
    const button = row?.querySelector("button");
    expect(button?.textContent).toBe("지금 업데이트");
    expect(button?.className.split(/\s+/)).toContain("onboarding-action-sm");
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(tauri.install).toHaveBeenCalledTimes(1));
  });

  it("설치를 마쳤으면 「지금 다시 시작」이 다시 시작을 부른다", async () => {
    tauri.relaunch.mockResolvedValue(undefined);
    act(() => seedUpdateStateForTest({ kind: "installed", update: UPDATE }, null, null));
    const el = await mountNotice();
    const button = q(el, "connect-update-notice")?.querySelector("button");
    expect(button?.textContent).toBe("지금 다시 시작");
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(tauri.relaunch).toHaveBeenCalledTimes(1));
    expect(tauri.install).not.toHaveBeenCalled();
  });
});
