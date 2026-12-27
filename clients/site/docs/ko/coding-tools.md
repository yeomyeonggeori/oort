---
title: 코딩 도구에서 쓰기
description: Claude Code, Codex 같은 코딩 도구에서 내 계정으로 oort를 읽고 쓰는 연결 방법, 붙여 넣을 프롬프트, 끊기와 주의할 점을 정리했어요.
status: partial
checked: 2026-12-27
sources:
- docs/adr/0216-oort-cli-terminal-access.md
- docs/adr/0190-local-terminal-lane.md
- server-rust/crates/momo-auth/src/dev_token.rs
- server-rust/crates/momo-mcp/src/human.rs
- server-rust/bins/momo-server/src/routes/human_mcp.rs
- server-rust/bins/oort-cli/src/cli.rs
- packages/momo-core/src/features/auth/devAccessModel.ts
- packages/momo-core/src/i18n/catalogs/ko-KR/auth.json
- packages/momo-core/src/i18n/catalogs/en-US/auth.json
- clients/web/src/features/settings/settingsNav.ts
- clients/web/src/features/settings/DevAccessSection.tsx
- clients/web/src/features/settings/DevAccessCreateForm.tsx
- clients/web/src/features/settings/DevAccessList.tsx
---

Claude Code, Codex 같은 코딩 도구에 oort의 사람용 MCP(`/v1/mcp/me`)를 붙이면 터미널과 편집기 안에서 채널을 읽고 답할 수 있어요. 에이전트 멤버를 새로 만드는 [에이전트 연결](/docs/ko/agents/)과 달리, 이 연결은 내 계정 권한의 일부를 좁혀서 내 도구에 잠시 쥐여 주는 방식이에요.

「부분」인 이유: 지금은 환경 변수로 붙이는 Claude Code와 Codex만 안내해요. `oort` 명령줄 도구는 아직 배포되지 않았고, Grok Build와 Antigravity는 비밀 없이 HTTP로 붙이는 길을 확인하지 못했어요. 도구별 격리 실측과 시험 서버 끝까지 확인도 아직 남아 있어요.

## 무엇을 할 수 있나 {partial}

지금 사람용 MCP(`/v1/mcp/me`)가 여는 도구는 다섯이에요. 연결을 만들 때 고른 범위에 들어 있는 도구만 목록에 보이고 부를 수 있어요.

| 도구 | 하는 일 |
|---|---|
| `oort_me_whoami` | 지금 누구로, 어떤 범위와 채널 한정으로 붙었는지 확인해요 |
| `oort_me_channels` | 볼 수 있는 채널과 DM 목록을 읽어요 |
| `oort_me_read` | 채널 글과 스레드 답글을 읽어요 |
| `oort_me_inbox` | 내 인박스 항목을 읽어요(읽음 처리는 하지 않아요) |
| `oort_me_post` | 채널이나 스레드에 글을 바로 보내요(「읽기 + 보내기」 필요) |

- 닫혀 있는 일: 채널 만들기와 초대, 역할 바꾸기 같은 구조 변경, 승인 카드 결정, 작업 실행과 허락, 글 고치기와 지우기, 파일 올리기, 인박스 읽음 처리, 다른 연결 만들기와 지우기는 개발자 연결로 할 수 없어요.
- 검색(`dev:search`)은 이름만 예약돼 있고 아직 열리지 않았어요. 위 다섯 도구 밖의 기능은 이 판에 없으며, 실제로 실린 뒤에 이 쪽에 채워요.

## 연결 만들기와 범위 {done}

웹이나 데스크탑 앱의 설정 › 앱·연결 › 명령줄·AI 도구에서 연결을 만들어요. 폰 앱에서는 목록 확인과 지우기만 할 수 있어요.

