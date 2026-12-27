// FIRST, and before anything that can issue a request: this side-effect import
// gives @momo/core its platform answers (server base, session tokens). See
// src/lib/coreHost.ts.
import "@/lib/coreHost";
import { appLocaleReady } from "@/i18n/boot";
import { LocaleGate } from "@/i18n/LocaleGate";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import ReactDOM from "react-dom/client";
import { AccountQueryProvider } from "@/app/AccountQueryProvider";
import { App } from "@/app/App";
import { AppShell } from "@/app/screens";
import { WaitLayer } from "@/app/WaitLayer";
import { startHeldInvite } from "@/features/auth/heldInvite";
import { GetAppHost } from "@/features/getApp/GetAppHost";
import { osNotifier } from "@/features/notifications/osNotifier";
import { PwaBanner } from "@/features/pwa/PwaBanner";
import { ThemeTryOnBar } from "@/features/settings/appearance/ThemeTryOnBar";
import { startPwa } from "@/features/pwa/store";
import { listenForWorkHostLedger } from "@/lib/tauri";
import { hasAnyPersistedSession, initSessionStore, workHostLedgerSnapshot } from "@/lib/session";
import { startExpressionDiskBoot } from "@/features/expressions/disk/boot";
import { releaseAfter, SESSION_HYDRATE_BUDGET_MS } from "@/app/boot";
import { trackViewportHeight } from "@/app/viewportHeight";
import { initClassicScrollbars } from "@/design/classicScrollbars";
import { initFocusModality } from "@/design/focusModality";
import { initTheme } from "@/design/theme";
import { initButtonShape } from "@/design/buttonShape";
import { initComettoScheme } from "@/design/brand/initComettoScheme";
import { startDerivedTheme } from "@/design/themes/applyDerived";
import { installDesktopDropGuard } from "@/lib/desktopDropGuard";
import { installDesktopFullscreenMark } from "@/lib/desktopFullscreen";
import { installDesktopEffects } from "@/features/settings/appearance/desktopEffects";
import { IS_TAURI } from "@/lib/env";
import "@/design/tokens.css";
import "@/features/expressions/expressions.css";
import "@/features/expressions/expressionSet.css";
import "@/features/appIcon/appIconMake.css";

// 셸 높이의 근거 (goal B9). 첫 렌더보다 먼저 켠다: 로그인 화면도 셸 밖의 표면이라
// 같은 높이를 쓰고, 컴포저가 있는 첫 프레임이 이미 맞아 있어야 한다. 해제 함수는
// 쓰지 않는다 — 이 구독은 문서와 수명이 같다.
trackViewportHeight();

// 저장된 테마 (U2). 여기는 **두 번째** 적용이다: 첫 페인트 전에 스탬프를 붙이는
// 것은 index.html의 theme-boot.js이고, 번들은 defer이므로 그 자리를 대신할 수
// 없다. 이 줄이 지키는 것은 그 스크립트가 오지 못한 경우(오프라인 콜드 스타트)와
// 모듈이 가진 선택이 문서와 어긋나지 않는다는 사실이다.
initTheme();
// 코메토 그림의 밝은 판 · 어두운 판을 지금 테마에 잇는다(#8179).
initComettoScheme();
// 이 기기의 단추 모양(C10-16). 외양 레코드와 따로 저장되고, 고르지 않았으면 아무것도 찍지 않는다.
initButtonShape();
// 카탈로그·사용자 테마는 정적 CSS가 없어 변수를 루트에 꽂아야 서고, 그 길은 저장소 구독이다(AP-1b #4188).
// 엔진은 지연 로드라 첫 페인트는 부트 캐시가 맡는다(`public/theme-boot.js`).
startDerivedTheme();
initFocusModality(document);
// 자리를 차지하는 굵은 스크롤바가 서는 환경인지 재어 표지를 찍는다(#8119).
initClassicScrollbars();

// 데스크탑 셸만 (#2671). 셸이 끌기를 WebKit에 넘기므로(`dragDropEnabled: false`),
// 받는 곳 없이 놓인 파일·링크가 창을 그 파일·주소로 옮기지 않게 여기서 삼킨다.
// 브라우저 탭은 건드리지 않는다. 자세한 까닭은 lib/desktopDropGuard.ts.
if (IS_TAURI) installDesktopDropGuard(window);

// 데스크탑 셸만 (#4591). 전체 화면이면 신호등이 창에서 사라지므로, 상단 줄이 그 자리로 비워 둔 인셋을
// CSS가 접도록 루트에 표지를 찍는다. 브라우저 탭에는 설치하지 않는다(lib/desktopFullscreen.ts).
if (IS_TAURI) installDesktopFullscreenMark();

