import { useState } from "react";
import { createRoot } from "react-dom/client";
import { EllipsisVertical, Pin, Users } from "lucide-react";
import { Tooltip } from "@/design/ui/tooltip";
import { channelHeaderControlClass } from "@/features/chat/channelHeaderControl";
import { HuddleHeaderControl } from "@/features/huddles/HuddleHeaderControl";
import type { HuddleController } from "@/features/huddles/useHuddle";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale } from "@/i18n/localeStore";
import "@/lib/coreHost";
import "@/design/tokens.css";

// 허들 머리 단추가 다시 읽는 동안(느린 응답) 같은 자리 · 같은 모양을 지키고
// 가리킴 · 눌림 표시를 끄며 툴팁 · 낭독으로 「허들 다시 확인 중」 까닭을 전하는지
// 실제 브라우저(WebKit · Chromium)에서 재고 그림으로 확인하는 하네스(#6545).
// 시험은 `clients/web/src/features/huddles/HuddleHeaderRefreshing.browser.test.ts`다.

// eslint-disable-next-line react-refresh/only-export-components -- 독립 브라우저 시험의 마운트 함수와 같은 파일에서만 쓰는 화면이에요.
function Harness({ initialRefreshing }: { initialRefreshing: boolean }) {
  const [refreshing, setRefreshing] = useState(initialRefreshing);
  const [clicks, setClicks] = useState(0);

  const huddle: HuddleController = {
    status: "ready",
    refreshing,
    active: null,
    joined: false,
    muted: false,
    busy: null,
    notice: null,
    microphoneDeviceId: "",
    microphoneGainPercent: 100,
    retry: () => {},
    startOrJoin: async () => {
      setClicks((count) => count + 1);
    },
    leave: async () => {},
    toggleMicrophone: async () => {},
    setMicrophoneDevice: async () => {},
    setMicrophoneGain: () => {},
  };

  return (
    <div className="min-h-screen bg-surface p-6 text-ink">
      <header
        data-testid="channel-header"
        className="channel-head flex min-w-0 flex-wrap items-center gap-2 rounded-lg bg-surface px-4 py-row shadow-sm"
      >
        <div className="channel-head-main flex min-w-0 items-center gap-2">
          <div className="channel-head-body min-w-0">
            <h1 className="channel-head-title min-w-0 truncate text-heading font-bold text-ink">
              # 제품-웹
            </h1>
          </div>
        </div>
        <div
          data-testid="channel-header-controls"
          className="channel-head-tools flex min-w-0 flex-wrap items-center gap-1"
        >
          <Tooltip label="고정한 메시지" side="bottom">
            <button
              type="button"
              data-testid="neighbor-pin"
              aria-label="고정한 메시지"
              className={channelHeaderControlClass()}
            >
              <Pin aria-hidden="true" className="size-4" />
            </button>
          </Tooltip>
          <Tooltip label="채널 멤버 6명" side="bottom">
            <button
              type="button"
              data-testid="neighbor-members"
              aria-label="채널 멤버 6명"
              className={channelHeaderControlClass({ wide: true })}
            >
              <Users aria-hidden="true" className="size-4" />
              <span>6</span>
            </button>
          </Tooltip>
          <div className="flex shrink-0 items-center gap-1">
            <HuddleHeaderControl huddle={huddle} offline={false} />
            <Tooltip label="채널 메뉴" side="bottom" align="end">
              <button
                type="button"
                data-testid="neighbor-menu"
                aria-label="채널 메뉴"
                className={channelHeaderControlClass()}
              >
                <EllipsisVertical aria-hidden="true" className="size-4" />
              </button>
            </Tooltip>
          </div>
        </div>
      </header>
      <div className="mt-16 flex items-center gap-3 text-meta text-ink-muted">
        <button
          type="button"
          data-testid="toggle-refreshing"
          onClick={() => setRefreshing((prev) => !prev)}
          className="rounded-sm border border-line px-2 py-1 text-ink"
        >
          {refreshing ? "refreshing=true" : "refreshing=false"}
        </button>
        <span data-testid="start-clicks">{clicks}</span>
      </div>
    </div>
  );
}

export async function mountHuddleHeaderRefreshingHarness() {
  const params = new URLSearchParams(window.location.search);
  const lang = params.get("lang") === "en-US" ? "en-US" : "ko-KR";
  const scheme = params.get("scheme");
  const initialRefreshing = params.get("refreshing") === "1";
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
    { applyLang: () => {} }
  );
  createRoot(document.getElementById("root")!).render(
    <LocaleProvider locale={locale}>
      <Harness initialRefreshing={initialRefreshing} />
    </LocaleProvider>
  );
}
