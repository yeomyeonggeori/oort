import { createRoot } from "react-dom/client";
import { QueryClient } from "@tanstack/react-query";
import { installCoreHost } from "@momo/core/runtime/host";
import { loadMessageCatalog, type CatalogLocale } from "@momo/core/i18n";
import { createAppLocale } from "@/i18n/localeStore";
import { KeysScreen } from "@/testing/teamKeysScreen";
import { createKeysServer, fakeKey, type FakeKey } from "@/testing/teamKeysServer";
import "./teamKeys.css";

// 실제 브라우저 시험의 진입점. 제품 경로가 아니다. 장면은 주소의 물음으로 고른다.

installCoreHost({
  apiBase: () => "http://oort.test",
  absoluteApiBase: () => "http://oort.test",
  buildMode: () => "test",
  session: {
    getAccessToken: () => "a",
    getRefreshToken: () => "r",
    getPersistedSession: () => null,
    applyLogin: () => undefined,
    applyRotation: () => undefined,
    markAuthExpired: () => undefined,
    clearSession: () => undefined,
    exclusiveRotation: async <T,>(fn: () => Promise<T>) => fn(),
    accountOrigin: () => "http://oort.test",
    accountBase: () => "http://oort.test",
  },
});

const ask = new URLSearchParams(location.search);
const scene = ask.get("scene") ?? "one";
const tag = (ask.get("locale") ?? "ko-KR") as CatalogLocale;
const SCENES: Record<string, () => FakeKey[]> = {
  empty: () => [],
  two: () => [fakeKey("anthropic"), fakeKey("openai", { linkPosition: 1, last4: "7mTe", statusAtMs: Date.now() })],
  rejected: () => [fakeKey("anthropic", { status: "rejected", statusAtMs: Date.now() }), fakeKey("openai", { linkPosition: 1, last4: "7mTe" })],
  many: () => [
    fakeKey("anthropic", { status: "no_credit" }),
    fakeKey("openai", { linkPosition: 1, last4: "7mTe", status: "unknown", reason: "no_answer" }),
    fakeKey("openrouter", { linkPosition: 2, last4: "Zr8w", keyExpiresAtMs: Date.now() + 3 * 86_400_000 }),
    fakeKey("xai", { linkPosition: 3, last4: "pL2x", status: "unknown", reason: "not_checked", statusAtMs: null }),
    fakeKey("other", { linkPosition: 4, last4: null }),
  ],
};
const server = createKeysServer({
  keys: SCENES[scene]?.(),
  relayEnabled: ask.get("relay") === "1",
  teamModel: "claude-sonnet-5-6",
  mode: scene === "slow" || scene === "broken" ? scene : "operator",
});
window.fetch = server.fetch;

const locale = await createAppLocale(
  { readPreference: () => (tag === "ko-KR" ? tag : "en-US"), writePreference: () => undefined, readDevice: () => ({ languages: [tag], timeZone: "Asia/Seoul" }) },
  // 아직 고를 수 없는 다섯 언어도 글의 길이를 재려고 그 사전을 바로 싣는다.
  { loadCatalog: () => loadMessageCatalog(tag), applyLang: () => undefined }
);
createRoot(document.getElementById("root")!).render(
  <KeysScreen client={new QueryClient({ defaultOptions: { queries: { retry: false } } })} locale={locale} offline={ask.get("offline") === "1"} />
);