// 데스크탑 유리 배경 (AP-3 #4190). 켜 둔 사람의 창에 네이티브 블러를 깔고 그 **뒤에** `data-glass`를 찍는다.
// 첫 프레임은 불투명이고(웹뷰가 뜬 뒤에야 셸에 부를 수 있다) 몇 ms 뒤에 유리로 바뀐다. 꺼 둔 사람에게는
// 아무 일도 하지 않는다.
if (IS_TAURI) installDesktopEffects();

// StrictMode is intentionally OFF: its dev-only double-invocation would
// double-subscribe the Centrifugo rail and make the realtime/resume demo
// non-deterministic to observe. (Effects are idempotent regardless.)
//
// 셸 위의 한 줄 (goal B10). PwaBanner가 App 바깥에 있는 이유는 그 줄이 어느 화면
// 에도 속하지 않기 때문이다: 연결 화면에서도, 로그인한 뒤에도 같은 사실("홈
// 화면에 추가할 수 있다", "새 버전이 준비됐다")을 말한다. 라우터 안에 두면 화면
// 마다 같은 줄을 다시 붙여야 하고, 그중 하나는 빠진다.
//
// 세로 상자가 두 겹인 것은 셸의 높이 계약(MOMO-610) 때문이다. 배너는 자기 높이를
// 가져가고 앱은 **남은 높이**를 받아야 하며, 문서 자체는 절대 스크롤되지 않는다.
// `min-h-0`이 그 두 번째 문장을 지킨다: 없으면 자식의 내용 높이가 바닥이 되어
// 창보다 큰 문서가 만들어지고, 사이드바가 화면 밖으로 밀려난다. 배너가 아무것도
// 그리지 않는 평소(데스크탑, 이미 설치, 이미 본 사람)에는 앱이 예전과 똑같이
// 창 전체를 받는다.
function render(locale: AppLocale) {
  osNotifier(locale.service.formatMessage);
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <LocaleProvider locale={locale}>
      <LocaleGate locale={locale}>
        <AccountQueryProvider>
          <div className="flex h-full min-h-0 flex-col">
            <ThemeTryOnBar />
            <PwaBanner />
            <div className="min-h-0 flex-1 overflow-y-auto">
              <App />
            </div>
          </div>
        </AccountQueryProvider>
        {/* 첫 로딩의 코메토(#8097). 앱이 선 뒤에도 0.3초 물러나므로 앱 바깥에 선다. */}
        <WaitLayer />
        <GetAppHost />
      </LocaleGate>
    </LocaleProvider>
  );
}

// 주소로 온 초대는 첫 그림 앞에서 꺼내 이 탭이 들고, 주소에서는 지운다(ADR-0243 D9). 라우터보다 먼저 듣는다.
startHeldInvite();

// 첫 프레임보다 먼저 (goal B10). 여기서 하는 일은 리스너를 거는 것뿐이고,
// 서비스 워커 등록은 store.ts가 load 이후로 미룬다. 그래서 렌더와 경쟁하지
// 않으면서, 아주 이른 프레임에 올 수 있는 beforeinstallprompt를 놓치지 않는다.
startPwa();

// 이모티콘 그림의 기기 캐시 시작 청소 (ADR-0218 §14 M2.5): 세션을 복원하기 **전에** 시작한다. 수명이 지난 항목을 지우고, 세션 저장소가 자리를 잡은 뒤 저장된 자격이
// 없으면 모든 보관 칸을 지운다(로그아웃을 거치지 않은 종료가 남긴 것). 첫 페인트를 기다리게 하지 않는다.
void listenForWorkHostLedger(workHostLedgerSnapshot).catch(() => {});
void startExpressionDiskBoot({ ready: initSessionStore(), hasCredentials: hasAnyPersistedSession });

// 저장된 로그인이 있으면 곧 셸이 선다: 세션을 되살리는 요청과 나란히 셸을 받기 시작한다(#8029).
void initSessionStore().then(() => {
  if (hasAnyPersistedSession()) void AppShell.preload();
});

// Settle session storage before the first render (ADR-0133 P2, MOMO-603) — but
// only for as long as that is free. In the desktop shell the refresh token comes
// from the OS keychain, which is async; in a browser this resolves on the first
// microtask because localStorage was already read at import.
//
// DESK-1: this used to be an UNBOUNDED await, and it is the first of the two
// gates that made the packaged app sit on a loading state for ~30 seconds. Until
// it settled the window was blank — not even the skeleton — and macOS answers a
// keychain item written by a differently-signed build with a password DIALOG
// rather than an error, so "settles quickly" was never guaranteed.
//
// Bounding it no longer costs the resume it was protecting: `hasPersistedSession()`
// is now SUBSCRIBED in app/session.tsx rather than sampled once, so a keychain
// that answers after the first paint still resumes the session. The budget only
// decides who owns the screen while nobody knows the answer yet, and the connect
// screen is a better answer than a blank window.
void Promise.all([
  appLocaleReady,
  releaseAfter(initSessionStore(), SESSION_HYDRATE_BUDGET_MS),
]).then(([locale]) => render(locale));
