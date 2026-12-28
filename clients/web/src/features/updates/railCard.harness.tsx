import { createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { catalog as en } from "@momo/core/i18n/generated/en-US";
import { catalog as ko } from "@momo/core/i18n/generated/ko-KR";
import { initFocusModality } from "@/design/focusModality";
import { SETTINGS_SECTIONS } from "@/features/settings/settingsNav";
import { SettingsNav } from "@/features/settings/shell/SettingsNav";
import { BEFORE_RELAUNCH_EVENT } from "@/features/updates/relaunchFlush";
import { UpdateButton } from "@/features/updates/UpdateButton";
import type { UpdateState } from "@/features/updates/model";
import { seedUpdateStateForTest, type RestartCut } from "@/features/updates/store";
import { LocaleContext } from "@/i18n/localeContext";
import { createAppLocale } from "@/i18n/localeStore";

/**
 * 업데이트 카드 시험대(#5661 수리 2·3회차). 제품 경로가 아니다. 앱과 같은 줄기로 왼쪽 열과 대화 판(바닥에 입력창 독 `composer-dock` ·
 * 그릇 `composer-card`)을 세우고, 설치를 마친 업데이트를 심어 카드가 저절로 열리게 한다.
 * - `window.__railCardMode`: "busy"(이 맥에서 도는 작업이 있음) · "clear"(없음).
 * - `window.__railCardPlacement`: "rail"(접힌 레일 바닥, 기본) · "row"(펼친 사이드바의 프로필 줄 바로 위, 앱과 같은 폭 268 · 안쪽 14 · 12) ·
 *   "settings"(설정 전면의 목록 — 목록 바닥에 붙는 단추, 수리 3회차).
 * - `window.__railCardNews`: 피드가 실어 온 소식(`oort_notes`)과 언어(#8126). 주면 앱처럼 길잡이 안에서 그려 「전체 보기」도 선다. 안 주면 언어 공급자가
 *   없어 영어이고, 소식은 앱에 묶인 0.1.46의 세 줄이다.
 * - `window.__railCard.set(state, cut)`: 열린 카드의 상태를 그 자리에서 바꾼다. 새 판의 정보는 시험대가 채운다.
 * - `window.__railCard.relaunches()`: 다시 시작 문을 지난 횟수(다시 시작 직전 신호 `BEFORE_RELAUNCH_EVENT`를 센다).
 */

const news = window.__railCardNews;
const UPDATE = { version: "0.1.46", currentVersion: "0.1.45", notes: null, publishedAt: null, ...(news ? { oortNotes: news.notes } : {}) };
const placement = window.__railCardPlacement ?? "rail";
let relaunches = 0;
window.addEventListener(BEFORE_RELAUNCH_EVENT, () => {
  relaunches += 1;
});

export function Shell() {
  if (placement === "settings") {
    return createElement(
      "div",
      { className: "settings-layout h-full" },
      createElement(SettingsNav, {
        sections: SETTINGS_SECTIONS.filter((item) => item.link === undefined),
        current: "profile",
        onSelect: () => undefined,
        onBack: () => undefined,
        onKeyDown: () => undefined,
        registerRef: () => undefined,
      }),
      createElement("div", { "data-testid": "settings-pane", className: "min-w-0 flex-1" })
    );
  }
  const side =
    placement === "rail"
      ? createElement(
          "nav",
          { "data-testid": "workspace-rail", className: "flex w-rail shrink-0 flex-col items-center justify-end gap-2 pb-3" },
          createElement(UpdateButton, { placement: "rail" }),
          createElement("div", { "data-testid": "profile-card", className: "size-8 rounded-full bg-surface-muted" })
        )
      : createElement(
          "aside",
          { "data-testid": "sidebar-column", className: "sidebar-list flex shrink-0 flex-col justify-end" },
          createElement(UpdateButton, { placement: "row" }),
          createElement(
            "div",
            { "data-testid": "sidebar-profile-foot", className: "flex items-center gap-1 pt-2" },
            createElement("div", { "data-testid": "profile-card", className: "size-8 rounded-full bg-surface-muted" })
          )
        );
  return createElement(
    "div",
    { className: "flex h-full" },
    side,
    createElement(
      "main",
      { className: "flex min-w-0 flex-1 flex-col" },
      createElement("p", { "data-testid": "conversation", className: "min-h-0 flex-1 p-4" }),
      createElement(
        "div",
        { "data-composer-shell": "", "data-testid": "composer", className: "composer-dock shrink-0" },
        createElement(
          "div",
          { className: "composer-card" },
          createElement("textarea", { "data-testid": "composer-input", rows: 3, className: "w-full" })
        )
      )
    )
  );
}

seedUpdateStateForTest(
  { kind: "installed", update: UPDATE },
  window.__railCardMode === "clear" ? null : { kind: "busy", panes: 1, sessions: 0, unknown: false }
);

// 앱(`main.tsx`)과 같게 입력 방식 표지를 찍는다: 초점 고리가 키보드로 열었을 때만 서는 것을 잰다(#5708).
initFocusModality(document);

window.__railCard = {
  relaunches: () => relaunches,
  set: (state, cut = null) => seedUpdateStateForTest({ ...state, update: UPDATE } as UpdateState, cut),
};

const root = document.getElementById("root");
function show(tree: ReactElement): void {
  if (root) createRoot(root).render(tree);
}
if (news) {
  const shell = createElement(MemoryRouter, null, createElement(Shell));
  void createAppLocale(
    { readPreference: () => news.locale, writePreference: () => undefined, readDevice: () => ({ languages: [news.locale], timeZone: "Asia/Seoul" }) },
    { loadCatalog: async (locale) => (locale === "ko-KR" ? ko : en), applyLang: () => undefined }
  ).then((locale) => show(createElement(LocaleContext.Provider, { value: locale }, shell)));
} else show(createElement(Shell));

declare global {
  interface Window {
    __railCardMode?: "busy" | "clear";
    __railCardPlacement?: "rail" | "row" | "settings";
    __railCardNews?: { locale: "ko-KR" | "en-US"; notes: unknown };
    __railCard: {
      relaunches: () => number;
      set: (state: { kind: "available" | "installed" } | { kind: "installing"; downloaded: number; total: number | null }, cut?: RestartCut | null) => void;
    };
  }
}