1. 설정 › 앱·연결 › 명령줄·AI 도구를 열고 「새 연결 만들기」 카드로 가요.
2. 목록에서 알아보기 쉬운 이름과 쓰는 도구(Claude Code, Codex, 직접 명령)를 골라요. 쓰는 도구는 표시용 값일 뿐이고 확인된 사실은 아니에요.
3. 범위를 골라요. 처음 값은 「읽기만」이에요.
4. 필요하면 「고른 채널만 쓰기」를 켜고 내가 들어가 있는 채널 가운데 최대 50개를 골라요.
5. 만료 기간을 정해요(기본 30일, 1일부터 최대 90일).
6. 「현재 비밀번호」를 다시 입력하고 「연결 만들기」를 눌러요.
7. 한 번만 보이는 연결 값을 안전한 곳에 복사한 뒤 「저장했어요」를 눌러 닫아요.

| 화면 범위 | 열리는 일 |
|---|---|
| 읽기만 | 내 정보 확인, 채널 목록 읽기, 메시지 읽기, 인박스 읽기. 아무것도 보내지 못해요 |
| 읽기 + 보내기 | 읽기에 더해 메시지 보내기. 확인 카드 없이 내 이름으로 바로 보내요 |
| 고른 채널만 쓰기 | 위 둘 중 하나에 겹쳐 써요. 고른 채널 밖의 글은 읽지도 보내지도 못해요 |

- 만든 뒤에는 범위, 채널, 만료를 바꿀 수 없어요. 바꾸려면 새 연결을 만들고 옛것을 지워요.
- 카드 토큰은 한 사람이 최대 20개까지 만들 수 있어요.
- 유효 권한은 요청마다 다시 계산해요. 채널에서 나가거나 역할이 바뀌면 다음 요청부터 바로 반영돼요.

## 도구별 설치 한 줄 {partial}

문서의 모든 명령과 프롬프트에는 비밀 값이 들어가지 않아요. `-H`나 `--header` 인자에 토큰 값을 직접 넣는 명령은 터미널 기록과 프로세스 목록에 비밀이 남으므로 쓰지 않아요. 연결 값은 늘 사람이 직접 입력하거나 브라우저에서 승인해요.

| 도구 | 지금(환경 변수) | `oort` 배포 뒤 |
|---|---|---|
| Claude Code | `add-json` 또는 `.mcp.json` | `oort mcp` (`--help` 확인) |
| Codex CLI | `--bearer-token-env-var` 또는 `config.toml` | `oort mcp` (`--help` 확인) |
| Grok Build | 아직 안내하지 않아요 | 아직 안내하지 않아요 |
| Antigravity | 아직 안내하지 않아요 | `oort mcp` (`--help` 확인) |

### 명령줄 도구 없이 붙이기 {partial}

지금 바로 쓸 수 있는 길이에요. 먼저 터미널에서 아래 한 줄을 실행해 연결 값을 환경 변수 `OORT_TOKEN`에 넣어요. 입력한 값은 화면과 터미널 기록에 남지 않아요(bash와 zsh 기준).

```sh
read -rs OORT_TOKEN && export OORT_TOKEN
```

붙여 넣고 Enter를 누른 뒤, 같은 터미널에서 코딩 도구를 실행해요. 환경 변수는 그 터미널에서 띄우는 다른 프로그램에도 전달되므로 다 쓰고 나면 터미널을 닫아 주세요.

Claude Code는 먼저 `claude mcp list`로 `oort` 이름이 비어 있는지 확인한 뒤, 아래 한 줄로 프로젝트 설정(`.mcp.json`)에 환경 변수 참조만 적어요. 작은따옴표를 그대로 써야 `${OORT_TOKEN}`이 셸에서 풀리지 않고 참조 글자 그대로 저장돼요.

```sh
claude mcp add-json --scope project oort '{"type":"http","url":"<서버 주소>/v1/mcp/me","headers":{"Authorization":"Bearer ${OORT_TOKEN}"}}'
```

이 명령이 저장하는 `.mcp.json` 모양은 설정 카드가 보여 주는 것과 같아요. 파일에 토큰 값은 없지만 서버 주소가 들어가므로 저장소에 커밋하지 말아 주세요.

Codex CLI는 먼저 `codex mcp list`로 `oort` 이름이 비어 있는지 확인한 뒤, 환경 변수 값 대신 변수 이름만 넘겨요.

