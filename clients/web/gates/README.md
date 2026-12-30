# 웹 실제 엔진 게이트 · 브라우저 시험 안내

이 폴더(`clients/web/gates/`)의 스크립트와 `clients/web/src/`의 Playwright 브라우저 시험은 jsdom이 재지 못하는 **레이아웃 px · 계산된 스타일 · 초점 · 스크롤 · 실제 Canvas/IndexedDB · 실시간 프레임 순서**를 실제 브라우저 엔진(Chromium · WebKit)에서 잰다.

---

## 1. 저장소만으로 도는 묶음 (야간 CI 자동 실행)

`.github/workflows/web-nightly.yml`이 매일 한 번(UTC 20:23 · KST 05:23)과 수동 실행(`workflow_dispatch`)으로 아래 한 명령을 돌린다. PR CI 시간은 늘리지 않는다.

```bash
npm --prefix clients/web run gate:nightly
```

`gate:app-opens`(배포 빌드를 열어 첫 화면이 뜨고 콘솔 오류가 0인지, #8207)만은 웹 PR마다 `npm run test:browser` 안에서도 돈다.

이 명령(`clients/web/scripts/run-web-engine-nightly.mjs`)이 돌리는 대상:
- 빌드 불필요 게이트 1개: `gate:hangul`
- Playwright 브라우저 시험 53파일: `clients/web/src/**/*.{browser,chromium}.test.{ts,tsx}` 가운데 실제 Playwright를 쓰는 47파일(jsdom 전용 `DesktopNotifications.browser.test.tsx` · `DesktopNotificationGroup.browser.test.tsx`와 맥 전용 `composerPaste.browser.test.ts` 제외) + 내부 Playwright `skipIf` 블록을 품은 혼합 시험 6파일(`motion.test.ts`, `skel.test.ts`, `overlayMotion.test.ts`, `panelMotion.test.ts`, `composerExpressionSuggest.test.tsx`, `WelcomeKickoff.product.test.tsx`)
- 표준 `dist/` 빌드 공유 게이트 36개: `gate:shell`, `gate:theme-bundle`, `gate:app-opens`, `gate:ade`, `gate:ailink`, `gate:answer-in-place`, `gate:approvals`, `gate:attachment`, `gate:background-resume`, `gate:boot`, `gate:channel-header`, `gate:composer`, `gate:connection`, `gate:csp`, `gate:csp-deploy`*(도구 조건 아래 참고)*, `gate:display-control`, `gate:expression-jitter`, `gate:fold`, `gate:image-card`, `gate:pin`, `gate:quote`, `gate:refresh-tabs`, `gate:request-card`, `gate:scroll`, `gate:send-follow`, `gate:suggest-fold`, `gate:theme`, `gate:thread-hold`, `gate:borders`, `gate:timeline-still`(`TIMELINE_STILL_SETS=new`), `gate:typing`, `gate:typing-jitter`, `gate:webhook`, `gate:wire`, `gate:work-console`, `gate:work-panel`
- 전용 `--mode` 빌드 게이트 4개: `gate:huddle`, `gate:channel-header-fit` (`huddle-gate`), `gate:my-sessions` (`my-sessions-gate`), `gate:agent-hub` (`agent-hub-gate`)

처음 로컬에서 돌릴 때는 브라우저를 먼저 설치한다.

```bash
npx --prefix clients/web playwright install --with-deps chromium webkit
```

일부 게이트나 엔진만 골라 디버깅할 때는 환경 변수를 넘긴다. `WEB_NIGHTLY_ONLY`는 게이트 이름과 브라우저 시험의 파일 경로(`src/…`)를 받는다.

```bash
WEB_NIGHTLY_ENGINES=chromium WEB_NIGHTLY_ONLY=gate:fold,gate:quote npm --prefix clients/web run gate:nightly
```

리눅스에서만 빨간 것은 그 이름만 클라우드에서 돌린다. 이름을 준 실행은 잡 하나이고 서로 기다리지 않아, 같은 것을 여러 번 나란히 돌려 볼 수 있다.

```bash
gh workflow run web-nightly --ref <가지> -f only=gate:thread-hold
gh workflow run web-nightly --ref <가지> -f only=src/features/timeline/comettoClear.browser.test.ts
```

### 한도
브라우저 시험 한 묶음은 70분, 모두 합쳐 112분(`WEB_NIGHTLY_BUDGET_MS`)이다. 한도를 넘긴 명령은 그것이 띄운 것까지 끄고, 합친 한도 뒤에 남은 게이트는 「시간이 모자라 돌지 못함」(실패)으로 이름을 남긴다. 두 잡으로 나눌 때는 `WEB_NIGHTLY_ONLY=browser-tests`와 `WEB_NIGHTLY_SKIP_BROWSER_TESTS=1`을 쓴다.

### 재지 않음 (종료 코드 3)
게이트는 재지 못한 밤을 스스로 말한다: `gate:timeline-still`은 부하가 문턱(`TIMELINE_STILL_LOAD_MAX`)을 넘거나 알려진 장면을 만들지 못하면 종료 코드 3으로 끝난다. `gate:scroll`은 앱 없이 같은 글을 굴려도 60에 못 미치는 기계에서, `gate:connection`은 누름이 연 연결을 앱이 스스로 연 것과 가르지 못했을 때, WebKit을 오래 띄우는 게이트(`browser-keeper.mjs`)는 같은 장면에서 브라우저가 두 번 꺼졌을 때 그렇다(리눅스에서는 커널이 적은 죽은 자리를 함께 적는다. 되풀이되면 앱이 끄는 것이다: #8126에서는 `filter: none`으로 끝나는 흐림 전환이 합성 스레드를 죽였다. 흐림은 `blur(0)`에서 끝낸다). 러너는 어느 게이트든 3을 「재지 않음」으로 따로 세어 요약에 이름을 남긴다. 통과가 아니고, 야간을 빨갛게 하지도 않는다(하나도 통과하지 못한 밤은 빨강이다). 1과 그 밖의 코드는 실패다.

브라우저 시험은 파일이 엔진 오류(저절로 꺼짐 · 「internal error」)로만 떨어졌을 때 그 파일만 한 번 더 돌리고 요약에 이름을 남긴다. 두 번째는 까닭과 상관없이 그대로 센다(또 떨어지면 실패). 단정 실패와 시간 초과는 다시 돌리지 않는다.

### 격리 목록 (`clients/web/gates/quarantine.json`)
흔들리거나 알려진 미해결 이슈로 야간 레인을 막는 게이트·시험은 `clients/web/gates/quarantine.json`의 `entries`에 `{ "name": "...", "reason": "..." }` 형식으로 적는다. 러너는 격리된 항목을 건너뛰고 요약에 수와 까닭을 남기며, 모르는 이름이 목록에 남아 있으면 실패한다.

### 외부 도구가 함께 필요한 (가) 항목 참고
- **`gate:csp-deploy`**: 라이브 서버 스택은 필요 없지만 저장소의 Caddyfile 3종을 `caddy adapt`로 렌더하기 위해 PATH의 `caddy` 또는 실행 중인 Docker(`caddy:2-alpine`)가 필요하다. GitHub `ubuntu-latest` 러너에는 Docker가 있어 야간 레인에서 바로 돈다. Docker·caddy가 없는 로컬 환경에서는 실패한다(도구 없이 조용히 통과하지 않는다).

---

## 2. 살아 있는 서버 스택이 필요한 검증 (야간 워크플로 제외)

아래 항목은 실제 실행 중인 백엔드(`momo-server` + Postgres + Centrifugo)와 계정 자격 증명이 필요하므로 야간 워크플로에 넣지 않는다. 릴리스 전 수동 검증이나 라이브 연동 점검 때 직접 돌린다.

| 대상 | 언제 돌리나 | 실행 명령 |
|---|---|---|
| `clients/web/gates/gate-scroll.mjs` *(라이브 모드)* | 기본 실행은 스텁으로 야간 레인에 포함된다. 실제 서버 로그인 + 1,000행 스트레스 경로까지 확인할 때만 라이브 모드로 돌린다. | `SCROLL_GATE_BASE=http://127.0.0.1:5173 MOMO_EMAIL=<email> MOMO_PASSWORD=<password> npm --prefix clients/web run gate:scroll` |
| `clients/web/e2e/smoke.mjs` | 라이브 스택에서 로그인 → 채널 선택 → 전송 → 실시간 수신 → 새로고침 복구를 확인할 때 (`preview` 또는 `dev`가 뜬 상태에서 실행). | `MOMO_EMAIL=<email> MOMO_PASSWORD=<password> npm --prefix clients/web run smoke` |
| `clients/web/e2e/connect.mjs` | 라이브 스택 연결 · 온보딩 흐름을 확인할 때. | `MOMO_EMAIL=<email> MOMO_PASSWORD=<password> npm --prefix clients/web run smoke:connect` |
| `clients/web/e2e/dm-agent-admission.mjs` | 라이브 스택에서 DM 에이전트 입장 흐름을 확인할 때. | `node clients/web/e2e/dm-agent-admission.mjs` |

---

## 3. 이 기계 전용 · 비야간 특수 검증 (야간 워크플로 제외)

macOS 네이티브 도구(`xcrun` · AppKit · WKWebView), 전체 Git 이력, 또는 기준 브랜치 빌드 비교가 필요한 항목은 `ubuntu-latest` 야간 워크플로에 넣지 않고 해당 변경 시 로컬에서 직접 돌린다.

| 대상 | 필요한 환경 / 언제 돌리나 | 실행 명령 |
|---|---|---|
| `clients/web/src/features/attachments/composerPaste.browser.test.ts` | **macOS 전용** (`xcrun swiftc` + AppKit/WKWebView + headed Chromium + `DYLD_INSERT_LIBRARIES`). 컴포저 이미지·파일 붙여넣기 규칙을 바꿀 때 맥에서 돌린다. | `npm --prefix clients/web exec -- vitest run src/features/attachments/composerPaste.browser.test.ts` |
| `clients/web/gates/gate-channel-header-fit.mjs` *(WebKit 포함)* | 야간 기본은 게이트 기본 엔진(Chromium)으로 돈다. macOS WKWebView에 가까운 WebKit 기하까지 재야 할 때 맥에서 돌린다. | `HEADER_FIT_ENGINES=chromium,webkit npm --prefix clients/web run gate:channel-header-fit` |
| `clients/web/gates/gate-background-resume.mjs` *(WebKit 포함)* | 야간 기본은 Chromium이다. WebKit 백그라운드 복귀까지 잴 때 돌린다. | `npm --prefix clients/web run build && BACKGROUND_GATE_ENGINE=webkit node clients/web/gates/gate-background-resume.mjs` |
| `clients/web/gates/gate-theme-bundle.mjs` *(메인 증가 비교)* | 야간 레인은 구조 + 지연 청크 40KB 상한만 잰다. 기준 브랜치 대비 메인 청크 증가(≤ 2KB)를 잴 때는 기준 `dist` 경로를 넘긴다. | `BASE_DIST=/path/to/base/clients/web/dist npm --prefix clients/web run gate:theme-bundle` |
| `clients/web/gates/gate-boot-bundle.mjs` | 첫 묶음(로그인)과 채널까지 받는 묶음의 gzip 상한, 따로 받아야 할 화면 · 사전이 다시 들어왔는지(#8029). 화면 · 창을 더하거나 `vite.config.ts` · `app/screens.tsx`를 바꿀 때 돌린다. | `npm --prefix clients/web run gate:boot-bundle` |
| `clients/web/gates/session-compat/roundtrip.py` | **전체 Git 이력 필요**(`git archive 1faf1d77f`로 과거 커밋과 현재 세션 저장소 왕복을 비교; shallow clone 불가). 세션 저장 포맷을 바꿀 때 로컬에서 돌린다. | `python3 clients/web/gates/session-compat/roundtrip.py /tmp` |
| `clients/web/gates/gate-timeline-still.mjs` *(Firefox 포함 전체)* | 야간 레인은 `TIMELINE_STILL_SETS=new` · `TIMELINE_STILL_ENGINES=webkit,chromium`으로 중복 없이 잰다. Firefox 캐시가 있는 로컬에서 3엔진 통합 표를 뽑을 때 돌린다. | `npm --prefix clients/web run gate:timeline-still` |
