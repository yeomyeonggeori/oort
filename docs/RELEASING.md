# 서버/이미지 릴리스 (RELEASING.md)

> **이 문서 하나로 서버 이미지 릴리스를 완주한다.** 범위는 `v0.x` 태그 +
> GitHub Release + GHCR 불변 digest 표 + `releases/latest.json` +
> `docs/SELF_HOST.md` 문면이다.
> 데스크탑 Tauri next 채널은 **다른 절차**다 — [§데스크탑 next 채널과의 경계](#데스크탑-next-채널과의-경계).
> 공개 데스크탑 설치 파일(dmg)은 서버 `v0.x` Release 의 **자산**으로 붙인다 —
> [§데스크탑 dmg 공개 릴리스](#데스크탑-dmg-공개-릴리스). 실공증·실업로드는
> 오케스트레이터다.
>
> 태그 push와 GitHub Release 생성은 오케스트레이터가 집행한다. 이 문서는 그
> 절차의 정본이지, 워커에게 원격 쓰기를 허가하지 않는다.

근거 원장: 핸드오프 패킷
[`docs/planning/handoffs/2026-08-21-launch-hygiene-wave-packet.md`](planning/handoffs/2026-08-21-launch-hygiene-wave-packet.md)
§G1 · GitHub 이슈 #1628. 발행 digest 실값·빌드 커밋·실측은 그 패킷만 인용한다.

---

## 한 줄 순서

**승격 → 프리퍼블리시(`gate:csp-deploy`) → 발행(dispatch · owner 승인) →
digest 수거 → 태그(빌드 커밋에) → Release(digest 표) → 매니페스트 생성·커밋 →
SELF_HOST 문면 확인 → 서버 교체([relay 먼저](#8-서버-교체-relay-먼저)).**

릴리스는 **main 기준**이다. 태그는 승격 커밋에 앉힌다 — track 브랜치 HEAD가
아니다.

팀 서버의 공동 Hermes(`infra/hermes/lockgate.py`·`config.yaml`·`infra/railway/railway.json`의
hermes `startCommand`)가 이 릴리스에서 바뀌었다면 이미지 발행과 **별개로** [§Hermes 단계](#hermes-단계-팀-서버-공동-hermes)를
같은 배포 안에서 한다. 이미지 digest를 올려도 Hermes 서비스의 설정·게이트는 저절로 바뀌지 않는다.

---

## 1. 승격

발행 workflow는 `refs/heads/main` 만 받는다
(`.github/workflows/publish-images.yml`). 이미지가 가리킬 커밋이 아직
`track/engine` 에만 있으면, 성재 승인 범위의 묶음 승격([`docs/TRACKS.md`](TRACKS.md) §3)으로
`track/engine` → `main` 승격부터 한다. 워커가 main에 직접 push하지
않는다.

첫 공개 발행의 빌드 커밋은 `main=45a154d2` 다 (패킷 §G1).

승격 때 통합자가 앱 안 「업데이트 소식」 파일을 쓴다: 이번 릴리스에서 사용자에게 보이는 변화를 쉬운 말(핵심 항목 8개 이하, 나머지는 「그 밖에 바뀐 점」 주제별 한 줄)로 적는다(#4937, #5054). 글(ko·en)은 문구 사전 `releaseNotes.json`에 쓰고, `packages/momo-core/src/features/releaseNotes/notes/v<버전>.ts` 한 파일에는 번호·빌드·사전 키 목록을 적어 `notes/index.ts`에 더한다(순서는 `notes/README.md`). 그 소식을 처음 담는 폰 빌드 번호와 데스크탑 버전(`phoneBuild`·`desktopFrom`: 팀 판 번호 `0.1.N`만 적는다. `-fix`·`-staging` 판은 소식을 띄우지 않는다)도 그 파일에 적는다. 붙는 규칙은 `releaseNotes/model.ts` 머리말이고, 팀 채널 「업데이트 소식」 게시(#4793)는 같은 글을 쓴다. `CHANGELOG.md`는 개발 기록으로 그대로 둔다.

---

## 1.2 승격 체크리스트 — 바뀐 점 모으기·전하기 (#5053)

승격 때 통합자는 사용자에게 보이는 변화를 한 번에 모아 CHANGELOG·팀 채널·앱 안 소식으로 전한다. 재료는 PR 본문의
**요약 칸**(`## 요약` 또는 `**요약**`)이다. 검증 줄이 회차마다 만든 초안([PIPELINE](planning/PIPELINE.md) §5 「바뀐 점」)을
승격 때 한 번 더 모아 쓴다. 승격 한 번에 PR이 150건 안팎이므로 마지막에 한꺼번에 읽지 않는다.

```sh
git fetch origin
scripts/collect_changes.py --since <지난 승격의 main 커밋> --output <결과 파일>
```

- 두 트랙의 첫째 부모 합치기(`Merge pull request #N`) 가운데 기준 커밋에 없는 PR만 모은다. PR 본문은 `gh`로 읽는다.
  이 도구는 `git fetch`를 하지 않는다. 트랙별 직전 핀으로 좁힐 때는 `--since-engine`·`--since-uxui`와
  `--engine-head`·`--uxui-head`를 쓴다.
- 결과는 Markdown 파일 하나이고 저장소에 커밋하지 않는다: CHANGELOG `[Unreleased]` 영어 줄 초안, 사용자에게 보이는
  변화 후보(주제별, 한국어), 요약 없는 PR 목록. 영어 문장은 도구가 만들 수 없다. 한국어 원문 옆의 `[en 번역 필요]`
  표지를 영어로 옮겨 쓴 뒤 지운다. 주제는 낱말로 고른 후보이니 맞지 않으면 옮긴다.
- **요약 없는 PR**(결과의 3절)은 경고일 뿐 막지 않는다. 승격 전에 그 PR 본문의 요약 칸을 채우고 다시 돌린다.
  바뀐 것이 없으면 「N/A — 이유」를 적는다(경고에서 빠지고 4절에 센다). `scripts/goal_release.sh <issue> --review --pr <url>`도
  같은 규칙으로 인계 때 먼저 알린다.

순서대로 한다.

1. **빌드 번호·버전을 먼저 정한 뒤** 앱 안 「업데이트 소식」 파일을 쓴다(#4937). 다음 폰 빌드 번호는
   [`docs/runbooks/ios-testflight.md`](runbooks/ios-testflight.md) §2의 규칙으로, 데스크탑 버전은 승격 번호 `0.1.N`으로 정한다(팀 판·피드·사이트가 같은 번호,
   [`NEXT_CHANNEL.md`](NEXT_CHANNEL.md) §1). 그 뒤 이번 릴리스에서 사용자에게 보이는 변화를 쉬운 말(핵심 항목 8개 이하, 나머지는 「그 밖에
   바뀐 점」 주제별 한 줄)로 쓴다: 글(ko·en)은 문구 사전 `releaseNotes.json`에, 번호·빌드·사전 키 목록은
   `packages/momo-core/src/features/releaseNotes/notes/v<버전>.ts` 한 파일에 적고 `notes/index.ts`에 더한다. 순서와 키 이름은
   `packages/momo-core/src/features/releaseNotes/notes/README.md`다.
   `phoneBuild`·`desktopFrom`은 그 소식을 **처음 담는 빌드에 컴파일되어 들어가므로**, 빌드를 만든 뒤에 고치면 그 빌드는
   이미 옛 값을 갖는다. 폰은 `phoneBuild`가 자기 번호 **이하**인 소식 중 가장 새 것을 보므로, 그 빌드가 실제로 받을
   번호보다 큰 값을 적으면 그 빌드는 소식을 못 본다. 붙는 규칙의 정본은 `releaseNotes/model.ts` 머리말이다.
2. **CHANGELOG 갈림을 합친다.** 트랙마다 머리가 갈려 있을 수 있다. 합치기 전에 세 곳의 `## [` 머리를 나란히 본다:
   `for ref in origin/main origin/track/engine origin/track/uxui; do git show "$ref:CHANGELOG.md" | grep -n '^## \['; done`.
   예(2026-11-01): `origin/track/engine`에는 `[0.1.41]` 칸이 잘려 있고(발행 기록 PR), `origin/main`·`origin/track/uxui`는
   같은 내용이 아직 `[Unreleased]`에 있다(46줄 모두 `[0.1.41]` 안에 있고, 엔진 칸에만 5줄이 더 있다). 이미 발행한
   버전 칸은 **엔진의 것이 정본**이고, 옛 `[Unreleased]`의 줄 가운데 그 칸에 있는 것은 지운다. 새 줄(수집 초안을
   영어로 옮긴 것)은 두 트랙을 합친 **뒤에** 승격 PR에서 `[Unreleased]`에 쓴다. 트랙에서 미리 쓰지 않는다 — 두
   트랙이 같은 자리를 고쳐 충돌한다.
3. **같은 글로 두 곳에 낸다.** (a) 팀 `#qa`의 업데이트 소식 게시(#4793): 버전·날짜, 바뀐 것 3~7줄(사용자 말로), 시험해
   볼 것, 알려진 문제. 이름·대화 원문은 넣지 않는다. (b) 데스크탑 업데이트 창의 한 문장: 매니페스트의 `notes`는 릴리스
   노트가 아니라 앱의 업데이트 패널에 그대로 보이는 **한 문장**이다([`NEXT_CHANNEL.md`](NEXT_CHANNEL.md) §4). 1번 소식
   파일의 ko `summary`를 그대로 쓰면 앱 안 소식·`#qa` 글·업데이트 창이 같은 말을 한다. 매니페스트에 싣는 발행은
   owner 승인 경계이므로 여기서는 문장 준비까지다.
4. **GitHub Release 본문 언어.** 지금은 한국어만이다(v0.1.41 본문, 2026-11-01 실측). 영어를 함께 쓸지는 **결정
   대기(#5054)**. 정해질 때까지 §5의 digest 표 규칙은 그대로이고 본문 언어만 한국어를 따른다.
5. **TestFlight 「What to Test」·App Store 「What's New」(로케일마다)의 규칙.** 무엇으로, 어느 로케일까지 채우는지는
   문서 어디에도 없다(2026-11-01 실측: `docs/runbooks/ios-testflight.md`·`docs/cicd/03-store-readiness-gate.md`
   포함). **결정 대기(#5054)**. 정해지면 `docs/runbooks/ios-testflight.md`에 한 절로 두고 여기서는 그 절을 가리킨다.
   업로드·제출 자체는 M7 등급과 owner 승인 경계다([AGENTS](../AGENTS.md)).

---

## 1.5 프리퍼블리시 체크리스트 (dispatch 전)

발행을 dispatch 하기 **전에** 배포 CSP 게이트를 통과시킨다. 이 단계는
필수다 — 도구가 없다고 건너뛰고 dispatch 하지 않는다. `gate:csp-deploy` 는
엣지 파일을 `caddy adapt` 로 렌더하므로 **docker 또는 PATH 의 caddy** 가
필요하다 (`MOMO_CADDY_IMAGE`, 기본 `caddy:2-alpine`).

```sh
npm --prefix clients/web run gate:csp-deploy
```

로컬 PR 게이트 `--profile web` 은 같은 명령을 **선택 도구** 로 돌린다:
docker/caddy 가 PATH 에 없으면 눈에 보이는 skip 줄(silent skip 금지,
RED 아님), 있으면 실행하고 실패는 RED. 릴리스 체크리스트는 skip 이 없다.

migration이 든 릴리스면 PR 본문의 「되돌릴 때」 줄을 CHANGELOG 릴리스 머리 문단으로 옮기고, 배포 순서를 확인한다. API에 새 값이 더해져 옛 서버가 거절하는 경우(예: 첨부 요약 `kind: image`, ADR-0151 증보 9, #5469)는 **서버를 먼저** 배포하고 그 값을 보내는 앱은 그 뒤에 낸다. 되돌릴 때 정리 SQL이 필요한 판(같은 예: 서버를 증보 9 이전으로 되돌리기 전 `DELETE FROM attachment_media WHERE duration_ms IS NULL`)은 **슈퍼유저 연결로** 실행하고(FORCE RLS 표는 슈퍼유저가 아닌 소유자에게 오류 없이 0행), 실행 뒤 같은 조건의 `SELECT count(*)`가 0인지 확인한다.

모델 금고 가린 값(migration 238, #7235 · #7248)이 든 판은 이렇게 한다. 가린 값 세 칸(`bearer_kind` · `bearer_last4` · `bearer_unsafe`)은 그것이 가리키는 키에 묶여 있지 않고, 238 이전 코드는 팀 키를 다시 저장해도 이 칸을 비우지 않는다. 그래서 되돌린 사이에 키를 바꾸면 새 키에 옛 끝자리가 보인다.

- **배포 순서**: migration(238 · 239)을 **먼저** 적용하고, 그다음 `agent-worker`를 모두 바꾸고, `api`는 마지막에 바꾼다. 새 워커가 238 이전 스키마를 보는 창에서는 키 저장이 실패하고(닫힘), OAuth 토큰 갱신이 새 갱신 토큰을 받은 뒤 재봉인에서 실패하면 옛 OAuth 링크를 잃을 수 있다(새로 만들 수 없음). Railway처럼 migration을 `api` 사전 배포가 돌리는 곳에서는 migration만 먼저 따로 적용하거나 그 단계를 먼저 끝낸다. 굴려 배포하는 동안 옛 워커 복제본이 남아 있으면 옛 끝자리 어긋남이 생긴다.
- **되돌릴 때**: 코드는 `api` → `agent-worker` 차례로 되돌리고 migration은 그대로 둔다(칸 더하기 · CHECK 넓히기만이라 옛 코드가 그대로 돈다). 옛 코드(`api` · `agent-worker` 모두)가 다 뜬 **뒤에** 슈퍼유저 연결로 `UPDATE provider_link SET bearer_kind = NULL, bearer_last4 = NULL, bearer_unsafe = NULL`과 `provider_link_chain`의 같은 문장을 실행한다. 두 표에서 `SELECT count(*) … WHERE bearer_kind IS NOT NULL`이 0인지 확인한다. 먼저 비우면 아직 도는 새 워커가 다시 채운다.
- **다시 올릴 때**: 배포 순서와 같이 migration(이미 적용돼 있음) → `agent-worker` → `api`로 올리고, 새 `agent-worker`를 올리기 **직전에** 같은 비우기를 한 번 더 한다. 채우기는 빈 칸만 채우므로, 비우지 않으면 되돌린 사이에 바꾼 키에 옛 끝자리가 남는다. 비운 칸은 새 `agent-worker`가 시작할 때(그리고 담당 문이 예비 키를 저장할 때) 다시 채운다. 그 사이 팀 키 화면은 잠깐 「확인 필요」로 보인다.
- 종류 CHECK를 넓힌 migration(옛 OAuth 링크)은 넓히기만 했으므로 되돌릴 때 그대로 둔다.

앞 판이 모르는 표를 새로 만들고 그 권한을 좁힌 판은, 되돌릴 때 권한을 한 번 더 닫는다. 역할 파일은 있는 표 전부에 권한을 준 다음 아는 표만 좁히고 배포할 때마다 돌기 때문이다. **앞 판의 역할 파일이 새 스키마 위에서 돈 뒤에** 표마다 정해 둔 SQL을 슈퍼유저 연결로 돌린다. 사람 차단 표(`member_block`, migration 340, #8175)는 `infra/rust/sql/close_member_block_grants.sql`이다. 앞 판의 나무에는 이 파일이 없으니 새 판의 태그에서 꺼낸다(`git show <새 판 태그>:infra/rust/sql/close_member_block_grants.sql`). SQL이 끝에 역할마다의 권한을 스스로 맞춰 보고 다르면 오류로 멈춘다. 앞 판을 다시 배포했으면 다시 돌리고, 새 판으로 올리면 그 판의 역할 파일이 닫으니 돌리지 않는다. 0.1.56이 만든 표와 함수(migration 351~357: 업무 소식 · 전용 코메토 · 기억 자격 함수 · AI 허락 · 프로젝트의 칸)는 `infra/rust/sql/close_0_1_56_grants.sql` 하나로 닫는다. 0.1.54나 그 앞까지 돌리면 두 파일을 모두 돌린다.

**업무를 프로젝트로 옮기기(migration 360, #8080)가 든 판**은 옮긴 업무가 한 건이라도 있으면 360 앞 판으로 내리기 **전에** 모든 `api`에서 `MOMO_PROJECTS_ENABLED`를 끄고, 360이 든 판을 다시 올린 **뒤에** 켠다. 앞 판은 옮긴 때의 읽기 경계를 모르기 때문이다. 앞 판과 새 판의 `api`가 잠깐이라도 함께 도는 배포도 같다. 올리기 전에 끄고, 모두 새 판이 된 뒤에 켠다. 꺼져 있는 동안 프로젝트와 그 업무는 404이고 자료는 그대로다.

새 크레이트·빈이 들어간 릴리스면 `scripts/check_dockerfile_crates.sh` 도 통과시킨다 — `server-rust/Dockerfile` 의존성 캐시 COPY 목록이 워크스페이스 멤버와 어긋나면 이미지 빌드만 깨진다(v0.1.27 publish 실패, #3876). PR CI `alignment` 잡이 `scripts/check_ghcr_notice_bundle.sh` 경유로 같은 검사를 매 PR 돈다.

서버 이미지의 `ort-payload` 단계는 ONNX Runtime 라이브러리를 두 길 중 **빌드 인자 `ORT_SOURCE`가 고른 한 길**로만 가져온다(#5995, #6012). 두 길 모두 같은 파일 해시 확인(라이브러리 · 라이선스 파일 둘)을 지난다.

- `ORT_SOURCE=own-image`(**지금 기본값**): `server-rust/Dockerfile` 머리의 `ORT_OWN_IMAGE`(이미 발행한 앱 이미지, 목록 digest 고정)에서 파일 셋을 꺼낸다. github.com은 부르지 않는다.
- `ORT_SOURCE=upstream`: Microsoft 릴리스 tgz를 받아 해시를 확인한다. `ORT_OWN_IMAGE`는 풀지 않는다. 받기에 실패하면 다른 길로 넘어가지 않고 빌드가 멈춘다(어느 길을 쓸지는 빌드를 거는 쪽이 정한다).

**보존 규칙 — `ORT_OWN_IMAGE`의 digest는 지우지 않는다.** 기본값이 own-image인 동안 GHCR의 그 digest가 지워지거나 비공개가 되면 소스에서 빌드하는 모든 경로(발행 · 셀프호스트 · 로컬 게이트)가 `ort-payload`에서 멈춘다. 버전 정리 자동화를 넣게 되면 이 digest를 예외로 둔다. 지워야 하면 먼저 `ORT_OWN_IMAGE`를 같은 `ORT_VERSION`으로 만든 다른 발행본으로 옮기거나, 바깥 릴리스가 돌아온 것을 확인해 기본값을 `upstream`으로 옮긴다.

dispatch 전에 그 digest가 읽히는지 확인한다(종료 0, 익명 토큰으로 manifest 조회):

```sh
scripts/check_ort_own_image.sh
```

발행 런이 끝나면 두 아키텍처 빌드 로그의 `ort-payload: source=` 줄을 보고 어느 길을 탔는지(`upstream` / `own-image@…`) 발행 기록에 적는다.

---

## 2. 발행 (dispatch · owner 승인)

수동 `publish-images.yml` 만 쓴다. 자동 `push`/`pull_request`/tag 트리거는
없다.

1. Actions에서 workflow `publish-images` 를 **main** ref로 dispatch 한다.
   또는:

   ```sh
   gh workflow run publish-images.yml --ref main
   ```

2. GitHub `release` Environment 의 owner 승인을 기다린다. 2026-08-12
   attended 설정/readback: required reviewer `kwakseongjae`(user id
   `87296259`), `prevent_self_review=false`, deployment branch policy 는
   custom `main` 하나.

3. 워크플로가 native `linux/amd64`(`ubuntu-24.04`)와 native
   `linux/arm64`(`ubuntu-24.04-arm`) 두 잡에서 앱
   (`ghcr.io/yeomyeonggeori/oort`)과 PostgreSQL 18+pgBackRest
   (`ghcr.io/yeomyeonggeori/oort-postgres`) 을 **아키별 digest** 로
   push·attestation 한 뒤, `buildx imagetools create` 가 두 digest 를
   manifest list 로 묶고 그 list digest 에도 SLSA v1 provenance 를 OCI
   referrer 로 붙인 뒤에만 summary 표를 낸다. 이때 잡이 push 하는 「아키별
   digest」는 이미지 매니페스트 하나가 아니라 provenance·SBOM 때문에
   「이미지 매니페스트 + 증명 매니페스트」를 감싼 아키별 OCI **index** 다 —
   증명은 이 index digest 4개(앱·postgres × amd64·arm64)와 list digest 2개,
   발행 한 번에 6건에 붙는다(아래 §3 「무엇에 증명이 붙나」). 각 잡이 GitHub `release`
   Environment 를 거친다. `sha-<commit>` 태그는 list 에만 붙는 커밋
   locator 이지 불변 신원이 아니다. QEMU 는 쓰지 않는다.

   **multi-arch 발행은 v0.1.47 런에서 실측했다**(#6010, 아래 §3 「무엇에 증명이
   붙나」). 초기 v0.1.0 digest 만 amd64 단일이다. 운영자 pin 은 list digest 다.

---

## 3. digest 수거

run summary 의 「Published release manifest」 표에서 exact digest 를 가져온다.
v0.1.0 은 앱·postgres **두** digest (amd64 단일). 다음 발행부터 운영자 pin 은
manifest list digest 두 행이고, 같은 표에 아키별 digest 가 따라온다.
`sha-*` 태그나 로컬 retag 는 배포 권위가 아니다.

첫 공개 발행 실값 (원장 #1332 코멘트 2026-08-21, 빌드 커밋
`main=45a154d2`):

| 대상 | 불변 이미지 |
|---|---|
| 앱 | `ghcr.io/yeomyeonggeori/oort@sha256:0fbddd36947b4dfd18d6fc91e9229fc5e6f52ebb896b9bf632a2ec127620b8eb` |
| PostgreSQL 18 + pgBackRest | `ghcr.io/yeomyeonggeori/oort-postgres@sha256:c68063695bde97bb2911d5eca4ebce6a94858dc9af9f60ad294657ef7cea0757` |

attestation 검증 PASS (같은 원장). 이후 릴리스는 **그 발행의** summary 표로
이 표를 갈아끼운다. 이 문서의 표는 첫 발행 예시이지 영원히 최신이 아니다.
최신 값은 GitHub Releases 가 정본이다.

### 무엇에 증명이 붙나 (v0.1.47 발행 런 44543816087 실측, 2026-11-23)

같은 `gh attestation verify "oci://…@<digest>" --repo yeomyeonggeori/oort
--predicate-type https://slsa.dev/provenance/v1` 를 digest 만 바꿔 돌린 결과:

| digest 종류 | 어디서 보나 | 종료 코드 |
|---|---|---|
| manifest list (운영자 pin) | Release 표 「운영자 pin」 · `latest.json` `images.*.digest_list` · workflow summary 「manifest list (pin)」 행 | 0 (통과) |
| 아키별 OCI index (amd64 · arm64) | workflow summary 의 「linux/amd64」「linux/arm64」 행 (잡의 `digest` 출력) | 0 (통과) |
| 플랫폼 이미지 매니페스트 (index 안쪽) | Release 본문 「아키별」 · `latest.json` `images.*.digests.{amd64,arm64}` | 1 (`HTTP 404: Not Found`) |

즉 `latest.json` 의 `digests` 값은 **증명 대상이 아니다**. 운영자는 list digest
(`attestation.verify_cmd` 가 바로 그것)로 확인한다. 플랫폼별 이미지를 쓰고 싶으면
list digest 를 증명한 뒤 그 list 에 속한 매니페스트를 pull 한다. 같은 digest 를 인용해
증명을 요구하지 않는다.

검증 (`gh` 가 있는 운영자):

```sh
APP_REF='ghcr.io/yeomyeonggeori/oort@sha256:0fbddd36947b4dfd18d6fc91e9229fc5e6f52ebb896b9bf632a2ec127620b8eb'
POSTGRES_REF='ghcr.io/yeomyeonggeori/oort-postgres@sha256:c68063695bde97bb2911d5eca4ebce6a94858dc9af9f60ad294657ef7cea0757'
gh attestation verify "oci://$APP_REF" \
  --repo yeomyeonggeori/oort \
  --predicate-type https://slsa.dev/provenance/v1
gh attestation verify "oci://$POSTGRES_REF" \
  --repo yeomyeonggeori/oort \
  --predicate-type https://slsa.dev/provenance/v1
```

플랫폼: 워크플로는 `linux/amd64`+`linux/arm64` manifest list 를 만든다
(v0.1.47 런에서 실측, 실값은 `releases/latest.json` 의 `digest_list`).
**초기 v0.1.0 digest(`main=45a154d2`)만 amd64 단일**이다 — Apple Silicon
에서 그 digest 의 native pull 은 불가했다(실측 2026-08-21). 에뮬레이션
성공을 가정하지 않는다. 운영자 pin 은 summary 표의 manifest list digest
행이다.

---

## 4. 태그 (빌드 커밋에)

태그는 **이미지가 구워진 main 커밋**에 앉힌다. 첫 릴리스:

```sh
git tag v0.1.0 45a154d2
git push origin v0.1.0
```

서버 태그 `v0.x` 와 데스크탑 앱 번호 `0.1.N` 은 같은 승격 번호 줄이다
([§경계](#데스크탑-next-채널과의-경계)). 태그 이름에 `next-` 접두를 붙이지
않는다.

[`SECURITY.md`](../SECURITY.md) 의 「최신 발행 `v0.x` 태그 지원」 약속은 이
태그가 원격에 있는 뒤에야 실물을 얻는다.

---

## 5. GitHub Release (digest 표)

```sh
gh release create v0.1.0 \
  --notes-file docs/planning/research/2026-08-21-v0-1-0-release-notes.md
```

Release 본문에는 반드시 **digest 표**(§3과 동형)가 들어간다. v0.1.0 초안이
그 표와 검증 커맨드·amd64 고지를 싣는다. 이후 **첫 multi-arch 릴리스**는
list digest 를 pin 칸에 두고 아키별 digest 를 같은 표에 남긴다. 사람용 변경 이력은
[`CHANGELOG.md`](../CHANGELOG.md) — 다음 태그를 자를 때 `[Unreleased]` 를
새 버전 칸으로 옮긴다.

---

## 6. 릴리스 매니페스트 (`releases/latest.json`)

Release 표의 list digest를 기계가독 JSON으로 옮긴다. 셀프호스트 문면은 이
파일을 읽고, 산문에 digest hex를 다시 적지 않는다.

태그는 이미 원격에 있어야 한다. 생성기는 GitHub Release 본문의 앱·postgres
list pin을 읽고, GHCR에서 그 list의 linux/amd64·linux/arm64 이미지
매니페스트 digest를 조회한다. 추측 금지.

```sh
scripts/release_manifest.sh v0.1.4
git add releases/latest.json
# CHANGELOG 최신 칸이 같은 버전인지 확인한 뒤
scripts/check_release_manifest.sh
git commit -m "chore(release): refresh releases/latest.json for v0.1.4"
```

`images.*.digests` 는 list 안의 플랫폼 이미지 매니페스트 digest 이고 출처 증명 대상이
아니다(§3 「무엇에 증명이 붙나」). `attestation.verify_cmd` 는 list digest 하나만
확인한다.

재실행은 바이트 동일해야 한다. `docs/SELF_HOST*.md`와 `README.md`에
digest 리터럴을 되넣으면 `scripts/check_release_manifest.sh`가 거절한다.

---

## 7. SELF_HOST 문면 확인

[`docs/SELF_HOST.md`](SELF_HOST.md) §2-B 는 매니페스트를 읽는 명령을 유지한다.
digest hex를 산문에 되넣지 않는다. `latest` / `sha-<commit>` 를 넣지 않는다.
`--published-image` 는 앱 이미지만 받는다 — postgres digest 는 Release 표와
운영/PITR 경로용이다.

셀프호스트 생성 명령은 바뀌지 않는다:

```sh
IMAGE_REF="$(jq -r '"\(.images.app.ref)@\(.images.app.digest_list)"' releases/latest.json)"
scripts/self_host_env.sh --published-image "$IMAGE_REF"
```

---

## 8. 서버 교체: relay 먼저

방을 나갔거나 추방된 사람의 실시간 구독은 새 api가 넣은 해제 행을 **새 relay**가 끊는다(#5393).
옛 relay는 그 행을 `failed`로 끝낸다. 새 api와 옛 relay가 함께 도는 동안 나간 사람은 다시
접속할 때까지 그 방의 새 글을 받는다.

지운 글도 이 차례를 따른다(#8175, ADR-0241 10절). 실시간 이력을 비운 다음에 지웠다고 알리는 것은
새 relay이고, 이 약속은 옛 relay가 꺼진 때부터 선다. 웹은 같은 판으로 함께 올린다: 이력이 빈
방에 다시 붙은 앱이 든 줄을 모두 다시 읽는 것이 이 판의 웹과 폰 앱이다.

1. **relay**를 새 이미지로 바꾼다.
2. **옛 relay가 꺼진 것을 확인한다.** 새 relay가 떴다는 것만으로는 모자란다.
3. **api**와 나머지를 바꾼다.

되돌릴 때는 거꾸로 api를 먼저, relay를 나중에 바꾼다. 앞 판이 모르는 표가 있으면 그다음에 권한을 닫는 SQL을
돌린다(1.5절. `member_block`은 `infra/rust/sql/close_member_block_grants.sql`).

- compose: `scripts/self_host_env.sh --compose up -d --pull missing --wait relay`를 먼저 돌린다.
  relay는 migrate가 끝나야 뜬다.
- Railway: [infra/railway/README.md](../infra/railway/README.md) 「Backups and upgrades」.
  migration이 api의 pre-deploy에서 돌기 때문에 새 relay가 잠시 옛 스키마에서 돈다.
  v0.1.47 스키마에서 도는 것은 확인했다(2026-12-22, 하트비트 경고만 남는다).
  새 relay가 새 migration을 요구하는 판이면 옛 relay를 먼저 끄고 → api → 새 relay 차례로 한다.
  그동안 실시간은 멈추지만 글은 저장되고 대기 행으로 남았다가 나간다.

**끝난 줄을 치우는 색인**(`341_outbox_finished_words_idx.sql`, #8176)은 만드는 동안 글 보내기를 세운다. 새 relay는
이 색인이 생길 때까지 끝난 줄을 치우지 않고 기다린다. 걸리는 시간은 행 수보다 표의 크기를 따른다: 에이전트의 일 한 줄은
대화를 담고 있어서 방송 한 줄보다 수십 배 오래 걸린다. 올리기 전에 소유자 연결(`MIGRATE_DATABASE_URL`)로 크기를 묻는다.

```sh
psql "$MIGRATE_DATABASE_URL" -Atc "SELECT pg_size_pretty(pg_table_size('outbox'))"
```

**500MB를 넘으면** 먼저 만든다. 그러면 보내기가 서지 않고 migration은 건너뛴다. 500MB는 어림이다: 메모리 디스크에서
200~800MB짜리 표가 0.2~0.8초 걸렸고, 느린 디스크에서는 더 걸릴 수 있다.

```sh
sed -n '/^CREATE INDEX/,/;$/p' server/Migrations/341_outbox_finished_words_idx.sql \
  | sed 's/^CREATE INDEX IF NOT EXISTS/CREATE INDEX CONCURRENTLY IF NOT EXISTS/' \
  | psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1
```

도중에 끊기면 쓸 수 없는 색인이 그 이름으로 남고 migration이 멈춘다. `DROP INDEX CONCURRENTLY outbox_finished_words_idx`로
지우고 다시 만든다.

**틈이 있었다면**(새 api와 옛 relay가 함께 돌았다면) 새 relay만 도는 상태에서 버려진 해제 행을
되살린다. **하루 안에** 한다: 끝난 방송 행은 버려진 것도 24시간 뒤에 지워진다(#8176). `RELAY_DATABASE_URL`(`momo_relay`)로 돌린다. `momo_app`은 RLS 때문에 오류 없이 0행만 고친다.

```sql
UPDATE outbox SET status='pending', attempts=0, available_at=now()
 WHERE kind='broadcast' AND method LIKE 'unsubscribe%' AND status='failed';
```

---

## 데스크탑 next 채널과의 경계

이 문서는 **서버/이미지** 릴리스다. 산출물은 GHCR digest 2본과 `v0.x` 태그,
GitHub Release 다.

데스크탑 Tauri 자동 업데이트는 **다른 채널**이다. 정본
[`docs/NEXT_CHANNEL.md`](NEXT_CHANNEL.md) §8:

| | 이 문서 (서버/이미지) | 팀 채널 (데스크탑) |
|---|---|---|
| 버전 | `v0.1.N` (`v0.x`) | `0.1.N` (같은 승격 번호) |
| 태그 | `v0.1.N` — **main 의 빌드 커밋** | `mac-v0.1.N` (배포 저장소 릴리스) |
| 저장소 | `yeomyeonggeori/oort` | `yeomyeonggeori/momo-alpha` (이 레포가 아님) |
| 발행 | `publish-images.yml` (dispatch · `release` Environment) | 아래 §데스크탑 팀 판 배포 (손 절차) |
| 불변 신원 | 이미지 `@sha256:` digest | minisign 서명 피드 + 공증된 `.app.tar.gz` |

2026-11-13 owner 결정(#5665, 「추천대로.」)으로 데스크탑 앱·피드·사이트 번호는 승격 번호
`0.1.N` 한 줄이다(`v0.1.46`부터, 정본 [`NEXT_CHANNEL.md`](NEXT_CHANNEL.md) §1).
옛 `0.1.0-next.N` 줄은 `0.1.0-next.11`(v0.1.45 팀 판)에서 끝났다. 오픈 베타의 minor 는
`0.2.0` 으로 그대로 지킨다. 서버 이미지 발행은 데스크탑 피드를 올리지 않고, 데스크탑
발행은 GHCR digest 를 올리지 않는다. 한 커밋·한 릴리스에 두 절차를 섞지 마라.

공개 dmg(`--public`)의 번들 버전은 `0.1.0` 이고 파일명은 버전을 넣지 않는다
([§데스크탑 dmg 공개 릴리스](#데스크탑-dmg-공개-릴리스)). 그 빌드는 업데이트 확인이 꺼져
있어 팀에 주지 않는다.

---

## 데스크탑 팀 판 배포

팀이 쓰는 맥 앱을 새 판으로 내는 한 흐름. 번호는 승격 번호 `0.1.N` 하나다. 지금
`scripts/publish_next_build.sh` 는 이 흐름을 한 번에 하지 못하므로(`0.1.N` 거절 · 빌드 맥
아키텍처 하나 · DMG 미게시, #5560) 같은 단계를 손으로 따른다. 이 스크립트를
`0.1.0-next.N` 으로 돌리지 않는다([`NEXT_CHANNEL.md`](NEXT_CHANNEL.md) §8 머리).
시크릿(업데이터 키·Developer ID·notarytool 프로파일)은 값으로 출력하거나 붙이지 않는다.
자격 위치와 확인 명령은 [`NEXT_CHANNEL.md`](NEXT_CHANNEL.md) §8.1.

**Xcode 27.2 빌드.** Tauri는 `tauri.conf.json`의 `bundle.macOS.minimumSystemVersion` 값으로
`MACOSX_DEPLOYMENT_TARGET=14.0`을 설정한다. 이 값과 Xcode 27.2 링커, 데스크탑 release의
`strip = true`가 겹치면 rustc가 strip된 proc-macro를 불러오지 못해 `can't find crate`로 멈춘다.
데스크탑 Cargo 프로필은 `[profile.release.build-override] strip = false`로 빌드용 의존성과
빌드 스크립트의 심볼을 보존한다. 이 산출물은 앱에 들어가지 않고 본체는 계속 strip한다.
v0.1.47에서 컴파일에만 쓴 Command Line Tools(SDK 26.2) 우회는 작은 재현에서 더는 필요 없다.
Xcode 27.2 전체 빌드와 SDK 27로 링크한 앱의 창·웹뷰 동작은 실제 앱에서 확인할 항목이다.

1. **승격(main 핀).** 이번 판의 소스는 main 에 올라온 승격 핀 커밋이다.
2. **팀 판 빌드.** 환경 변수 `MOMO_CHANNEL_BUILD=1`(업데이트 확인은 이 컴파일 표지 하나로
   켜진다. 없으면 앱이 망에 묻지 않고 확인을 거절한다)과 `--config '{"version":"0.1.N"}'` 으로
   `aarch64-apple-darwin`·`x86_64-apple-darwin` 두 아키텍처를 만든다. 안쪽부터 다시 서명한다:
   ① 작업 데몬 헬퍼(`Contents/Helpers/momo-workd.app`, 프로파일을 넣고) ② `oort` 명령줄 도구
   (`Contents/Helpers/oort-cli.app`, 프로파일도 entitlement 도 없이) ③ 바깥 앱(프로파일을 넣고).
   ②의 줄은 `publish_next_build.sh` 와 같은
   `codesign --force --options runtime --timestamp --identifier app.momo.desktop.cli --sign <신원> <도우미>` 이다.
   빠뜨리면 도우미가 임시 서명으로 남고, 아래 셋째 검증이 잡는다. 식별자는 바꾸지 않는다(붙인 연결의
   키체인 항목이 묶인다, #8080). 아키텍처마다 검증 스크립트 셋으로 확인한다:
   `scripts/desktop/check_provisioning_profile.sh --verify-app`,
   `scripts/desktop/build_workd_sidecar.sh --verify-bundle --require-signed`,
   `scripts/desktop/build_oort_cli_helper.sh --verify-bundle --require-signed`.
3. **앱 공증·스테이플.**
4. **DMG 공증·스테이플.**
5. **업데이터 자산.** 스테이플된 앱으로 `oort-0.1.N-darwin-<arch>.app.tar.gz` 를 묶고 같은
   이름의 `.sig` 를 만든다(공증 전 번들러 산출물을 쓰지 않는다 — `NEXT_CHANNEL.md` §3).
6. **배포 저장소 릴리스 `mac-v0.1.N`.** DMG 2개 + 업데이터 자산 2개(`.app.tar.gz` ×2)를 올린다
   (`.sig` 내용은 피드에 들어간다). 사전 릴리스로 만들지 않는다.
7. **사이트 값 파일.** `clients/site/values.json` 의 `DMG_ARM_URL`·`DMG_X64_URL` 두 주소와
   `VERSION` 을 고친다. 릴리스 주소가 200 을 준 **뒤에** 올린다(먼저 올리면 내려받기가 404).
8. **피드 게시.** `update-next.json` 을 `version 0.1.N`, 한 문장 `notes`, `pub_date`,
   `platforms` 두 키(`darwin-aarch64`·`darwin-x86_64`, `signature` 는 `.sig` 내용 그대로)로
   고쳐 올린다. 그 판의 「업데이트 소식」에서 데스크탑 앞 세 줄을 뽑은 `oort_notes` 칸도 함께 싣는다(#6251):
   `(cd clients/web/scripts && ../node_modules/.bin/vite-node --script update-feed-notes.ts 0.1.N)` 의 출력
   (`{"oort_notes":{…}}`)을 피드의 최상위에 그대로 합친다. 출력이 `{}` 면 싣지 않는다(빈 배열·null 을 넣지
   않는다). 이 칸이 있어야 앞 판 앱의 업데이트 카드가 새 판의 바뀐 점을 보여 준다. `notes` 한 문장은 그대로 둔다
   (옛 앱의 설정 › 업데이트가 그 글을 보여 준다). 올리기 전 대조 넷과 올린 뒤 10분 확인은 `NEXT_CHANNEL.md` §1 피드 규칙.
   피드는 내릴 수 없으므로 **맨 뒤**에 한다.
9. **기록.** [M7-I](cicd/03-store-readiness-gate.md) 의 I-1 사실·5분 스모크·승인 인용을 이슈에 남긴다.
   각 아키텍처의 완성 앱에서 아래 명령으로 `LC_BUILD_VERSION`의 `sdk`를 읽고, I-1 기록에
   `macOS 링크 SDK — arm64 <판>, x86_64 <판>` 한 줄을 적는다. 저장소 루트에서 실행하며,
   x86_64 판은 경로의 `aarch64-apple-darwin`을 `x86_64-apple-darwin`으로 바꾼다.
   `CARGO_TARGET_DIR`을 따로 줬으면 `clients/desktop/src-tauri/target` 대신 그 폴더를 쓴다.

   ```sh
   app=clients/desktop/src-tauri/target/aarch64-apple-darwin/release/bundle/macos/oort.app
   exe=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")
   xcrun vtool -show-build "$app/Contents/MacOS/$exe"
   ```

옛 판(`v0.1.45` 이하)에서 올라오는 맥은 옛 작업 데몬이 남을 수 있어, 번호 줄을 옮기는
판은 **손 설치를 먼저, 피드는 그 뒤에** 한다(`NEXT_CHANNEL.md` §1).

**시험판.** 새 판 → 새 판 자동 받기 → 다시 시작 → 작업 데몬 하나를 재는 자리는
`0.1.N-staging.K` 두 개와 `update-staging.json`(스테이징 피드)이다. 번들 id 가 같아 owner 계정이
아닌 임시 사용자 계정에서 잰다.

**승인 경계.** 피드·팀 설치 파일 게시는 [M7-I](cicd/03-store-readiness-gate.md) PASS 기록과
**배포 건마다의** owner 승인 뒤에만 한다. 서명·공증 빌드, 배포 저장소 push, 사이트 반영도
승인 범위 안에서만 한다. 구현 권한이 배포 권한으로 넓어지지 않는다.

---

## 데스크탑 dmg 공개 릴리스

T-2 플레이북이 사람·그록봇에게 줄 **안정 다운로드 URL** 의 정본. 워커는
`--dry-run` 까지. 실공증·`gh release upload` 는 오케스트레이터/성재.

### 택일 (이 절의 권고)

| 갈래 | 무엇 | 판정 |
|---|---|---|
| **(a) 기존 `v0.1.1` Release 에 dmg 자산 첨부** | 서버 digest 표와 같은 GitHub Release | **채택** |
| (b) 별도 `desktop-v0.1.1` 태그 | 데스크탑만의 Release | 기각 |

**(a) 논거.** GitHub `…/releases/latest/download/<filename>` 은 가장 최근
**비-prerelease** 를 가리킨다. 지금 `latest` = `v0.1.1`(서버 릴리스, dmg
자산 없음). 그 Release 에 고정 파일명으로 붙이면 T-2 링크가 즉시 성립하고,
서버 digest 표가 `/releases/latest` 에서 밀리지 않는다. (b) 를 풀 릴리스로
만들면 그 태그가 latest 가 되어 이미지 digest 안내가 가려진다. prerelease 로
만들면 `/releases/latest` 가 dmg 를 안 준다. 팀 채널(`0.1.N` →
`momo-alpha`) 과 저장소가 갈라져 계열도 안 섞인다.

파일명에 버전을 넣지 않는다. latest 패턴이 가리키는 이름은 릴리스마다
같아야 한다.

**안정 URL (T-2 가 이 문자열을 쓴다):**

```
https://github.com/yeomyeonggeori/oort/releases/latest/download/oort-macos-aarch64.dmg
```

태그 고정이 필요하면 같은 자산의
`https://github.com/yeomyeonggeori/oort/releases/download/v0.1.1/oort-macos-aarch64.dmg`.
darwin-x86_64 / Windows 는 이 절의 범위가 아니다.

### 절차 (오케스트레이터)

시크릿 3종(minisign 개인키·Developer ID 개인키·notarytool 프로파일)은 **값으로
출력하거나 채팅/이슈/커밋에 붙이지 말 것.** 존재와 이름만
[`docs/NEXT_CHANNEL.md`](NEXT_CHANNEL.md) §8.1.

`tauri.conf.json` 의 커밋된 버전은 `0.1.0-next.1` 자리표시자로 둔다. 실제 번호는
`--config` 로만 주입한다. `--public` 으로 만든 DMG 는 업데이트 확인이 꺼진 증거용
빌드라 **팀에 주지 않는다**(2026-11-05 owner 결정: 자동 업데이트 없는 예외 DMG 는 쓰지 않는다). `--public` 은 next 매니페스트/`momo-alpha` 를
건드리지 않는다.

```sh
# 전제: §8.1. 서명 자산은 로컬 키체인. 워커 증명 = 이 한 줄.
scripts/publish_next_build.sh --public --version 0.1.0 --dry-run
```

기대: `bundle/dmg/` 아래에 버전 넣은 tauri dmg + `codesign --verify --strict`
통과, 로그에 `dry run: stopping before notarization`. `spctl` 은 공증 전이므로
`Unnotarized Developer ID` 가 정상. 이 호출은 `0.1.0` 을 next 채널에 올리지
않는다.

**실공증 전제:** `--public`(업로드 없음) 실공증은 [M7-I](cicd/03-store-readiness-gate.md) 증거 빌드(빌드마다 owner 승인, owner 기기 한정)와 M7-I 팀 직접 전달(유효한 M7-I PASS 기록 + 배포 건마다 owner 승인 인용)에 쓴다. 공증 DMG를 공개 게시(`gh release upload`)하는 것은 현재 후보의 M7-S PASS 기록과 owner 승인 뒤에만 한다. 서버 이미지 발행 승인은 공증 권한을 포함하지 않는다. 승인 전에는 위 dry-run/로컬 준비까지만 진행한다.

```sh
# 실공증·스테이플 (맥 앞에서). 업로드는 하지 않는다.
scripts/publish_next_build.sh --public --version 0.1.0
```

산출 안정 파일: `clients/desktop/src-tauri/target/release/bundle/dmg/oort-macos-aarch64.dmg`.
스크립트가 찍는 `gh` 한 줄을 사람이 실행한다:

```sh
gh release upload v0.1.1 \
  clients/desktop/src-tauri/target/release/bundle/dmg/oort-macos-aarch64.dmg \
  --repo yeomyeonggeori/oort
```

`--clobber` 는 같은 이름을 교체할 때만. 태그/Release 자체를 새로 만들지 않는다
(`v0.1.1` Release 는 이미 있다).

확인:

```sh
curl -sI https://github.com/yeomyeonggeori/oort/releases/latest/download/oort-macos-aarch64.dmg \
  | grep -Ei '^(HTTP|content-type|location):'
```

302 가 `releases/download/v0.1.1/oort-macos-aarch64.dmg` 로 끝나면 T-2 링크가
산다.

---

## iOS 새 버전 피드 (폰 앱의 새 버전 배너)

폰 앱의 「새 버전 x.y.z [업데이트]」 배너(홈 맨 위, 프로필 시트의 「내 상태」 위, #3905)는
정적 JSON 한 장을 읽어 **자기 빌드 번호와 견준다.** 서버 필드도 네이티브 코드도 없다.

| | |
|---|---|
| 주소 | `https://yeomyeonggeori.github.io/momo-alpha/ios-latest.json` (데스크탑 `update-next.json` 과 같은 Pages 저장소 `momo-alpha`) |
| 읽는 곳 | `clients/mobile/src/features/appUpdate/feed.ts`(주소·검증·캐시 6시간, 실패 5분, 시간 제한 5초) |
| 모양 | `{"ios": {"latest_build": 3036, "version": "0.1.29", "testflight": true}}` |
| `latest_build` | 올린 빌드의 `CFBundleVersion`(정수). 앱의 `nativeBuildVersion` 과 숫자로 견주고, **더 클 때만** 배너가 선다 |
| `version` | 사람이 읽는 `x.y.z`(영숫자와 `.` `+` `-`, 32자 이하) |
| `testflight` | `true` 면 시트가 「TestFlight 앱에서 업데이트를 눌러 주세요」와 [TestFlight 열기](`itms-beta://`), `false` 면 App Store 링크(`feed.ts` 의 `APP_STORE_URL`, **스토어 등록 전 자리표시**) |

**이 JSON은 증거 빌드 미션이 갱신한다.** TestFlight 업로드가 처리 완료(「Ready to Test」)로 바뀐
**뒤에**, 그리고 그 빌드의 owner 승인(M7-I)이 기록된 **뒤에만** 올린 빌드 번호와 버전을 적어
`momo-alpha` 에 커밋한다. 먼저 올리면 TestFlight 에 아직 없는 판을 배너가 약속한다.
`latest_build` 는 **올라간 빌드의 번호**(App Store Connect·TestFlight 에 보이는 빌드 번호)다.
저장소의 `project.pbxproj` 값(`1`)은 소스 기본값이라 쓰지 않는다. 번호를 부여·덮어쓰는 방식은
이 문서를 쓴 PR 이 확인하지 못했다(runtime-unverified). 미션은 올린 뒤 기기에 깔린 앱의
설정 시트 버전 줄 `oort x.y.z (빌드)` 의 숫자와 같은 값인지 한 번 대조한다.

- **팀 그룹에 열기 → 이 JSON 고치기 → 점검**은 한 묶음이다(#8118). 셋이 끝나야 배포가 끝난 것이다. 2026-12-22까지
  이 파일이 두 판 앞에 멈춰 있어 새 판을 앱 안에서 알려 주지 못했다. owner 1인 그룹에만 연 시험 빌드에서는 고치지 않는다.

  ```sh
  scripts/check_release_surfaces.py --version 0.1.N --phone-build <올린 빌드 번호>
  scripts/check_release_surfaces.py --version 0.1.N --phone-build <올린 빌드 번호> --phone-not-open
  ```

  첫 줄은 맥 피드 · 내려받기 사이트 · 폰 안내가 모두 새 판인지 대조하고 하나라도 다르면 실패한다. 둘째 줄은 폰 빌드를
  아직 팀에 열지 않았을 때 쓰며, 안내가 그 빌드를 미리 약속하지 않는지 본다.
- 올리지 않으면 아무 일도 없다: 앱은 JSON 을 못 읽거나 같은 빌드면 배너를 그리지 않는다.
- 되돌릴 때는 `latest_build` 를 앱들이 이미 가진 값 이하로 내리거나 파일을 지운다. 배너가 사라진다.
- 시크릿·개인 정보는 이 파일에 쓰지 않는다. 앱은 쿠키·토큰 없이 `GET` 한 번만 한다.
- 외부 TestFlight·App Store 로 넘어갈 때(M7-S)는 `testflight: false` 로 바꾸고 `APP_STORE_URL`
  을 실제 앱 주소로 고쳐 같은 PR 에 싣는다. 그 PR 은 owner 승인 범위다.

---

## Hermes 단계 (팀 서버 공동 Hermes)

팀 서버의 공동 Hermes(서비스 하나, api·agent-worker가 가리킨다)를 새 게이트로 올리는 절차다. 집행은 오케스트레이터이고
owner에게 사전 고지한다(운영 변수는 워커가 건드리지 않는다). **이 절의 어떤 단계도 값을 적지 않는다**: 변수·`.env`·설정의
값은 터미널 공유·이슈·PR·로그에 내지 않고, 이름·길이·sha256으로만 말한다. 근거는 [ADR-0203 증보 2026-11-01](adr/0203-cohosted-agent-detection.md)
(#4950 허용 목록, #4935 설정 해시 목록·엄격 모드)다.

**함께 바뀌는 것.** 게이트(`HERMES_LOCKGATE_B64`), 설정(`HERMES_CONFIG_B64`), 시작 명령의 체크섬, `HERMES_MEDIA_DELIVERY_STRICT=1`은
**한 번에** 바꾼다. 새 게이트는 엄격 값이 없으면, 새 시작 명령은 자기 목록에 없는 설정이면 Hermes를 띄우지 않으므로 하나만 바꾸면 서비스가 멈춘다.

1. **바꾸기 전 값 저장.** 서비스의 변수 전체와 시작 명령을 **값 그대로** 비공개 기록(planner 비공개 기록·시크릿 금고)에 저장한다. 저장소·이슈·PR에는
   두지 않는다. 저장이 됐는지는 변수 **이름 목록과 각 값의 길이·sha256**으로만 확인한다. 이 저장본이 6단계의 되돌리기 재료다.
2. **설정을 해시로 대조한다(값 미출력).** 운영 `HERMES_CONFIG_B64`를 디코드한 바이트의 sha256만 계산하고(`base64 -d | shasum -a 256`, 내용은 화면에 내지 않는다)
   저장소가 같은 입력으로 다시 만드는 해시와 비교한다. 연결 모드 서비스는 운영이 쓰는 모델 선택으로
   `python3 infra/hermes/render_model_config.py --auth <방식> [--fallback <방식>] --connector-base infra/hermes/google-connectors.config.yaml --sha256`
   (전체 목록은 `--catalog`의 `connector/…` 줄)을 돌린다. 팀 공용 기본 모드 서비스(#5323)는
   `python3 infra/hermes/render_model_config.py --auth codex-oauth --fallback claude-oauth --base infra/hermes/config.yaml --sha256`
   (`--catalog`의 `default/…` 줄. 모델 구간 없는 기본 설정은 `config.yaml`의 해시 그대로)을 돌린다. 같으면 설정 변수는 그대로 둔다. 다르면 같은 명령의 **출력**으로
   `HERMES_CONFIG_B64`를 만든다(`… --connector-base … | base64 | tr -d '\n'`, 기본 모드는 `… --base … | base64 | tr -d '\n'`). 운영의 모델 선택이 카탈로그 밖이면 멈춘다:
   카탈로그에 더하는 결정(ADR 증보)이 먼저다([ADR-0203 증보 2026-11-05](adr/0203-cohosted-agent-detection.md)가 팀 공용 기본값과 정적 목록 밖 id의 규칙을 적는다).
3. **볼륨 `.env`의 이름만 읽는다.** 새 게이트는 볼륨 `.env`에 허용 목록 밖의 이름이 있거나, 허용된 이름의 값에 줄바꿈이 있거나, `.op.env`가 있거나,
   `/opt/data/profiles/` 아래에 항목이 하나라도 있으면 Hermes를 띄우지 않는다. 서비스에 들어가
   `/opt/data/.env`의 **이름만** 읽고(`sed -n 's/^[[:space:]]*\(export[[:space:]][[:space:]]*\)\{0,1\}\([A-Za-z_][A-Za-z0-9_]*\)[[:space:]]*=.*/\2/p' /opt/data/.env | sort -u`,
   값은 나오지 않는다), `/opt/data/.op.env`가 있는지, `/opt/data/profiles/`에 항목이 있는지(`ls -A /opt/data/profiles | wc -l`, 이름이 아니라 개수만 본다) 본다. 폴더가 없거나
   비어 있는 것은 괜찮다. 프로필을 만들었다 지운 적이 있는 볼륨은 비어 있지 않다: Hermes가 지울 때 남기는 `profiles/.deleted/<이름>` 표식도 항목 하나라 시작이 거절된다
   (`ls -A`가 숨김 항목도 센다). 공동 호스팅은 프로필을 쓰지 않으므로 그 `.deleted`를 지운다(지운 **개수**만 기록한다). 허용 이름은 `lockgate.py`의 `VOLUME_ENV_SECRETS`·`VOLUME_ENV_SEEDED`다(씨앗 줄은 값이 Hermes가
   쓴 그대로여야 한다). 연결 모드 서비스의 `GOOGLE_OAUTH_CLIENT_ID`·`GOOGLE_OAUTH_CLIENT_SECRET`은 서비스 변수가 정본이라 허용 목록에 없다: 볼륨 `.env`에 같은 이름이 있으면
   그 줄을 지운다(서비스 변수는 그대로 둔다). 이름만 읽어서는 값에 줄바꿈이 든 줄을 알 수 없으므로, 그런 줄은 5단계의 `problems`가 이름만 대고 알려 준다. 이름만 읽어서는 씨앗 줄의 값이 낡았는지 모르므로, 목록에 씨앗 이름이 있으면 그 줄만 열어(`grep '^<이름>=' /opt/data/.env`) 값이 `VOLUME_ENV_SEEDED`의 값과 같은지 본다. 이 값들은 Hermes
   템플릿의 공개 상수라 비밀이 아니고, 다른 이름의 줄은 열지 않는다. 그 밖의 이름은 운영자가 지우고(지운 **이름**만 기록), 값이 다른 씨앗 줄도 지운다(Hermes는 이미 있는 파일에 다시 심지 않는다).
   지우기 전에는 4단계로 가지 않는다.
4. **한 번에 바꾼다.** ① `HERMES_MEDIA_DELIVERY_STRICT=1`을 더한다(이미 있으면 정확히 `1`인지 본다). ② 게이트는 값이 길어 한 변수에 들어가지 않는다(Railway는 값이 32,768자를 넘는 변수를 거절한다, #5348): `base64 < infra/hermes/lockgate.py | tr -d '\n' | fold -w 32000`의 줄을 차례로 `HERMES_LOCKGATE_B64`, `HERMES_LOCKGATE_B64_2`, … `_5`에 넣고 줄이 없는 이름은 비운다(로그인 릴레이를 쓰는 서비스는 같은 방법으로 `HERMES_LOGIN_RELAY_B64`, `_2`, `_3`). 이어서
   시작 명령을 저장소 `infra/railway/railway.json`의 hermes `startCommand`와 같게 바꾸고(설정 해시 목록과 게이트 체크섬이 함께 들어 있다), 필요하면 2단계의
   `HERMES_CONFIG_B64`도 같은 배포에서 바꾼다. 연결 모드 서비스가 이미 가진 `OORT_COHOSTED_AGENT_CONNECTOR_APPS`·`GOOGLE_OAUTH_CLIENT_ID`·`GOOGLE_OAUTH_CLIENT_SECRET`은
   건드리지 않는다. 연결 모드를 떠나 팀 공용 기본 모드로 바꿀 때는 이 셋을 지운다(값은 1단계 저장본에만 남긴다). 연결 모드는 설정의 `mcp_servers`가 정하므로 남은 변수는 쓰이지 않고, 쓰지 않는 비밀을 서비스에 남기지 않는다(2026-11-05 전환, #5362). 배포는 한 번이다. **변수 저장은 한꺼번에 적용되지 않는다**: 여러 변수를 한 번에 보내도 한 값이 길이로 거절되면 그 앞 변수는 이미 써져 있다(2026-11-05 실측). 보내기 전에 모든 값이 32,768자 이하인지 보고, 거절되면 곧바로 1단계 저장본과 대조해 되돌린다. 배포 전이라 도는 서비스는 그대로지만, 재시작되면 어긋난 값으로 뜬다.
5. **기동 로그를 확인한다.** 배포 로그의 `LOCKGATE` 줄이 `"ok": true`, `config_accepted_as`가 대상에 맞는 이름(팀 공용 기본 모드는 `default/codex-oauth.fallback-claude-oauth`, 그 밖에 `default` 또는 `connector/…`)이고, `resolved_tools`는 게이트가 로그인 없는 임시 홈에서 잰 값이라 팀 공용 기본 모드에서도 `todo_list`만 나오고(로그인은 아래 `LOCKREPORT`로 확인한다), `"media_strict": true`이고,
   `selected_tools`·`resolved_tools`에 `memory`·`session_search`가 없고 `memory_config`가 `{"memory_enabled": false, "provider_set": false, "user_profile_enabled": false}`이고
   (#4898), 연결 모드에서는 `selected_tools`에 `web_search`·`image_generate`도 없다. 이어서 `LOCKREPORT` 줄이 `"ok": true`이고, 팀 공용 기본 모드에서는 `live_tools`에 `image_generate`가 있고 `selected_tools`에 `web_search`가 있어(`/v1/toolsets`가 `web_search`를 보고하지 않아 `live_tools`에는 나오지 않는다) Codex 로그인이 볼륨에 있음을 확인하고(#5362), 서비스가 healthy이고 oort의 AI 연결 카드가
   정상이다. `LOCKGATE`가 `"ok": false`이거나 서비스가 멈추면 `problems`(이름·해시만 나온다)를 이슈에 적고 6단계로 간다.
6. **되돌린다.** 1단계에서 저장한 값으로 변수와 시작 명령을 되돌려 다시 배포한다(옛 게이트가 옛 설정을 받아들인다). 볼륨의 데이터·로그인(`auth.json`)은 그대로다.
   되돌린 뒤 5단계의 `problems`에 맞춰 원인(보통 3단계에서 놓친 `.env` 이름)을 고치고 다시 4단계부터 간다.

**세션 검색·기억 도구를 끄는 변경(#4898)과 함께 볼 것.** 새 설정은 `memory`·`session_search`와 기억 스위치(`memory.memory_enabled`·`memory.user_profile_enabled`)를 끈다
([ADR-0203 증보 2026-11-01](adr/0203-cohosted-agent-detection.md#증보-2026-11-01--공동-호스팅-hermes의-세션-검색기억-도구는-끈다-4898)). 이미 도는 볼륨의
`/opt/data/memories/`에 `MEMORY.md`·`USER.md`가 있으면 새 설정은 읽지 않지만 파일은 남는다: 5단계 뒤에 **이름과 크기만** 보고(`ls -l /opt/data/memories`, 내용은 열지 않는다)
운영자가 비운다(기록에는 지운 파일의 개수만 적는다). 세션 기록(`/opt/data/state.db`)은 Hermes가 계속 쓰며 이 변경이 지우지도 보관 기간을 정하지도 않는다. 이 변경은 게이트(`HERMES_LOCKGATE_B64`)·설정
다섯의 해시·시작 명령 체크섬을 함께 바꾸므로 위 「함께 바뀌는 것」과 한 번에 간다. 되돌리기(6단계)는 저장해 둔 이전 값이면 되고 새 게이트는 옛 설정(두 도구가 켜진 설정)을 받지 않는다.

**Hermes 핀(이미지 digest)을 올릴 때.** 새 이미지의 `.env.example`이 바뀌면 씨앗 표가 낡는다. 이 절의 단계와 별개로, 핀을 올리는 변경 안에서 한 번에 함께 고친다. 새 digest를
`infra/rust/docker-compose.rust.yml`과 `infra/railway/railway.json`에 같이 적고, `bash scripts/tests/test_hermes_image_guard_docker.sh`를 돌린다: `env-seed-template`이 표를 새 이미지의 `.env.example`과 대조하고,
`env-loader-oracle`이 새 이미지의 로더와 줄 판독기를 게이트와 대조한다(이미지의 판독기가 바뀌면 `line_reader_mismatch`·`chain_mismatch`가 알려 준다). **줄 판독기 파일(`agent/secret_scope.py`)이
바뀌었으면** `line_reader_mismatch`가 알려 준 뒤 새 태그 소스의 `_parse_env_text`·`load_env_file`을 읽어 `lockgate.py`의 `line_assignments` 복사본을 고치고, `test_lockgate_env.py`의 `LINE_TABLE`을
**진짜 함수의 새 측정**으로 다시 만든다(표의 줄을 손으로 쓰지 않는다). 둘은 아래 ③의 새 sha256·`HERMES_LOCKGATE_B64`와 함께 바꾼다. `memory`·`session_search`의 이름이나 `memory.*` 스위치가 바뀌었으면
`cross-run-tools-off`의 탐침(진짜 Hermes 모듈)이 알려 준다. `.env.example`이 바뀌었으면 ① `lockgate.py`의
`VOLUME_ENV_SEEDED`, ② `env_loader_oracle.py`의 `SEEDED`(오라클의 독립 복사본), ③ `lockgate.py`의 새 sha256(`railway.json`의 hermes 시작 명령)과 `HERMES_LOCKGATE_B64`를 **함께** 고친다. 한쪽만 고치면
두 표가 같다는 시험이나 카탈로그 검사(`check_railway_catalog.py`)가 깨진다. 표는 이름마다 값 하나만 받으므로 이미 도는 볼륨(옛 템플릿 줄)과 새 볼륨(새 줄)이 다를 수 있다: 값이 새 표와 다른 옛 줄은
게이트가 거절한다(거절 방향이라 안전하고 가용성만 걸린다). 위 3단계처럼 그 줄만 열어 대조해서 지운다(Hermes는 이미 있는 파일에 다시 심지 않는다).

이 단계에 들어 있지 않은 것: 그림 도구를 어느 Hermes가 갖는지의 결정과 `OORT_SELF_MEDIA_ORIGIN`·`OORT_HOSTED_MEDIA_STRICT`(ADR-0218 증보와
[리허설 런북](runbooks/hermes-photo-expression-rehearsal.md))는 이 단계의 다음 일이다. 연결 모드 Hermes에는 그림 도구가 없다(ADR-0203 I3).

---

## 이 문서가 하지 않는 것

- 태그/Release 의 원격 쓰기 — 오케스트레이터. 워커는 초안과 문면만.
- 팀 서버 Hermes 서비스의 실제 변수·시작 명령 변경 — 오케스트레이터가 owner 사전 고지 뒤에 집행한다([§Hermes 단계](#hermes-단계-팀-서버-공동-hermes)).
- 실발행 dispatch — owner 가 `release` Environment 에서 승인한다. 워크플로
  계약은 multi-arch 이지만 첫 arm64 digest 실측은 아직 없다.
  공개 dmg 업로드도 같다(`gh release upload` 는 사람이 실행).
- next 채널 실발행 — [`docs/NEXT_CHANNEL.md`](NEXT_CHANNEL.md) §8.
- `linux/arm64` 재발행.
- darwin-x86_64 / Windows 데스크탑 패키지.
- 장기 버전 정책(semver 이후 자리).
- 운영 호스트 배포 — [`docs/SELF_HOST.md`](SELF_HOST.md).
- 셀프호스트 첫 로그인 — [`docs/SELF_HOST.md`](SELF_HOST.md).