```sh
codex mcp add oort --url <서버 주소>/v1/mcp/me --bearer-token-env-var OORT_TOKEN
```

주의: 이전 실측에서 `codex mcp add`와 `codex mcp remove`가 `~/.codex/config.toml`을 통째로 다시 쓰면서 무관한 줄이 빠진 적이 있어요. 기존 설정을 지키려면 실행 전에 `~/.codex/config.toml`을 백업하거나, 설정 카드 안내처럼 아래 세 줄을 직접 더해 주세요.

```toml
[mcp_servers.oort]
url = "<서버 주소>/v1/mcp/me"
bearer_token_env_var = "OORT_TOKEN"
```

Grok Build와 Antigravity는 지금 방식(명령줄 도구 없이 HTTP로 붙이기)을 아직 안내하지 않아요. Antigravity의 `agy mcp add --help`에는 인자로 헤더를 넣는 `--header`만 있고 환경 변수 참조 방식이 확인되지 않았어요. Grok Build는 이번 환경에서 도움말과 비밀 없는 HTTP 방식을 확인하지 못했어요.

### oort 명령줄 도구로 붙이기 {planned}

`oort` 명령줄 도구(`oort-cli`)는 저장소에 소스가 있지만 아직 맥 앱 동봉이나 내려받기로 배포되지 않았어요. 배포된 뒤에는 두 가지로 써요.

| 무엇을 하나 | 로그인 | 도구에 넣는 명령 |
|---|---|---|
| 내 계정으로 어느 폴더에서나 읽고 보내기 | `oort login --server <서버 주소>` | `oort mcp --tool <도구> --anywhere` |
| 저장소 하나를 프로젝트에 붙이기 | 그 폴더에서 `oort login --here --server <서버 주소>` | `oort mcp --tool <도구>` |

`oort mcp`만 적으면 붙인 폴더에서만 통해요. 붙이지 않은 폴더에서는 도구가 하나도 나오지 않고 서버로 가는 것도 없어요. 저장소 하나를 붙인 일이 다른 폴더에 내 계정을 열지 않게 하려는 거예요. 어느 폴더에서나 쓰려면 `--anywhere`를 스스로 적어요. 붙인 폴더에서는 `--anywhere`가 있어도 붙인 연결을 써요.

아래 세 줄은 어느 폴더에서나 쓰는 꼴이에요. 각 도구의 `--help`로 확인한 명령 꼴이며, 실제 서버와의 왕복 확인은 아직 끝내지 않았어요. 모두 실행 전에 `mcp list`로 `oort` 이름이 이미 있는지 먼저 확인해요.

```sh
claude mcp add --scope user oort -- oort mcp --tool claude_code --anywhere
```

```sh
codex mcp add oort -- oort mcp --tool codex --anywhere
```

```sh
agy mcp add oort oort mcp --tool antigravity --anywhere
```

- Antigravity(`agy`)는 옵션이 있으면 이름 앞에만 쓰고, 같은 이름의 항목이 이미 있으면 덮어쓴다고 도움말에 적혀 있어요. 먼저 `agy mcp list`로 겹치지 않는지 확인해요.
- Grok Build는 도움말과 격리 실측을 확인하지 못해 아직 안내하지 않아요.
- oort 스킬(쓰는 법) 플러그인 묶음 설치 명령은 묶음이 저장소에 확정된 뒤 이 자리에 채워요. 지금은 아직 안내하지 않아요.
- 전에 스스로 지은 `oort`가 있으면 지우거나 새로 지어 주세요. 옛 `oort`는 붙인 폴더를 몰라서 늘 하나의 로그인으로 움직여요. `which -a oort`로 몇 개가 있는지 볼 수 있어요.

### 저장소를 프로젝트에 붙이기 {planned}

저장소 폴더 하나를 프로젝트 하나에 붙여요. 그 폴더와 딸린 워크트리에서 연 도구만 그 프로젝트의 업무를 보고 넘겨요. 메시지는 쓰지 못해요. 저장소 여럿을 한꺼번에 열어도 저마다 자기 프로젝트만 봐요.

