# clients/site: oort 내려받기 페이지

팀이 oort 앱을 받는 정적 페이지와 문서예요(주소 `app.oor7.com`, #5562 · 문서 `app.oor7.com/docs`, #5590). 맥 앱을 받으면 같은 창에서 파일 열기, 앱 옮기기, 처음 켜기를 안내해요. 폰에서는 맥으로 주소를 보내요. 첫 방문에는 브라우저 언어를 따르고 기본은 영어예요. 외부 글꼴·스크립트·추적은 없어요.

## 팀 한정 규칙 (M7-S 전)

- 모든 페이지가 `noindex, nofollow`이고, 빌드가 `robots.txt`(`Disallow: /`)를 만들어요.
- 공개 README·저장소 About에는 이 페이지를 걸지 않아요. 공개 출시는 [M7 게이트](../../docs/cicd/03-store-readiness-gate.md)의 스토어 등급(M7-S) 뒤예요.
- 페이지 안에는 푸터 한 줄로만 적어요(팀 페이지, 검색 노출 없음).

## 파일

| 파일 | 하는 일 |
|---|---|
| `values.json` | 바뀌는 값 한 곳: 설치 파일 주소(`DMG_ARM_URL`·`DMG_X64_URL`), `VERSION`, `MIN_MACOS`, `WEB_URL`, `SITE_HOST`(hreflang 절대 주소와 폰에서 보내는 주소와 코메토 카드) |
| `i18n/<lang>.json` | 설치와 만들기 문구. en·ko·ja·zh-Hans·zh-Hant·es·fr, 모든 언어의 키가 같아야 해요. 문서 틀도 몇 개를 같이 써요 |
| `src/index.html` | 첫 장의 틀. `{{t.키}}`는 문구, `{{v.키}}`는 값 |
| `src/home.css` · `src/home.js` | 첫 장과 코메토의 움직임, 앱 화면 세 장 |
| `assets/guide.css` · `assets/dmg.svg` | 설치 안내를 열 때 받는 스타일과 옮기기 그림 |
| `src/flat.css` | 스크립트를 끄면 두 칩의 링크와 두 설치 글을 펼쳐 보여요 |
| `src/prefs.html` · `src/word.svg` | 언어·밝기 메뉴와 oort 글자 |
| `src/make.html` · `src/make.css` · `src/make.js` | 기기에서 코메토 PNG와 카드를 만들어요. 빌드할 때 시안과 같은 프레임 다섯 장을 `clients/mobile/src/design/brand/cometto-motion/`에서 복사해요 |
| `src/site.js` | 칩 고르기·복사·언어 메뉴와 기억(첫 장과 문서가 함께 써요) |
| `assets/` | 앱 화면(`app-{ko,en}-{work,turn,done}-{light,dark}.webp`, 크기와 자리는 `app-shots.json`), 하늘(`sky-{ring,moon}-{light,dark}.webp`), 코메토, 아이콘 |
| `docs/{ko,en}/*.md` | 문서 일곱 쪽(아래 「문서」). 쪽 이름과 순서는 `build.py`의 `DOCS_PAGES` |
| `docs/strings.json` | 문서 틀의 문구(ko·en, 두 언어의 키가 같아야 해요) |
| `src/docs.html` · `src/site.css` · `src/docs.css` | 문서 틀과 모양 |
| `scripts/fixtures/md-unknown.json` | 「모르는 마크다운이면 빌드 실패」 시험 재료(`check.mjs` docs 칸) |
| `build.py` | 표준 라이브러리만 쓰는 빌드 |
| `scripts/capture-app.mjs` | 앱 화면 다시 찍기 |
| `scripts/readme-assets.mjs` | `scripts/shipping.html`의 배송 장면을 8.4초 애니메이션과 완료 그림으로 만들어요 |
| `scripts/check.mjs` | 숫자로 확인하기 |

## 빌드와 미리 보기

```sh
python3 clients/site/build.py                     # -> clients/site/dist/ (커밋하지 않아요)
cd clients/site/dist && python3 -m http.server 21410 --bind 127.0.0.1
```

결과 폴더에는 `/`(영어, 첫 방문이면 브라우저 언어로 옮김), `/<lang>/`, `/make/`, `/<lang>/make/`, `/docs/`(영어 개요, 고른 언어·브라우저 언어가 한국어면 `/docs/ko/`로 옮김), `/docs/{ko,en}/<쪽>/`, `assets/`, `robots.txt`가 들어가요. 빌드는 어느 폴더에서 돌려도 이 스크립트 위치를 기준으로 `clients/site/dist/`에 써요(Python 3.9 이상, 표준 라이브러리만). `dist/`는 저장소 루트 `.gitignore`가 이미 빼요.

빌드는 다음이면 실패해요: 어느 언어에 키가 빠졌거나 남음, 빈 값, 줄표(U+2014·U+2013), 일본어·중국어 밖이나 속성·`<title>`에 들어가는 키에 쓴 구절 힌트 `|`, 채우지 못한 `{{자리}}`, `values.json` 값 빠짐, 결과 폴더에 없는 파일을 가리키는 링크, 그리고 아래 「문서」의 규칙을 어긴 문서.

## 확인

```sh
node clients/site/scripts/check.mjs --static   # 빌드, 키, 링크, 설치 원문, 문법, 크기
node clients/site/scripts/readme-assets.mjs   # 영어와 한국어, 밝게와 어둡게, 움직임과 멈춤
node clients/site/scripts/check.mjs           # 빌드하고 임시 포트에서 검사한 뒤 닫아요
```

브라우저는 `clients/web`의 Playwright와 Chromium·WebKit을 써요. 그림은 `img2webp`가 있으면 쓰고 없으면 기존 Python Pillow를 써요. `--static`은 굽기 전 정지 그림을 따로 알려 줘요. 전체 확인은 여덟 장이 있어야 해요.

`ONLY=chip,lang`처럼 일부만 고를 수 있어요. `SITE_URL`을 주면 그 주소를 확인하고, `SHOTS_DIR`을 주면 캡처를 남겨요. 일곱 언어와 두 밝기, 폭 320~1728에서 넘침·글자 대비 4.5·누르는 자리 44·외부 요청·첫 화면과 만들기를 봐요. 칩별 받기 요청은 시험 파일로 응답해요. 세 단계와 앱 열기 주소, 스크립트 꺼짐, 동작 줄이기, 복사, PNG 크기와 모서리도 확인해요.

## 문서 (`/docs`, #5590)

쪽은 ko·en 두 언어 × 일곱(`overview`·`concepts`·`quickstart`·`agents`·`coding-tools`·`webhooks`·`security`)이고, 파일은 `docs/<lang>/<쪽>.md`예요. 개요는 `/docs/<lang>/`, 나머지는 `/docs/<lang>/<쪽>/`에 나가요. 첫 화면 아래의 「문서」는 ko 페이지에서 `/docs/ko/`, 다른 언어 페이지에서 `/docs/en/`으로 가요(문서는 ko·en만 있어요). 문서 안 링크는 모두 `/`로 시작해요(`app.oor7.com/docs`처럼 끝 `/` 없이 열려도 맞게).

맨 위 머리 칸은 다섯 줄이 모두 있어야 해요.

```
---
title: 에이전트 연결
description: 에이전트를 oort 멤버로 붙이는 다섯 가지 방식과, 아직 만들지 않은 것을 정리했어요.
status: partial
checked: 2026-11-09
sources:
- server-rust/bins/momo-agent-worker/src/provider.rs
---
```

- `description`: 160자 이하. 쪽 맨 위 요약과 meta description에 나가요.
- `status`: `done`(됨) · `partial`(부분) · `planned`(계획).
- `checked`: 확인한 날짜(`YYYY-MM-DD`). UTC 오늘 + 하루보다 뒤면 실패해요(Vercel 은 UTC 로 빌드하고, 한국 새벽에 쓴 오늘 날짜는 UTC 로 하루 뒤라서예요).
- `sources`: 저장소 루트 기준 경로를 한 줄에 하나씩. 저장소에 있어야 하고, 줄 번호나 `#`은 붙이지 않아요.

본문은 이 문법만 알아요. 나머지는 모두 「파일:줄」과 함께 빌드가 실패해요(`build.py` 머리말에 같은 목록).

| 쓰는 것 | 모양 |
|---|---|
| 제목 | `## 글자`, `### 글자`. 끝에 `{done}`·`{partial}`·`{planned}`를 붙이면 그 부분의 상태 표지 |
| 문단 | 빈 줄로 나눠요. 한 문단은 한 줄로 쓰기를 권해요 |
| 목록 | `- 항목` 또는 `1. 항목`(1부터 차례로). 한 단계, 한 항목은 한 줄 |
| 코드 | `` `글자` ``, 세 백틱 블록(언어는 영문 소문자 한 낱말이나 비움) |
| 링크 | `[글자](https://…)`, `[글자](/docs/<같은 언어>/<쪽>/#제목id)`, `[글자](/<언어>/)` |
| 표 | 머리 줄, 칸마다 대시 셋 이상인 나눔 줄, 내용 줄. 칸 수가 같아야 하고 칸 전체가 `{done}` 같은 상태면 표지 |

모르는 문법의 예: 인용 `>`, 강조 `*`·`_`, 취소선 `~`, HTML, 그림, 각주·참조 링크, `#` 하나나 `####` 이상 제목, 들여쓰기·중첩 목록, `---`·`===` 줄, 백슬래시 이스케이프, `&이름;`, 줄 끝 빈칸·탭, 표 밖 세로 막대, 제목 끝·표 칸 밖 중괄호, 체크 상자. 이름·경로·자리 표시는 코드로 써요.

빌드는 이것도 막아요: 쪽이 언어마다 일곱 개가 아님, ko·en의 `status`·`checked`·`sources`가 다름, 제목 옆 상태의 순서가 ko·en에서 다름, 페이지 `status`가 `done`인데 제목 옆에 `partial`·`planned`가 있음(부분을 됨으로 부풀리지 않게), 다른 언어 문서로 가는 링크, 없는 쪽이나 없는 제목 id를 가리키는 링크.

문서를 고치면: 빌드 → 미리 보기 → `SITE_URL=… ONLY=docs node clients/site/scripts/check.mjs`(14쪽 × 320·390·768·1280 넘침·표 칸 넘침, 배지·출처·확인 날짜, 깨진 내부 링크·14쪽 모두 닿음, 옆 목록·언어 바꾸기·noindex·셰이더 없음, 밝게·어둡게 바탕과 표지 대비, 머리 「문서」, `/docs/` 언어 고르기, 모르는 마크다운 26가지 RED + 대조 GREEN). `SHOTS_DIR`을 주면 ko·en 개요·에이전트 연결·코딩 도구에서 쓰기 × 1280·390 × 밝게·어둡게 그림을 남겨요. 코드 블록의 가로 스크롤은 막지 않고 기록만 해요.

출처 경로가 저장소에서 사라지면 빌드가 실패해요. 그 쪽의 사실을 다시 확인하고 출처와 `checked`를 함께 고쳐요.

## 하늘

앱의 별먼지 고리와 위성은 `clients/web/src/assets/brand/entry/`에서 가져왔어요. 배경과 위성은 현재 밝기에 맞는 그림만 받아요. 움직임을 줄이거나 스크립트를 끄면 멈춰요. 앱 화면은 스크롤로 닿을 때 받아요.

## 첫 문구 바꾸기

- 문구는 `i18n/<lang>.json`의 `hero_title`·`hero_end`(첫 화면), `land_title`(앱 화면 위), `own_title`·`own_body`(직접 설치)예요. 7개 언어를 함께 바꿔요(빌드가 키를 맞춰 봐요). 줄표는 쓰지 않아요.
- 제목은 짧게 써요. 첫 화면 제목은 가로의 3분의 1 칸에 서고, 폰에서는 받기와 함께 첫 화면 안에 들어야 해요(`check.mjs`가 막아요).
- 링크 미리 보기에 나가는 `meta_description`은 150자 이하이고 oort와 Mac이 들어가요. 탭 제목 `meta_title`은 7개 언어 모두 `oort` 그대로예요(owner 11-09).
- 일본어와 중국어 제목에는 구절 힌트 `|`를 넣어요. 한국어에서 한 덩어리로 둘 낱말 사이는 `\u00a0`이에요.
- 되는 것만 말해요. 아직 꺼진 기능과 나가지 않은 앱을 되는 것처럼 쓰지 않아요.

## 값 바꾸기

새 판을 올리면 `values.json`의 `DMG_*_URL`·`VERSION`만 고치고 다시 빌드해요. 설치된 앱의 업데이트 주소(`momo-alpha` Pages의 `update-*.json`)는 이 페이지와 따로예요.

## 언어 더하기

1. `i18n/<code>.json`을 다른 언어와 같은 키로 만들어요(빌드가 키를 맞춰 봐요).
2. `build.py`의 `LANGS`와 `root_redirect`(브라우저 언어 고르기), `scripts/check.mjs`의 `LANGS`에 코드를 더해요.
3. 앱이 그 언어를 지원하기 전까지는 영어 앱 화면과 꼬리의 `app_lang_note` 한 줄이 붙어요.
4. 일본어처럼 사파리(WebKit)가 구절을 모르는 언어는 긴 본문 문구의 구절 사이에 `|`를 넣어요. 빌드가 `<wbr>`로 바꾸고 CSS `word-break: keep-all`이 그 자리에서만 줄을 바꿔요(`build.py`의 `PHRASE_LANGS`, 중국어는 제목에만). 빈칸 뒤에 조사가 오면 `\u00a0`(줄 안 바꾸는 빈칸)으로 써요.

## 앱 화면 다시 찍기

```sh
npm ci && npm --prefix clients/web ci && npm --prefix clients/web run build
CAPTURE_PORT=21401 node clients/site/scripts/capture-app.mjs
```

이 두 줄로 설치 페이지의 앱 화면을 갱신해요. README의 배송 장면은 위의 그림 명령으로 따로 만들어요. 지금의 웹 클라이언트를 가상 인물(이도현·최민수·박서연, 「달무리 스튜디오」)로 찍고, 백엔드 없이 `/v1`을 고정 응답으로 채워요. 시계도 고정이라 다시 찍어도 시각이 같아요. 카드가 서지 않거나 화면 오류가 나면 실패해요. 실제 이름·대화·서버 주소는 넣지 않아요. 장면은 지금 되는 것만 그려요. 까닭은 `capture-app.mjs` 머리말에 있어요.

## 배포

Vercel 프로젝트 oort가 저장소를 따라 빌드해요: 저장소 루트에서 `python3 clients/site/build.py`를 돌리고 `clients/site/dist`를 올려요(설치 명령·프레임워크 없음, `clients/site/`가 바뀐 커밋만). PR마다 미리 보기 주소가 생기고(팀 로그인 필요), 실제 주소 `app.oor7.com` 반영은 planner가 해요. 저장소에 `vercel.json`은 두지 않아요(설정은 Vercel 쪽). 워커는 배포·도메인을 건드리지 않아요.
