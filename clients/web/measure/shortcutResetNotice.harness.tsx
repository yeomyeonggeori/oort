import { createRoot } from "react-dom/client";
import { isLocalePreference, loadMessageCatalog, type SupportedLocale } from "@momo/core/i18n";
import { ShortcutsSection } from "@/features/settings/ShortcutsSection";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale } from "@/i18n/localeStore";
import "@/lib/coreHost";
import "@/design/tokens.css";

// 설정 › 단축키와 허들 단축키 복귀 안내를 실제 브라우저(WebKit · Chromium)의 두 페이지에서
// 검증하는 하네스(#6545 · #6608). 진짜 `ShortcutsSection` · 진짜 `localStorage` · 진짜 `storage` 이벤트로 돈다.
// 시험은 `clients/web/src/app/ShortcutHuddleResetNotice.browser.test.ts`다.

function resolveLang(raw: string | null): SupportedLocale {
  return raw !== null && isLocalePreference(raw) && raw !== "system" ? raw : "ko-KR";
}

export async function mountShortcutResetNoticeHarness() {
  const params = new URLSearchParams(window.location.search);
  const lang = resolveLang(params.get("lang"));
  document.documentElement.lang = lang;
  const scheme = params.get("scheme");
  if (scheme === "dark" || scheme === "light") {
    document.documentElement.classList.toggle("dark", scheme === "dark");
    document.documentElement.style.colorScheme = scheme;
  }
  const locale = await createAppLocale(
    {
      readPreference: () => lang,
      writePreference: () => {},
      readDevice: () => ({ languages: [lang], timeZone: "Asia/Seoul" }),
    },
    {
      applyLang: () => {},
      pseudo:
        lang === "ko-KR" || lang === "en-US"
          ? undefined
          : async () => ({ locale: lang, catalog: await loadMessageCatalog(lang) }),
    }
  );
  createRoot(document.getElementById("root")!).render(
    <LocaleProvider locale={locale}>
      <main className="mx-auto max-w-pane-lg p-6">
        <ShortcutsSection desktop={false} platform="mac" />
      </main>
    </LocaleProvider>
  );
}