맥 앱에서: 업무 › 프로젝트 › 사람과 에이전트의 「내 컴퓨터」에서 「저장소 붙이기」를 눌러요. 폴더와 도구를 고르고 비밀번호를 넣으면 앱이 나머지를 해요. Codex는 앱이 보여 주는 세 줄을 `~/.codex/config.toml`에 한 번만 넣어요.

터미널에서: 설정에서 그 프로젝트로 좁힌 연결을 만들고, 저장소의 맨 위 폴더에서 붙여요. 값은 표준입력으로만 받아요.

```sh
pbpaste | oort login --here --server <서버 주소> --with-token
```

도구에는 컴퓨터마다 한 번만 넣어요.

```sh
claude mcp add --scope user oort -- oort mcp --tool claude_code
```

```sh
codex mcp add oort -- oort mcp --tool codex
```

- 붙인 폴더는 `oort attached`로 봐요. 떼려면 앱에서 「떼기」를 누르거나 그 폴더에서 `oort logout --here`를 쳐요.
- 붙이거나 뗀 뒤에는 열어 둔 도구를 새로 열어요.
- 저장소의 `.mcp.json`이나 그 폴더의 설정에 `oort`라는 항목이 따로 있으면 Claude Code는 그것을 먼저 써요. 그 저장소에서 `claude mcp list`로 보고, 필요 없으면 스스로 지워 주세요. 앱은 그 항목을 읽지도 고치지도 않아요.
- 맥 앱을 지우기 전에 붙인 폴더를 먼저 떼 주세요. 앱을 지우면 도구의 항목이 부를 `oort`도 함께 없어져요. 남은 연결은 설정의 연결 목록에서 지울 수 있어요.

## 붙여 넣을 프롬프트 {partial}

아래 프롬프트에서 `<서버 주소>`만 팀의 oort 서버 주소(예: `https://team.example.com`)로 바꾼 뒤 코딩 도구에 붙여 넣어요. 코딩 도구가 명령을 실행할 때마다 물어보는 허락 창을 확인하고 승인해 주세요. 두 프롬프트 모두 비밀 값을 넣지 않고, 설정 파일을 직접 고치지 않으며, 같은 이름의 항목을 덮어쓰지 않고, 실패하면 즉시 멈추도록 적었어요.

아직 격리된 시험 서버와 시험 계정에서 실제 코딩 도구로 프롬프트를 끝까지 실행한 기록은 없어요.

### 프롬프트 1: oort 명령줄 도구가 있을 때 {planned}

`oort` 명령줄 도구가 설치된 환경에서 써요.

```text
oort(우리 팀 메신저)를 이 코딩 도구에 연결해 줘. 아래 차례대로 하고, 한 단계라도 실패하면 거기서 멈추고 무엇이 실패했는지만 알려 줘.

지킬 것
- 토큰이나 비밀번호를 나에게 묻지 마. 화면, 파일, 명령 인자에 적지도 마. 로그인은 브라우저에서 내가 직접 해.
- 도구의 설정 파일을 직접 고치지 말고, 이 도구의 공식 명령만 써.
- oort라는 이름의 MCP 항목이 이미 있으면 덮어쓰지 말고 거기서 멈춰서 나에게 물어봐.
- 한 단계라도 실패하면 바로 멈추고 실패한 이유만 알려 줘.

차례
1. oort --version으로 명령줄 도구가 있는지 확인해. 없으면 거기서 멈추고 oort 명령줄 도구가 아직 설치되지 않았다고 알려 줘.
2. oort whoami를 돌려. 로그인이 필요하다고 나오면 oort login --server <서버 주소>를 돌리고, 내가 브라우저에서 승인할 때까지 기다려.
3. 이 도구의 공식 MCP 목록 명령(claude mcp list, codex mcp list, agy mcp list)으로 oort 항목이 이미 있는지 먼저 확인해. 이미 있으면 덮어쓰지 말고 멈춰서 나에게 물어봐.
4. oort 항목이 없으면 이 도구에 맞는 공식 명령 한 줄로 더해. 아래에 없는 도구는 아직 안내하지 않으니 멈추고 알려 줘.
   - Claude Code: claude mcp add --scope user oort -- oort mcp --tool claude_code --anywhere
   - Codex CLI: codex mcp add oort -- oort mcp --tool codex --anywhere
   - Antigravity: agy mcp add oort oort mcp --tool antigravity --anywhere
5. 새 세션에서 oort_me_whoami 도구를 불러 연결을 확인하고, 내가 누구로 어떤 범위로 붙었는지 한 줄로 알려 줘.
```

