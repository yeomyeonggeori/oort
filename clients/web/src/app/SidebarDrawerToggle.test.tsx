// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createLocaleService, resolveLocaleContext, type SupportedLocale } from "@momo/core/i18n";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { catalog as esCatalog } from "@momo/core/i18n/generated/es-419";
import { catalog as frCatalog } from "@momo/core/i18n/generated/fr-FR";
import { catalog as jaCatalog } from "@momo/core/i18n/generated/ja-JP";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";
import { catalog as zhHansCatalog } from "@momo/core/i18n/generated/zh-Hans";
import { catalog as zhHantCatalog } from "@momo/core/i18n/generated/zh-Hant";
import { TOOLTIP_DELAY_MS } from "@/design/motion";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { ShellNavProvider } from "@/app/shellNav";
import { SidebarDrawerToggle } from "./SidebarDrawerToggle";

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

const CATALOGS = {
  "ko-KR": koCatalog,
  "en-US": enCatalog,
  "es-419": esCatalog,
  "fr-FR": frCatalog,
  "ja-JP": jaCatalog,
  "zh-Hans": zhHansCatalog,
  "zh-Hant": zhHantCatalog,
} as const;

const EXPECTED_LABELS: Record<SupportedLocale, string> = {
  "ko-KR": "채널 목록 열기",
  "en-US": "Open channel list",
  "es-419": "Abrir lista de canales",
  "fr-FR": "Ouvrir la liste des canaux",
  "ja-JP": "チャンネル一覧を開く",
  "zh-Hans": "打开频道列表",
  "zh-Hant": "開啟頻道清單",
};

function pointerOver(el: Element) {
  const event = new MouseEvent("pointerover", { bubbles: true, relatedTarget: null });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  act(() => {
    el.dispatchEvent(event);
  });
}

async function makeWebLocale(tag: "ko-KR" | "en-US"): Promise<AppLocale> {
  return createAppLocale(
    {
      readPreference: () => tag,
      writePreference: () => undefined,
      readDevice: () => ({ languages: [tag], timeZone: tag === "ko-KR" ? "Asia/Seoul" : "UTC" }),
    },
    { loadCatalog: async () => CATALOGS[tag], applyLang: () => undefined }
  );
}

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  vi.useRealTimers();
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mountToggle(locale: AppLocale): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(LocaleProvider, {
        locale,
        children: createElement(ShellNavProvider, {
          value: {
            isMobile: true,
            drawerOpen: false,
            openDrawer: () => undefined,
            closeDrawer: () => undefined,
          },
          children: createElement(SidebarDrawerToggle),
        }),
      })
    );
  });
  return host;
}

describe("SidebarDrawerToggle 다국어 낭독 이름 · 풍선 글 (#6650)", () => {
  it.each(["ko-KR", "en-US"] as const)(
    "%s: 낭독 이름과 풍선 글이 사전 키(sidebar.action.openChannelList)로 출력된다",
    async (tag) => {
      vi.useFakeTimers();
      const expected = EXPECTED_LABELS[tag];
      const locale = await makeWebLocale(tag);
      const el = mountToggle(locale);

      const button = el.querySelector<HTMLButtonElement>('[data-testid="open-sidebar-drawer"]');
      expect(button).not.toBeNull();
      expect(button?.getAttribute("aria-label")).toBe(expected);
      if (tag !== "ko-KR") {
        expect(button?.getAttribute("aria-label")).not.toMatch(/[가-힣]/);
      }

      pointerOver(button!);
      act(() => {
        vi.advanceTimersByTime(TOOLTIP_DELAY_MS);
      });
      const tip = el.querySelector<HTMLElement>('[data-testid="tooltip"]');
      expect(tip?.textContent).toBe(expected);
      if (tag !== "ko-KR") {
        expect(tip?.textContent).not.toMatch(/[가-힣]/);
      }
    }
  );

  it.each(Object.entries(EXPECTED_LABELS) as [SupportedLocale, string][])(
    "일곱 언어 카탈로그 %s: sidebar.action.openChannelList가 정의돼 있다",
    (tag, expected) => {
      const ctx = resolveLocaleContext(tag, { languages: [tag], timeZone: "UTC" });
      const service = createLocaleService({ ...ctx, catalog: CATALOGS[tag] });
      const actual = service.formatMessage("sidebar.action.openChannelList");
      expect(actual).toBe(expected);
      if (tag !== "ko-KR") {
        expect(actual).not.toMatch(/[가-힣]/);
      }
    }
  );
});
