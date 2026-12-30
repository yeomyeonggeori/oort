import React from 'react';
import {sessionGateLaunch} from './gate/root';
import {measureMode} from './measure/root';

/**
 * 개발 빌드 전용 루트 선택기 (#6348).
 *
 * `index.js` 의 `if (__DEV__)` 블록 안에서만 `require` 된다. 출시 번들(`dev: false`)에서는
 * Metro 의 상수 접기(`inlinePlugin` → `constantFoldingPlugin`)가 의존성 수집 전에 이 호출을
 * 지우므로, 이 파일과 `measure/` · `gate/` 전체가 출시 번들 그래프에 들어가지 않는다.
 *
 * 평소 개발 실행(인자 없음)에서는 하네스 모듈을 평가하지 않고 그대로 `App` 을 돌려준다.
 * `-momoSessionGate` · `-momoMeasure` 실행 인자가 있을 때만 해당 하네스를 `require` 한다.
 */
export function resolveDevRoot(
  App: React.ComponentType,
): React.ComponentType {
  if (!__DEV__) {
    return App;
  }
  if (sessionGateLaunch() !== null) {
    (require('./src/boot/launchSky') as typeof import('./src/boot/launchSky')).launchSky.dismiss();
    return (require('./gate/harness') as typeof import('./gate/harness')).default;
  }
  const mode = measureMode();
  if (mode === null) {
    return App;
  }
  // 켤 때의 밤하늘을 걷어 줄 이가 없는 화면이다(#8097). 켜는 장면을 찍는 화면만 하늘을 둔다.
  if (mode.kind !== 'surface' || !mode.name.startsWith('cometto-wait-boot')) {
    (require('./src/boot/launchSky') as typeof import('./src/boot/launchSky')).launchSky.dismiss();
  }
  if (mode.kind === 'measure') {
    return (require('./measure/harness') as typeof import('./measure/harness'))
      .default;
  }
  if (mode.kind === 'states') {
    return (require('./measure/states') as typeof import('./measure/states'))
      .default;
  }
  // A named surface (goal RN-C5): the action sheet, the editor, the delete
  // confirmation, or one of search's four states. `measure/surfaces.tsx` hands
  // the SHIPPING component that state directly, because none of them can be
  // reached by a script on a simulator.
  const Surfaces = (
    require('./measure/surfaces') as typeof import('./measure/surfaces')
  ).default;
  return function SurfaceRoot(): React.JSX.Element {
    // 스킴도 인자에서 온다 (U2). 하네스가 스스로 고르면 라이트 판 사진은
    // 시뮬레이터의 시스템 설정에 매이고, 그 설정은 캡처 스크립트 밖에 있다.
    return React.createElement(Surfaces, {
      name: mode.name,
      scheme: mode.scheme,
    });
  };
}