### 프롬프트 2: 명령줄 도구가 없을 때 {partial}

먼저 사람이 설정 › 앱·연결 › 명령줄·AI 도구에서 연결을 만들고, 터미널에서 `read -rs OORT_TOKEN && export OORT_TOKEN`으로 값을 넣은 뒤 그 터미널에서 Claude Code나 Codex CLI를 띄워요. Codex CLI를 쓴다면 실행 전에 `~/.codex/config.toml`을 백업해 두세요. 그다음 아래 프롬프트를 붙여 넣어요.

```text
oort(우리 팀 메신저)를 이 코딩 도구에 연결해 줘. 토큰은 이미 환경 변수 OORT_TOKEN에 들어 있어. 아래 규칙과 차례대로 하고, 한 단계라도 실패하면 거기서 멈추고 무엇이 실패했는지만 알려 줘.

지킬 것
- 토큰이나 비밀번호를 나에게 묻지 마. 환경 변수 OORT_TOKEN의 값을 읽거나 출력하거나 파일, 명령 인자에 적지도 말고, 변수 이름이나 참조 표기만 써.
- 도구의 설정 파일(.mcp.json, ~/.codex/config.toml 등)을 직접 고치지 말고, 이 도구의 공식 명령만 써.
- oort라는 이름의 MCP 항목이 이미 있으면 덮어쓰지 말고 거기서 멈춰서 나에게 물어봐.
- 한 단계라도 실패하면 바로 멈추고 실패한 이유만 알려 줘.

차례
1. 이 도구의 공식 MCP 목록 명령(claude mcp list 또는 codex mcp list)으로 oort 항목이 이미 있는지 먼저 확인해. 이미 있으면 덮어쓰지 말고 멈춰서 나에게 물어봐.
2. oort 항목이 없으면 이 도구에 맞는 공식 명령 한 줄로 더해. 아래에 없는 도구(Grok Build, Antigravity 등)는 아직 비밀 없이 붙이는 길을 안내하지 않으니 멈추고 알려 줘.
   - Codex CLI: codex mcp add oort --url <서버 주소>/v1/mcp/me --bearer-token-env-var OORT_TOKEN
   - Claude Code: claude mcp add-json --scope project oort '{"type":"http","url":"<서버 주소>/v1/mcp/me","headers":{"Authorization":"Bearer ${OORT_TOKEN}"}}'
     (작은따옴표를 그대로 써서 ${OORT_TOKEN}이 셸에서 풀리지 않게 해.)
3. 새 세션에서 oort_me_whoami 도구를 불러 연결을 확인하고, 내가 누구로 어떤 범위로 붙었는지 한 줄로 알려 줘.
```

## 끊기 {partial}

연결을 끊으려면 서버 쪽 자격을 지워요. 설정 화면과 비밀번호 변경으로 끊기는 지금 바로 쓸 수 있고, 지우면 되돌릴 수 없으며 그 연결을 쓰던 도구는 다음 요청부터 바로 끊겨요.

- 설정 › 앱·연결 › 명령줄·AI 도구의 「연결 목록」에서 해당 연결의 「지우기」를 눌러요.
- 비밀번호를 바꾸면 내 계정의 모든 개발자 연결이 함께 끊겨요.
- 앱에서 로그아웃해도 개발자 연결은 끊기지 않아요. 쓰지 않는 연결은 목록에서 따로 지워 주세요.
- `oort` 명령줄 도구가 배포된 뒤에는 `oort logout`으로 서버에서 그 연결만 끊고 로컬 자격을 지울 수 있어요. 붙인 폴더의 연결은 그대로이고, 그 폴더에서 `oort logout --here`로 따로 떼요.

