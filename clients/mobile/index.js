/**
 * @format
 *
 * Entry point. The order of these three imports is load-bearing and is asserted
 * by `__tests__/bootOrder.test.ts` — please read before rearranging.
 *
 * 1. `./src/boot/polyfills`
 *    Installs `react-native-url-polyfill`, which REPLACES the global `URL` and
 *    `URLSearchParams`. React Native's built-in `URL` is a regex wrapper, not a
 *    WHATWG implementation, and it cannot parse a custom scheme: spike #837
 *    gate 2 measured the same 19 cases at 0/19 on the built-in and 19/19 on the
 *    polyfill. `@momo/core` calls `new URL(...)` in `lib/serverUrl.ts`,
 *    `features/auth/deepLink.ts` and `features/timeline/artifacts.ts`, so every
 *    one of those is wrong until this import has run. It must be FIRST: a
 *    module that captured `URL` at import time would keep the broken one.
 *
 * 2. `./src/boot/coreHost`
 *    Installs the platform implementations the core asks for (server base,
 *    session tokens). Before this runs the core answers from its inert default,
 *    which is "" and "no session" — correct for a unit test, wrong for a render.
 *    Web does the same thing in the same position (`main.tsx` imports
 *    `coreHost.ts` first); this is that file's RN sibling.
 *
 * 3. `./App`
 *    Only now, because it imports core modules transitively.
 */
import './src/boot/polyfills';
import './src/boot/coreHost';

import {AppRegistry} from 'react-native';
import App from './App';
import {name as appName} from './app.json';
import {installForegroundNotificationHandler} from './src/push/foregroundPresentation';

/**
 * 시험 도구가 켠 디버그 실행이면 LogBox 알림을 끈다 (#5531). 실행 인자(`-momoAutomation`·`-momoMeasure`·
 * `-momoSessionGate`)가 없으면, 그리고 출시 빌드면 아무것도 하지 않는다(읽는 곳·이유는 `measure/automation.ts`).
 * 띠(「Open debugger to view warnings.」)가 서지 않으면 Maestro 탭이 독립 실행 DevTools 앱을 띄울 일이 없다.
 * 모듈 평가 시점, 루트를 등록하기 전에 부른다 — 첫 경고보다 앞이다.
 *
 * `if (__DEV__)` 안에서 `require` 한다 (#6348): 출시 번들(`dev: false`)에서는 Metro 의 상수 접기가
 * 의존성 수집 전에 이 블록을 지워 `measure/`·`gate/` 모듈이 출시 번들에 들어가지 않는다.
 */
if (__DEV__) {
  require('./measure/automation').silenceLogBoxForAutomation();
}

/**
 * 앱이 앞에 떠 있는 동안 온 푸시를 어떻게 보일지 (#4310). 처리기가 없으면 iOS 는 그 푸시를 배너도
 * 목록도 소리도 없이 버린다. 그래서 JS 가 도는 **가장 이른 자리**에서 건다: 이 모듈 평가 시점이라
 * React 트리가 서기도 전이고 첫 렌더·`useEffect` 를 기다리지 않는다. `AppRegistry.registerComponent`
 * 보다 앞이어야 하고, 아래 루트 바꿔치기(하네스)와 무관하게 걸린다. 이 앱에서 처리기를 거는 곳은
 * 이 한 줄뿐이다 — `setNotificationHandler` 는 부를 때마다 앞의 처리기를 갈아 끼운다
 * (`src/push/foregroundPresentation.ts` 머리말, 위치는 `foregroundPresentation.test.tsx` 가 잰다).
 */
installForegroundNotificationHandler();

/**
 * Normally `App`. With the launch argument `-momoMeasure YES`, and only in a dev
 * build, the measurement harness takes the root instead (see `measure/`). With
 * `-momoSessionGate <step>` the session-restore gate takes it (see `gate/`),
 * which is how `npm run gate:session` reaches the real keychain — the one path
 * no unit test can travel.
 *
 * The swap lives here rather than inside `App` so a normal launch never even
 * evaluates a harness, and the dev-only `require('./devRoot')` stays inside
 * `if (__DEV__)` so Metro drops the entire harness tree from release bundles
 * (`dev: false`) before dependency collection (#6348).
 */
AppRegistry.registerComponent(appName, () => {
  if (__DEV__) {
    return require('./devRoot').resolveDevRoot(App);
  }
  return App;
});
