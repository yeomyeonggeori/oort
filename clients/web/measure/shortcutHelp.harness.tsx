import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { isLocalePreference, loadMessageCatalog, type SupportedLocale } from "@momo/core/i18n";
import { ShortcutHelpDialog } from "@/app/ShortcutHelpDialog";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale } from "@/i18n/localeStore";
import "@/lib/coreHost";
import "@/design/tokens.css";

// 단축키 창을 실제 엔진에서 재는 하네스 (#6127 · #6608). 진짜 `ShortcutHelpDialog`(진짜 토큰·진짜 사전)를
// 띄우고, 「?」로 열 때 초점이 돌아갈 다른 단추와 현재 라우트 표시를 함께 둔다.
// 시험은 `clients/web/src/app/ShortcutHelpDialog.browser.test.ts`다.

// eslint-disable-next-line react-refresh/only-export-components -- 독립 브라우저 시험의 마운트 함수와 같은 파일에서만 쓰는 화면이에요.
function Harness() {
  const location = useLocation();
  return (
    <div className="flex items-center gap-3 p-4">
      <button
        type="button"
        data-testid="shortcut-help-other-opener"
        className="rounded-sm px-2 py-1 text-label text-ink"
      >
        opener
      </button>
      <ShortcutHelpDialog />
      <span data-testid="shortcut-help-harness-path" className="text-meta text-ink-muted">
        {location.pathname + location.search}
      </span>
    </div>
  );
}

function resolveLang(raw: string | null): SupportedLocale {
  return raw !== null && isLocalePreference(raw) && raw !== "system" ? raw : "ko-KR";
}

export async function mountShortcutHelpHarness() {
  const lang = resolveLang(new URLSearchParams(window.location.search).get("lang"));
  document.documentElement.lang = lang;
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
    <MemoryRouter initialEntries={["/c/general"]}>
      <LocaleProvider locale={locale}>
        <Harness />
      </LocaleProvider>
    </MemoryRouter>
  );
}