코딩 도구에 등록한 항목도 지우려면 도구별 공식 제거 명령을 써요. 아래 세 줄은 `--help`로 확인한 명령 꼴이며 격리 실측 전이에요.

```sh
claude mcp remove --scope project oort
```

```sh
codex mcp remove oort
```

```sh
agy mcp remove oort
```

- Claude Code에서 사용자 범위(`--scope user`)로 넣었다면 `--scope user`로 지워요.
- Codex CLI는 `~/.codex/config.toml`을 다시 쓸 수 있으므로 실행 전에 백업해 두세요.
- Grok Build의 제거 명령은 아직 안내하지 않아요.
- 환경 변수 `OORT_TOKEN`을 넣었던 터미널은 `unset OORT_TOKEN`을 실행하거나 창을 닫아요.

## 관리자가 정하는 것 {partial}

- 지금 이 판에서는 워크스페이스 스위치 「명령줄·AI 도구 접근」이 서버 코드에 `admins`(소유자와 관리자만 허용)로 고정돼 있어요. 일반 멤버, 게스트, 에이전트 멤버는 아직 연결을 만들거나 쓸 수 없어요.
- 소유자와 관리자는 설정 › 앱·연결 › 명령줄·AI 도구의 「연결 목록」에서 「전체」 보기로 워크스페이스의 연결 목록을 볼 수 있어요. 화면의 전체 보기는 읽기 전용이에요.
- 역할이 내려가거나 정지, 제거, 탈퇴가 일어나면 다음 요청부터 바로 거절돼요.
- 예정된 기능(아직 이 판에 없음): 소유자와 관리자가 워크스페이스 스위치 「명령줄·AI 도구 접근」을 `admins`, `members`, `off` 사이에서 바꾸는 설정(`off`나 `admins`로 좁히면 영향받는 연결을 같은 트랜잭션에서 폐기), 그리고 관리자가 다른 멤버의 연결을 화면에서 끊는 기능.

## 알아 둘 위험

- 읽은 글에 심긴 지시(프롬프트 주입): 채널 글이나 인박스에 담긴 문장이 코딩 도구를 원치 않는 행동으로 유도할 수 있어요. 꼭 필요할 때만 「읽기 + 보내기」를 고르고, 가능하면 「고른 채널만 쓰기」로 범위를 좁혀 두세요.
- 승인 없는 즉시 전송: 「읽기 + 보내기」 연결의 `oort_me_post`는 확인 카드 없이 내 이름으로 바로 전송해요. 글 고치기와 지우기 도구는 없어요. 보낸 글에는 서버가 `sent_via = 'dev'` 표식을 남기고, 에이전트를 멘션하면 사람이 보낼 때처럼 에이전트가 깨어나요.
- 환경 변수 노출: `OORT_TOKEN`을 넣은 터미널에서 실행하는 다른 프로그램도 그 환경 변수를 읽을 수 있어요. 작업이 끝나면 터미널을 닫고, `.mcp.json`이나 토큰 값을 저장소나 대화에 올리지 마세요.
- 도구 설정 파일 변경: 이전 실측에서 `codex mcp add`와 `codex mcp remove`가 `~/.codex/config.toml`을 다시 쓴 적이 있고, `agy mcp add`는 같은 이름이 있으면 덮어써요. 명령을 돌리기 전에 목록을 확인하고 설정 파일을 백업해 두세요.
- 호출 제한과 감사 기록: 요청에는 연결당 분당 240회, 멤버당 분당 480회, 쓰기 연결당 분당 30회 한도가 걸려요. 수락된 요청마다 감사 기록(`auth.dev_token.used`)이 남고, 메시지 본문과 비밀 값은 감사 기록에 들어가지 않아요.
