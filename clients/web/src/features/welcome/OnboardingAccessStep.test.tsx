// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocaleService, resolveLocaleContext } from "@momo/core/i18n";
import { catalog as enUS } from "@momo/core/i18n/generated/en-US";
import { catalog as koKR } from "@momo/core/i18n/generated/ko-KR";
import { LOCAL_TOOL_IDS, type LocalToolProbe } from "@momo/core/features/hostedAgents/detect";
import {
  CODING_TOOL_TOKEN_ENV_VAR,
  ONBOARDING_CODING_TOOLS,
} from "@momo/core/features/onboarding/codingTools";
import type { LocalToolsProbeResult } from "@/lib/tauri";

const tauriMocks = vi.hoisted(() => ({
  probeLocalTools: vi.fn<() => Promise<LocalToolsProbeResult>>(),
  openExternalUrl: vi.fn<(url: string) => Promise<boolean>>(),
  startHarnessLogin: vi.fn(),
  openTerminalWithCommand: vi.fn(),
  spawnLocalPty: vi.fn(),
  detectLocalHarnesses: vi.fn(),
}));

const localeSlot = vi.hoisted(() => ({
  locale: "ko-KR" as "ko-KR" | "en-US",
  format: null as null | ((key: string, values?: Record<string, string>) => string),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    probeLocalTools: tauriMocks.probeLocalTools,
    openExternalUrl: tauriMocks.openExternalUrl,
    startHarnessLogin: tauriMocks.startHarnessLogin,
    openTerminalWithCommand: tauriMocks.openTerminalWithCommand,
    spawnLocalPty: tauriMocks.spawnLocalPty,
    detectLocalHarnesses: tauriMocks.detectLocalHarnesses,
  };
});

vi.mock("@/i18n/useFormatMessage", () => ({
  useFormatMessage: () => (key: string, values?: Record<string, string>) =>
    localeSlot.format!(key, values),
}));

const { OnboardingAccessStep } = await import("./OnboardingAccessStep");

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;

const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;

function setLocale(loc: "ko-KR" | "en-US"): void {
  localeSlot.locale = loc;
  const service = createLocaleService(resolveLocaleContext(loc, { languages: [loc], timeZone: "UTC" }));
  service.updateContext({
    ...service.context,
    messageLocale: loc,
    catalog: loc === "ko-KR" ? koKR : enUS,
  });
  localeSlot.format = service.formatMessage as (
    key: string,
    values?: Record<string, string>
  ) => string;
}

function probesWith(installed: readonly string[]): LocalToolProbe[] {
  return LOCAL_TOOL_IDS.map((id) => ({
    id,
    installed: installed.includes(id),
    auth: "unknown",
  }));
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;
const clipboardWriteText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  setLocale("ko-KR");
  tauriMocks.probeLocalTools.mockReset();
  tauriMocks.openExternalUrl.mockReset().mockResolvedValue(true);
  tauriMocks.startHarnessLogin.mockReset();
  tauriMocks.openTerminalWithCommand.mockReset();
  tauriMocks.spawnLocalPty.mockReset();
  tauriMocks.detectLocalHarnesses.mockReset();
  clipboardWriteText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: clipboardWriteText },
  });
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
});

function mount(desktop = true): void {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(<OnboardingAccessStep headingId="onboarding-access-heading" desktop={desktop} />);
  });
}

