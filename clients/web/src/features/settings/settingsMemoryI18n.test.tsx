// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createLocaleService,
  createMessageService,
  loadMessageCatalog,
  resolveLocaleContext,
  type MessageArgs,
  type MessageKey,
  type SupportedLocale,
} from "@momo/core/i18n";

type LoadedCatalog = Awaited<ReturnType<typeof loadMessageCatalog>>;
import type { AppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { DesktopNotificationPermissionPanel } from "./DesktopNotificationGroup";
import { createGlassCopy } from "./appearance/glassCopy";
import type { PlainMessageKey } from "./settingsNav";

// =============================================================================
// #7422 AC 2: 빈 상태 · 권한 안내 · 건수의 전후 실행을 모든 지원 언어(7개 로케일)에서
// 대조해 보간 실패 0건임을 검증한다.
// =============================================================================

const ALL_LOCALES: readonly SupportedLocale[] = [
  "ko-KR",
  "en-US",
  "ja-JP",
  "zh-Hans",
  "zh-Hant",
  "es-419",
  "fr-FR",
];

const UNRESOLVED_PLACEHOLDER = /\{[a-zA-Z0-9_]+\}/;

const reactAct = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

const catalogs = new Map<SupportedLocale, LoadedCatalog>();
const appLocales = new Map<SupportedLocale, AppLocale>();

function makeAppLocaleFor(locale: SupportedLocale, catalog: LoadedCatalog): AppLocale {
  const base = resolveLocaleContext("en-US", { languages: [locale], timeZone: "Asia/Seoul" });
  const context = { ...base, messageLocale: locale };
  const service = createLocaleService({ ...context, catalog });
  const snapshot = {
    preference: locale,
    context,
    loading: false,
    error: null,
    needsReload: false,
  } as unknown as ReturnType<AppLocale["getSnapshot"]>;
  return {
    service,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    setPreference: async () => {},
    retry: async () => {},
    refresh: async () => {},
  };
}

beforeAll(async () => {
  reactAct.IS_REACT_ACT_ENVIRONMENT = true;
  for (const locale of ALL_LOCALES) {
    const catalog = await loadMessageCatalog(locale);
    catalogs.set(locale, catalog);
    appLocales.set(locale, makeAppLocaleFor(locale, catalog));
  }
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
});

function formatIn<K extends MessageKey>(
  locale: SupportedLocale,
  key: K,
  ...rest: MessageArgs[K] extends Record<string, never> ? [] : [MessageArgs[K]]
): string {
  const service = createMessageService({
    messageLocale: locale,
    catalog: catalogs.get(locale),
  });
  return (service.formatMessage as (k: K, a?: unknown) => string)(key, rest[0]);
}

describe("#7422 settings · memory 7개 지원 언어 전수 보간 대조 (빈 상태 · 권한 안내 · 건수)", () => {
  it("빈 상태 문구(settings · memory)가 7개 지원 언어 모두에서 보간 실패 0건으로 출력된다", () => {
    const emptyKeys: readonly PlainMessageKey[] = [
      // settings 빈 상태
      "settings.agentCreds.emptyHeadline",
      "settings.agentCreds.emptyDetail",
      "settings.devAccess.listEmptyAll",
      "settings.devAccess.listEmptyMine",
      "settings.devAccess.channelsEmpty",
      "settings.eventSub.emptyHeadline",
      "settings.eventSub.emptyDetail",
      "settings.webhook.emptyHeadline",
      "settings.webhook.emptyDetail",
      "settings.aiAccounts.emptyLine",
      "settings.aiAccounts.emptyDetail",
      "settings.workHost.emptyHeadline",
      "settings.workHost.emptyDetail",
      // memory 빈 상태
      "memory.browser.empty",
      "memory.browser.emptyDetail",
      "memory.detail.evidenceEmpty",
      "memory.history.empty",
      "memory.missed.empty",
    ];

    for (const locale of ALL_LOCALES) {
      for (const key of emptyKeys) {
        const text = formatIn(locale, key);
        expect(text.trim().length, `${locale} ${key}`).toBeGreaterThan(0);
        expect(text, `${locale} ${key}`).not.toMatch(UNRESOLVED_PLACEHOLDER);
      }
    }
    // 전후 실행 대조: 한국어와 영어가 실제로 서로 다른 사전 문구를 출력한다
    expect(formatIn("ko-KR", "settings.webhook.emptyHeadline")).not.toBe(
      formatIn("en-US", "settings.webhook.emptyHeadline")
    );
    expect(formatIn("ko-KR", "memory.browser.empty")).not.toBe(
      formatIn("en-US", "memory.browser.empty")
    );
  });

  it("권한 안내 문구(settings · memory)가 7개 지원 언어 모두에서 보간 실패 0건으로 출력된다", () => {
    const permissionKeys: readonly PlainMessageKey[] = [
      // settings 권한 안내
      "settings.desktopNotif.desktopDefaultDetail",
      "settings.desktopNotif.desktopDeniedMessage",
      "settings.desktopNotif.desktopGrantedDetail",
      "settings.desktopNotif.desktopUnsupportedMessage",
      "settings.desktopNotif.browserDefaultDetail",
      "settings.desktopNotif.browserDeniedMessage",
      "settings.desktopNotif.browserGrantedDetail",
      "settings.desktopNotif.browserUnsupportedMessage",
      "settings.aiAccounts.deniedDetail",
      "settings.notifRules.forbidden",
      // memory 권한 안내
      "memory.channel.adminOnly",
      "memory.detail.guestReadonly",
      "memory.detail.writeForbidden",
      "memory.reset.forbidden",
      "memory.revert.forbidden",
      "memory.revert.guestReadonly",
      "memory.settings.admin",
      "memory.settings.denied",
    ];

    for (const locale of ALL_LOCALES) {
      for (const key of permissionKeys) {
        const text = formatIn(locale, key);
        expect(text.trim().length, `${locale} ${key}`).toBeGreaterThan(0);
        expect(text, `${locale} ${key}`).not.toMatch(UNRESOLVED_PLACEHOLDER);
      }
    }
    expect(formatIn("ko-KR", "settings.desktopNotif.desktopDeniedMessage")).not.toBe(
      formatIn("en-US", "settings.desktopNotif.desktopDeniedMessage")
    );
    expect(formatIn("ko-KR", "memory.reset.forbidden")).not.toBe(
      formatIn("en-US", "memory.reset.forbidden")
    );
  });

  it("건수 · 수치 보간 문구(settings · memory)가 7개 지원 언어 모두에서 0·1·5·12 경계값으로 보간 실패 0건이다", () => {
    const counts = [0, 1, 5, 12] as const;

    for (const locale of ALL_LOCALES) {
      for (const n of counts) {
        const channelsCount = formatIn(locale, "settings.devAccess.channelsCount", {
          count: String(n),
          max: "50",
        });
        expect(channelsCount, `${locale} channelsCount(${n})`).toContain(String(n));
        expect(channelsCount, `${locale} channelsCount(${n})`).toContain("50");
        expect(channelsCount, `${locale} channelsCount(${n})`).not.toMatch(UNRESOLVED_PLACEHOLDER);

        const daysHint = formatIn(locale, "settings.devAccess.daysHint", { max: "365" });
        expect(daysHint, `${locale} daysHint`).toContain("365");
        expect(daysHint, `${locale} daysHint`).not.toMatch(UNRESOLVED_PLACEHOLDER);

        const webhookHint = formatIn(locale, "settings.webhook.nameHint", { max: "64" });
        expect(webhookHint, `${locale} webhook.nameHint`).toContain("64");
        expect(webhookHint, `${locale} webhook.nameHint`).not.toMatch(UNRESOLVED_PLACEHOLDER);

        const glass = createGlassCopy(appLocales.get(locale)!.service.formatMessage);
        expect(glass.opacityHint(78), `${locale} glass.opacityHint`).toContain("78");
        expect(glass.opacityHint(78), `${locale} glass.opacityHint`).not.toMatch(UNRESOLVED_PLACEHOLDER);
        expect(glass.valueText(85), `${locale} glass.valueText`).toContain("85");
        expect(glass.valueText(85), `${locale} glass.valueText`).not.toMatch(UNRESOLVED_PLACEHOLDER);

        // memory 건수 보간
        const limit = formatIn(locale, "memory.browser.limit", { count: n });
        expect(limit, `${locale} memory.browser.limit(${n})`).toContain(String(n));
        expect(limit, `${locale} memory.browser.limit(${n})`).not.toMatch(UNRESOLVED_PLACEHOLDER);

        const forgotMany = formatIn(locale, "memory.detail.forgotMany", { count: n });
        expect(forgotMany, `${locale} memory.detail.forgotMany(${n})`).toContain(String(n));
        expect(forgotMany, `${locale} memory.detail.forgotMany(${n})`).not.toMatch(UNRESOLVED_PLACEHOLDER);

        const evidenceMore = formatIn(locale, "memory.evidence.more", { count: n });
        expect(evidenceMore, `${locale} memory.evidence.more(${n})`).toContain(String(n));
        expect(evidenceMore, `${locale} memory.evidence.more(${n})`).not.toMatch(UNRESOLVED_PLACEHOLDER);

        const resetCounts = formatIn(locale, "memory.reset.counts", {
          digests: n,
          items: n + 1,
          topics: 2,
          proposals: 3,
          servings: 4,
        });
        expect(resetCounts, `${locale} memory.reset.counts`).toContain(String(n));
        expect(resetCounts, `${locale} memory.reset.counts`).toContain(String(n + 1));
        expect(resetCounts, `${locale} memory.reset.counts`).not.toMatch(UNRESOLVED_PLACEHOLDER);
      }
    }
  });

  it("DesktopNotificationPermissionPanel: 7개 지원 언어에서 권한 경계(default 양성 · denied 음성)와 문구가 보간 실패 0건으로 렌더된다", () => {
    const renderedByLocale = new Map<SupportedLocale, string>();

    for (const locale of ALL_LOCALES) {
      const appLocale = appLocales.get(locale)!;
      const host = document.createElement("div");
      document.body.append(host);
      mountedHost = host;
      mountedRoot = createRoot(host);

      // 양성 대조: default 권한에서는 켜기 버튼이 열려 있고 클릭할 수 있다
      const onEnable = vi.fn();
      act(() => {
        mountedRoot?.render(
          <LocaleProvider locale={appLocale}>
            <DesktopNotificationPermissionPanel
              permission="default"
              requesting={false}
              onRequest={onEnable}
              onOpenSettings={vi.fn()}
            />
          </LocaleProvider>
        );
      });
      const enableBtn = host.querySelector<HTMLButtonElement>('[data-testid="desktop-notifications-enable"]');
      expect(enableBtn, `${locale} default enable button`).not.toBeNull();
      expect(enableBtn?.disabled, `${locale} default enable button enabled`).toBe(false);
      expect(host.textContent ?? "", `${locale} default text`).not.toMatch(UNRESOLVED_PLACEHOLDER);

      // 음성 대조: denied 권한에서는 켜기 버튼이 막혀(없고) 권한 차단 안내 문구가 보인다
      act(() => {
        mountedRoot?.render(
          <LocaleProvider locale={appLocale}>
            <DesktopNotificationPermissionPanel
              permission="denied"
              requesting={false}
              onRequest={onEnable}
              onOpenSettings={vi.fn()}
            />
          </LocaleProvider>
        );
      });
      expect(
        host.querySelector('[data-testid="desktop-notifications-enable"]'),
        `${locale} denied hides enable button`
      ).toBeNull();
      const deniedText = host.textContent ?? "";
      expect(deniedText.trim().length, `${locale} denied text`).toBeGreaterThan(0);
      expect(deniedText, `${locale} denied text`).not.toMatch(UNRESOLVED_PLACEHOLDER);
      expect(deniedText, `${locale} denied matches catalog`).toContain(
        formatIn(locale, "settings.desktopNotif.desktopDeniedMessage")
      );
      renderedByLocale.set(locale, deniedText);

      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      host.remove();
      mountedHost = null;
    }

    // 전후 언어 전환 대조: 7개 언어가 각기 번역된 문구를 출력한다
    expect(renderedByLocale.get("ko-KR")).not.toBe(renderedByLocale.get("en-US"));
    expect(renderedByLocale.get("ja-JP")).not.toBe(renderedByLocale.get("en-US"));
  });
});
