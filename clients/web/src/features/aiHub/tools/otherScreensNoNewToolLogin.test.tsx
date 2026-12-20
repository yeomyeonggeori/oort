// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  LOCAL_HARNESS_IDS,
  normalizeLocalHarnessProbes,
  normalizeLocalToolProbes,
} from "@momo/core/features/hostedAgents/detect";
import { AI_CONNECT_ROW_COPY, aiConnectRows, isSubscriptionRow } from "@momo/core/features/onboarding/aiConnect";
import { HARNESS_LOGIN_METHODS, LOGIN_ACTION_KEYS } from "@momo/core/features/onboarding/harnessLogin";
import { AddSubscriptionDialog } from "@/features/settings/AddSubscriptionDialog";
import { HarnessLoginDialog } from "@/features/welcome/harnessLogin/HarnessLoginDialog";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

// Acceptance 7 (#6494): 같은 도구 목록(셸 `detect_local_harnesses` 4종)을 읽는 다른 화면
// (첫 실행 · 구독 추가 창 · 로그인 창)에는 새 두 도구(`grok` · `antigravity`)의 로그인 단추 ·
// 로그인 상태가 0개여야 한다.

const act_ = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let ko: AppLocale;
let root: Root | null = null;
let el: HTMLElement | null = null;

function mount(node: ReactElement) {
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  act(() => {
    root?.render(<LocaleProvider locale={ko}>{node}</LocaleProvider>);
  });
}

beforeAll(async () => {
  act_.IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  el?.remove();
  root = null;
  el = null;
  vi.clearAllMocks();
});

describe("다른 화면의 로그인 경계 — 새 두 도구 로그인 단추 · 상태 0개 (#6494)", () => {
  const FOUR_RAW_PROBES = [
    { id: "claude", installed: true, auth: "logged_in" },
    { id: "codex", installed: true, auth: "needs_login" },
    { id: "grok", installed: true, auth: "logged_in" },
    { id: "antigravity", installed: true, auth: "needs_login" },
  ];

  it("4종 원시 프로브가 들어와도 기존 2종 정규화(첫 실행 · 설정 내 계정 · 개요)는 claude · codex 둘만 받는다", () => {
    const two = normalizeLocalHarnessProbes(FOUR_RAW_PROBES);
    expect(two.map((r) => r.id)).toEqual(["claude", "codex"]);
    expect(two).toHaveLength(2);

    // 대조: 4종 정규화는 네 줄 모두를 받되 뒤 둘의 auth는 무조건 unknown이다.
    const four = normalizeLocalToolProbes(FOUR_RAW_PROBES);
    expect(four.map((r) => r.id)).toEqual(["claude", "codex", "grok", "antigravity"]);
    expect(four[2]).toEqual({ id: "grok", installed: true, auth: "unknown" });
    expect(four[3]).toEqual({ id: "antigravity", installed: true, auth: "unknown" });
  });

  it("첫 실행 화면(aiConnectRows)의 구독 로그인 줄은 claude · codex 둘뿐이다", () => {
    expect(LOCAL_HARNESS_IDS).toEqual(["claude", "codex"]);
    const rows = aiConnectRows("rows");
    const loginRows = rows.filter(isSubscriptionRow);
    expect(loginRows).toEqual(["claude", "codex"]);
    expect(rows).not.toContain("antigravity");
    expect(Object.keys(AI_CONNECT_ROW_COPY)).not.toContain("antigravity");
  });

  it("구독 추가 창(AddSubscriptionDialog)에는 claude · codex 라디오만 있고 antigravity 로그인이나 grok 로그인 단추는 0개다", () => {
    mount(
      <AddSubscriptionDialog
        open
        opener={{ current: null }}
        installed={["claude", "codex"]}
        takenLabels={{ claude: [], codex: [] }}
        initial={null}
        busy={false}
        error={null}
        onCancel={() => undefined}
        onSubmit={() => undefined}
      />
    );
    const radios = document.querySelectorAll<HTMLButtonElement>('[data-testid^="add-subscription-cli-"][role="radio"]');
    expect(Array.from(radios).map((b) => b.getAttribute("data-harness"))).toEqual(["claude", "codex"]);
    expect(document.querySelector('[data-testid="add-subscription-cli-antigravity"]')).toBeNull();
    // 기존 Grok 준비 중 표시는 클릭 불가한 비활성 span(로그인 단추 0개).
    const grokChip = document.querySelector('[data-testid="add-subscription-cli-grok"]');
    expect(grokChip?.tagName).toBe("SPAN");
    expect(grokChip?.getAttribute("aria-disabled")).toBe("true");
    expect(document.body.textContent).not.toContain("Antigravity");
    expect(document.body.textContent).not.toContain("Grok Build");
  });

  it("로그인 창(HarnessLoginDialog)은 claude · codex만 다루며 새 두 도구의 로그인 단추 · 상태가 0개다", () => {
    expect(Object.keys(HARNESS_LOGIN_METHODS)).toEqual(["claude", "codex"]);
    expect(Object.keys(LOGIN_ACTION_KEYS)).toEqual(["claude", "codex"]);
    mount(
      <HarnessLoginDialog
        harness="claude"
        fixture={{ status: { phase: "waiting" } }}
        onClose={() => undefined}
        onConnected={() => undefined}
        onFallbackStarted={() => undefined}
      />
    );
    const dialog = document.querySelector('[data-testid="harness-login-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).not.toContain("Grok Build");
    expect(dialog?.textContent).not.toContain("Antigravity");
  });
});

// 소스 규율: 새로 추가한 내 도구 파일들도 자격 파일 · 네트워크 · 저장소에 닿지 않는다.
const TOOLS_RAW = import.meta.glob(
  ["./useLocalToolsWatch.ts", "./InstallOnlyToolCard.tsx", "./MyToolsPane.tsx", "./HarnessCard.tsx"],
  { query: "?raw", import: "default", eager: true }
) as Record<string, string>;

describe("내 도구 4종 소스 보안 규율 (#6494)", () => {
  it("새 모듈 포함 내 도구 UI 소스에 자격 파일 경로 · 네트워크 직접 호출 · 스토리지가 0건이다", () => {
    expect(Object.keys(TOOLS_RAW).length).toBe(4);
    for (const [name, raw] of Object.entries(TOOLS_RAW)) {
      const code = raw.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const forbidden of [
        ".claude/",
        ".grok/",
        ".xai/",
        ".gemini/",
        "oauth_creds.json",
        "google_accounts.json",
        "auth.json",
        "localStorage",
        "sessionStorage",
        "XMLHttpRequest",
        "sendBeacon",
      ]) {
        expect(code.includes(forbidden), `${name} mentions ${forbidden}`).toBe(false);
      }
      expect(/(^|[^A-Za-z])fetch\(/.test(code), `${name} calls fetch(`).toBe(false);
    }
  });
});