function byId(testId: string): HTMLElement | null {
  return host?.querySelector<HTMLElement>(`[data-testid="${testId}"]`) ?? null;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("온보딩 O3 「연동과 권한」 — 코딩 도구 1단계 (#7438)", () => {
  it("상태 1(찾는 중): 도구 넷 모두 「확인 중」을 보이고, 코딩 도구 명령 실행은 0번이다", () => {
    tauriMocks.probeLocalTools.mockImplementation(() => new Promise(() => undefined));
    mount(true);

    expect(byId("onboarding-access-tools-card")?.getAttribute("data-state")).toBe("scanning");
    for (const id of LOCAL_TOOL_IDS) {
      expect(byId(`onboarding-access-status-${id}`)?.textContent).toBe("확인 중");
    }
    // 「이 맥의 도구 보기」 길 하나만 호출하고, 코딩 도구 명령 실행은 0번이다.
    expect(tauriMocks.probeLocalTools).toHaveBeenCalledTimes(1);
    expect(tauriMocks.startHarnessLogin).toHaveBeenCalledTimes(0);
    expect(tauriMocks.openTerminalWithCommand).toHaveBeenCalledTimes(0);
    expect(tauriMocks.spawnLocalPty).toHaveBeenCalledTimes(0);
    // 그림 자리는 오브제 puzzle.
    const art = byId("onboarding-flow-art")?.querySelector('[data-objet="puzzle"]');
    expect(art).not.toBeNull();
    expect(art?.getAttribute("aria-hidden")).toBe("true");
  });

  it("상태 2(못 읽음): 「확인하지 못했어요」와 「다시 찾기」가 서고, 누르면 다시 읽는다", async () => {
    tauriMocks.probeLocalTools.mockResolvedValueOnce({ ok: false });
    mount(true);
    await flush();

    expect(byId("onboarding-access-tools-card")?.getAttribute("data-state")).toBe("error");
    expect(byId("onboarding-access-error")?.textContent).toContain("확인하지 못했어요");
    expect(byId("onboarding-access-retry")?.textContent).toContain("다시 찾기");

    tauriMocks.probeLocalTools.mockResolvedValueOnce({
      ok: true,
      probes: probesWith(["claude"]),
    });
    act(() => {
      byId("onboarding-access-retry")?.click();
    });
    await flush();

    expect(tauriMocks.probeLocalTools).toHaveBeenCalledTimes(2);
    expect(byId("onboarding-access-tools-card")?.getAttribute("data-state")).toBe("ready");
    expect(byId("onboarding-access-status-claude")?.textContent).toBe("깔려 있음");
  });

  it("상태 3(넷 다 없음): 안내 한 줄과 「설치 안내」 단추 넷이 서고, 누르면 브라우저 열기 알림을 낸다", async () => {
    tauriMocks.probeLocalTools.mockResolvedValue({ ok: true, probes: probesWith([]) });
    mount(true);
    await flush();

    expect(byId("onboarding-access-tools-card")?.getAttribute("data-state")).toBe("empty");
    expect(byId("onboarding-access-empty-note")?.textContent).toBeTruthy();

    for (const id of LOCAL_TOOL_IDS) {
      expect(byId(`onboarding-access-status-${id}`)?.textContent).toBe("깔려 있지 않음");
      const btn = byId(`onboarding-access-guide-${id}`);
      expect(btn?.textContent).toContain("설치 안내");
      expect(btn?.getAttribute("data-guide-url")).toBe(ONBOARDING_CODING_TOOLS[id].guideUrl);
    }

    await act(async () => {
      byId("onboarding-access-guide-claude")?.click();
      await Promise.resolve();
    });

    expect(tauriMocks.openExternalUrl).toHaveBeenCalledWith(
      ONBOARDING_CODING_TOOLS.claude.guideUrl
    );
    expect(byId("onboarding-access-notice")?.textContent).toContain("브라우저");
    // 앱이 도구를 깔지 않는다(명령 실행 0번).
    expect(tauriMocks.startHarnessLogin).toHaveBeenCalledTimes(0);
    expect(tauriMocks.openTerminalWithCommand).toHaveBeenCalledTimes(0);
    expect(tauriMocks.spawnLocalPty).toHaveBeenCalledTimes(0);
  });

  it("상태 4(됨): 확인된 깔린 도구에는 명령·프롬프트 복사, 미확인 도구에는 「아직 안내하지 않아요」가 선다", async () => {
    tauriMocks.probeLocalTools.mockResolvedValue({
      ok: true,
      probes: probesWith(["claude", "grok", "antigravity"]),
    });
    mount(true);
    await flush();

    expect(byId("onboarding-access-tools-card")?.getAttribute("data-state")).toBe("ready");
    // Claude Code: 깔려 있음 + 명령 복사 · 프롬프트 복사
    expect(byId("onboarding-access-status-claude")?.textContent).toBe("깔려 있음");
    expect(byId("onboarding-access-copy-command-claude")?.textContent).toContain("명령 복사");
    expect(byId("onboarding-access-copy-prompt-claude")?.textContent).toContain("프롬프트 복사");
    // Codex CLI: 깔려 있지 않음 + 설치 안내
    expect(byId("onboarding-access-status-codex")?.textContent).toBe("깔려 있지 않음");
    expect(byId("onboarding-access-guide-codex")?.textContent).toContain("설치 안내");
    // Grok Build · Antigravity: 깔려 있음 + 복사 단추 대신 「아직 안내하지 않아요」
    for (const id of ["grok", "antigravity"] as const) {
      expect(byId(`onboarding-access-status-${id}`)?.textContent).toBe("깔려 있음");
      expect(byId(`onboarding-access-copy-command-${id}`)).toBeNull();
      expect(byId(`onboarding-access-copy-prompt-${id}`)).toBeNull();
      expect(byId(`onboarding-access-not-guided-${id}`)?.textContent).toBe("아직 안내하지 않아요");
    }

    // 명령 복사 → 코어 정본과 일치하고 aria-live="polite"로 「복사했어요」를 낭독한다.
    await act(async () => {
      byId("onboarding-access-copy-command-claude")?.click();
      await Promise.resolve();
    });
    expect(clipboardWriteText).toHaveBeenCalledWith(
      localeSlot.format!(ONBOARDING_CODING_TOOLS.claude.copy!.commandKey)
    );
    const notice = byId("onboarding-access-notice");
    expect(notice?.getAttribute("aria-live")).toBe("polite");
    expect(notice?.textContent).toContain("복사했어요");

    // 프롬프트 복사 → 코어 정본과 일치한다.
    await act(async () => {
      byId("onboarding-access-copy-prompt-claude")?.click();
      await Promise.resolve();
    });
    expect(clipboardWriteText).toHaveBeenLastCalledWith(
      localeSlot.format!(ONBOARDING_CODING_TOOLS.claude.copy!.promptKey, {
        envVar: CODING_TOOL_TOKEN_ENV_VAR,
      })
    );
    expect(notice?.textContent).toContain("복사했어요");
  });

  it("Codex 줄에는 설정 파일 백업 경고가, 복사 단추 옆에 항상 서고 Claude 줄에는 서지 않는다", async () => {
    tauriMocks.probeLocalTools.mockResolvedValue({
      ok: true,
      probes: probesWith(["claude", "codex"]),
    });
    mount(true);
    await flush();

    const warning = byId("onboarding-access-warning-codex");
    expect(warning?.textContent).toContain("~/.codex/config.toml");
    expect(warning?.textContent).toContain("백업");
    expect(byId("onboarding-access-row-codex")?.contains(warning)).toBe(true);
    expect(byId("onboarding-access-warning-claude")).toBeNull();
    // 복사 전에 「서버 주소 바꾸기 · 토큰 환경 변수」 선행 안내가 선다.
    const prep = byId("onboarding-access-copy-prep")?.textContent ?? "";
    expect(prep).toContain("OORT_TOKEN");
    expect(prep).toContain("서버 주소");
  });

  it("같은 복사를 두 번 눌러도 알림 노드가 새로 만들어져 화면 낭독이 다시 읽는다", async () => {
    tauriMocks.probeLocalTools.mockResolvedValue({ ok: true, probes: probesWith(["claude"]) });
    mount(true);
    await flush();

    await act(async () => {
      byId("onboarding-access-copy-command-claude")?.click();
      await Promise.resolve();
    });
    const first = byId("onboarding-access-notice")?.firstElementChild;
    expect(first?.textContent).toContain("복사했어요");
    await act(async () => {
      byId("onboarding-access-copy-command-claude")?.click();
      await Promise.resolve();
    });
    const second = byId("onboarding-access-notice")?.firstElementChild;
    expect(second?.textContent).toBe(first?.textContent);
    expect(second).not.toBe(first);
  });

  it("알림 자리는 미리 잡혀 있어 알림 유무로 카드 높이가 변하지 않는다(음수 여백 방식 없음)", () => {
    const css = readFileSync(resolve(process.cwd(), "src/design/tokens.css"), "utf8");
    expect(css).not.toContain(".onboarding-access-notice:empty");
    const block = css.match(/\.onboarding-access-notice \{[^}]*\}/)?.[0] ?? "";
    expect(block).toMatch(/min-block-size:\s*calc\(var\(--text-meta--line-height\) \* 2\)/);
  });

  it("「다시 찾기」: 도구를 깐 뒤 누르면 그 줄이 「깔려 있음」으로 바뀐다", async () => {
    tauriMocks.probeLocalTools.mockResolvedValueOnce({ ok: true, probes: probesWith([]) });
    mount(true);
    await flush();
    expect(byId("onboarding-access-status-codex")?.textContent).toBe("깔려 있지 않음");

    tauriMocks.probeLocalTools.mockResolvedValueOnce({ ok: true, probes: probesWith(["codex"]) });
    act(() => {
      byId("onboarding-access-rescan")?.click();
    });
    await flush();

    expect(tauriMocks.probeLocalTools).toHaveBeenCalledTimes(2);
    expect(byId("onboarding-access-status-codex")?.textContent).toBe("깔려 있음");
    expect(byId("onboarding-access-copy-command-codex")).not.toBeNull();
    expect(byId("onboarding-access-copy-prompt-codex")).not.toBeNull();
  });

  it("브라우저에서는 「맥 앱에서 할 수 있어요」 한 줄로 줄고 셸 호출은 0번이다", () => {
    mount(false);

    expect(byId("onboarding-access-tools-card")?.getAttribute("data-state")).toBe("browser");
    expect(byId("onboarding-access-browser-only")?.textContent).toBe("맥 앱에서 할 수 있어요");
    expect(byId("onboarding-access-tool-list")).toBeNull();
    expect(byId("onboarding-access-rescan")).toBeNull();
    expect(tauriMocks.probeLocalTools).toHaveBeenCalledTimes(0);
  });

  it("키보드 접근성과 영어 화면 한글 0자를 지킨다", async () => {
    setLocale("en-US");
    tauriMocks.probeLocalTools.mockResolvedValue({
      ok: true,
      probes: probesWith(["claude", "grok"]),
    });
    mount(true);
    await flush();

    const section = byId("onboarding-access")!;
    expect(section.textContent ?? "").not.toMatch(HANGUL);
    // 모든 줄 단추가 네이티브 button이고 양수 tabindex가 0개다.
    const buttons = [...section.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.length).toBeGreaterThanOrEqual(4);
    for (const btn of buttons) {
      expect(btn.tabIndex).toBeGreaterThanOrEqual(0);
    }
    expect(
      [...section.querySelectorAll<HTMLElement>("[tabindex]")].filter((el) => el.tabIndex > 0)
    ).toHaveLength(0);

    // 영어 화면에서 복사한 명령과 알림에도 한글 0자.
    await act(async () => {
      byId("onboarding-access-copy-command-claude")?.click();
      await Promise.resolve();
    });
    expect(clipboardWriteText.mock.calls[0]?.[0] ?? "").not.toMatch(HANGUL);
    expect(byId("onboarding-access-notice")?.textContent ?? "").not.toMatch(HANGUL);
    expect(byId("onboarding-access-notice")?.textContent ?? "").toContain("Copied");
  });
});
