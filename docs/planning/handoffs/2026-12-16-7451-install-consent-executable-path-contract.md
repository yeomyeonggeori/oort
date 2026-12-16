# 설치 허락 화면(S12) 실행 파일 · 헬퍼 경로 출처 계약 (`mcp-E9`, #7451)

- **작성일**: 2026-12-16 (`track/engine`, 기준 `adbc536dc`; UXUI 트랙 `#7187` 대조 기준 `origin/track/uxui@465a4ad69`)
- **계획 칸**: `mcp-E9` (묶음 `v0.1.48`, `docs/planning/ENGINE_HANDOFF.md` **A-53**)
- **근거 결정**: [ADR-0190](../../adr/0190-local-terminal-lane.md) 증보 2026-12-11 **D3-j · D3-k 1~6 · 허락 화면 1~2** (Accepted 2026-12-15, 채택 `#7444`), [ADR-0216](../../adr/0216-oort-cli-terminal-access.md) 증보 D30 · I-15 · T30, [ADR-0228](../../adr/0228-agent-execution-model-access-and-vault.md) 증보 2026-12-10 A2 · A6
- **화면 장면**: Claude Code S12 (12-15 확정 · 이 칸의 화면 변경은 없음)
- **범위 밖 (Out of scope)**: 경로를 서버에 보내기 · 앱 셸 프로덕션 구현 · 자동 실행

---

## 1. 결론 요약 (선행 맥 셸 보완 필요)

1. **현재 맥 앱 탐색 결과(`detect_local_harnesses`)는 도구 넷 모두에 실행 파일 경로를 제공하지 않는다.** 응답은 `{ id, installed, auth }` 세 필드뿐이며, 경로 · 버전 · 계정 · 출력은 웹뷰로 넘기지 않는다(ADR-0190 D3-a·D3-b, ADR-0228 A6).
2. **현재 맥 앱 셸의 어느 Tauri 명령도 웹뷰에 `claude` 실행 파일 절대 경로 또는 서명된 앱 안의 헬퍼 절대 경로를 돌려주지 않는다.**
3. **따라서 S12 허락 화면 구현 전에 맥 셸 보완(읽기 전용 미리보기 명령 추가)이 선행되어야 한다.** 실제 경로를 제공받지 못한 상태에서 `/opt/homebrew/bin/claude`, `/usr/local/bin/claude`, `/Applications/oort.app/Contents/MacOS/oort` 같은 **예시 경로로 대체해 표시하는 것은 금지**하며, 경로를 얻지 못하면 즉시 수동 안내(`manual`)로 남긴다.
4. **표시 경로와 실행 경로의 단일 출처는 이미 셸 내부에 존재한다.** 맥 앱이 도구를 찾는 함수(`harness_path::find_on_path("claude", &search_path)`)와 CLI 등록 명령을 실행하는 함수(`agent_port::connect` 및 향후 D3-j 실행기)가 같은 해석기와 검색 경로(`harness_path::current_search_path()`)를 사용한다.

---

## 2. 도구 넷의 탐색 결과 경로 제공 여부

> 트랙 상태 구분: `track/engine` HEAD(`adbc536dc`)의 `clients/desktop/src-tauri/src/harness_status.rs`에는 `STATUS_COMMANDS` 2종(`claude`, `codex`)만 반영되어 있다. 4종 확장(`grok`, `antigravity` → 실행 파일 `agy`)은 UXUI 트랙 `#6494` · `#7187`(`origin/track/uxui@465a4ad69`, 커밋 `bcfb7b718`)에 랜딩되어 있으며 승격·동기화 전이다. 두 트랙 모두 `LocalHarnessProbe` 와이어 타입은 `{ id, installed, auth }` 3필드로 동일하며 경로 필드가 0개다.

| 도구(화면 이름) | 식별자 (`id`) | 찾는 실행 파일 (`program`) | `track/engine` (`adbc536dc`) | `track/uxui` `#7187` (`465a4ad69`) | 탐색 결과 경로 제공 여부 | D3-j 설치 돕기 대상 |
|---|---|---|---|---|---|---|
| **Claude Code** | `claude` | `claude` | `STATUS_COMMANDS` (`claude auth status`) | `STATUS_COMMANDS` (`claude auth status`) | **미제공** — 내부에서 `harness_path::find_on_path("claude", search_path)`로 절대 경로를 찾으나 `LocalHarnessProbe`는 `{ id, installed, auth }`만 반환 | **대상 (유일)** — 단 맥 셸 경로 미리보기 보완 선행 |
| **Codex CLI** | `codex` | `codex` | `STATUS_COMMANDS` (`codex login status`) | `STATUS_COMMANDS` (`codex login status`) | **미제공** — `find_on_path("codex", search_path)` 내부 사용 후 폐기, 응답 3필드만 반환 | **비대상** (D3-j 닫힘, 수동 안내 전용) |
| **Grok Build** | `grok` | `grok` | 미반영 (UXUI 동기화 대기) | `INSTALL_ONLY_TOOLS` (실행 0회, `find_on_path(...).is_some()`) | **미제공** — 존재 여부 `bool`만 반환, `auth: "unknown"` 고정 | **비대상** (D3-j 닫힘, 수동 안내 전용) |
| **Antigravity** | `antigravity` | `agy` | 미반영 (UXUI 동기화 대기) | `INSTALL_ONLY_TOOLS` (실행 0회, `find_on_path(...).is_some()`) | **미제공** — 존재 여부 `bool`만 반환, `auth: "unknown"` 고정 | **비대상** (D3-j 닫힘, 수동 안내 전용) |

### 기타 맥 앱 셸 명령 대조 (`clients/desktop/src-tauri/src/lib.rs`)

- `detect_hosted_agents`: `{ id, bundlePresent, processRunning }` — 경로 미제공.
- `agent_port_device`: `{ deviceId, deviceLabel }` — 경로 미제공.
- `agent_port_connect`: `{ outcome: "connected" } | { outcome: "manual", reason }` — 내부에서 `find_on_path("claude", ...)`와 `current_exe()` → `canonicalize` → `helper_location_ok`를 쓰나 웹뷰에 경로를 돌려주지 않음.
- `work_host_status`: `adapters: [{ key, executable, found }]` — `ADAPTERS`(`claude-agent-acp`, `codex-acp`)를 `harness_path::find_on_path`로 조회해 **어댑터를 찾았을 때(`found: true`)는 ACP 어댑터의 절대 경로**를, **못 찾았을 때(`found: false`)만 고정 이름(`"claude-agent-acp"`, `"codex-acp"`)**을 반환한다(`work_host.rs:63-67,135-141,310-324,729-735,1315-1316`). 이 값은 원격 작업용 ACP 어댑터 경로이며 S12의 `claude` 도구 실행 파일 경로나 서명된 앱 안의 `oort` 헬퍼 경로로 쓸 수 없으므로, 두 경로를 제공할 맥 셸 보완이 필요하다는 결론은 그대로다.

---

## 3. Claude Code 표시 경로와 실행 경로 일치 사례 (1건 대조)

### 3.1 단일 해석 경로 구조
맥 앱 셸에서 `claude` 실행 파일은 아래 단일 경로로 해석된다.

1. 검색 경로 생성: `harness_path::current_search_path()` = 상속 `PATH` 우선 + 고정 홈 설치 폴더(`~/.local/bin`, `~/.bun/bin`, `~/.npm-global/bin`, `~/.volta/bin`, `~/.asdf/shims`, `~/.local/share/mise/shims`, `fnm` 기본 alias) + 시스템 폴더(`/opt/homebrew/bin`, `/usr/local/bin`) + Node 버전 관리자 `bin`(최신 버전 우선). 절대 경로만 유지하고 중복을 제거하며 로그인 셸을 띄우지 않는다(`harness_path.rs:107-130`).
2. 파일 탐색: `harness_path::find_on_path("claude", &search_path)` — 맨 이름(`/`·`\`·`..`·`.` 거부)에 대해 `search_path`의 절대 경로 디렉터리를 차례로 훑어 첫 번째 실행 가능 일반 파일(`is_file() && mode & 0o111 != 0`)을 `Option<PathBuf>`로 반환한다(`harness_path.rs:165-186`).
3. 실행: `agent_port.rs`의 `connect` (`:565`) · `disconnect` (`:634`) · `retire_legacy` (`:698`)와 `harness_status.rs`의 `probe_with` (`:177`)가 모두 같은 `harness_path::find_on_path("claude", search_path)` 결과를 `Command::new(program)`에 셸 없이 직접 넘긴다(`if !program.is_absolute() { return None; }`, `Stdio::null()` 3종).

### 3.2 대조 사례 1건 (격리 단위 시험 고정)
시험: `clients/desktop/src-tauri/src/agent_port.rs` — `agent_port::tests::fake_cli::claude_display_path_matches_executed_binary_and_stays_distinct_from_helper`

| 항목 | 대조 값 (임시 격리 샌드박스) | 확인 결과 |
|---|---|---|
| `search_path` 입력 | `<sandbox>/bin-first:<sandbox>/bin-second` (두 폴더 모두 실행 가능한 `claude` 배치; `bin-second/claude`는 미끼 표식 기록) | 첫 항목이 우선 선택되어야 함 |
| 표시용 해석 경로 (`harness_path::find_on_path("claude", &search_path)`) | `<sandbox>/bin-first/claude` (절대 경로) | `Some(<sandbox>/bin-first/claude)` |
| 실제 실행된 바이너리 (`agent_port::connect` 실행 시 가짜 `claude`가 기록한 `$0`) | `<sandbox>/bin-first/claude` | **표시 경로와 바이트 단위 일치** · `bin-second/claude` 실행 0건 |
| 헬퍼 경로 (`add-json`의 `headersHelper` 앞머리) | `<sandbox>/TestOort.app/Contents/MacOS/oort` (또는 `0700` 폴더의 `oort`) | **도구 실행 파일 경로와 서로 다른 별개 경로** (`headersHelper`에 `claude` 경로 혼입 0건) |
| 기존 탐색 응답 (`harness_status::probe_one` JSON) | `{"id":"claude","installed":true,"auth":"logged_in"}` | 키 정확히 3개 — **경로 키 0개** (선행 셸 보완 필요 근거) |

> 대조 범위: 위 시험은 미리보기와 실행 사이 두 파일이 그대로인 정적 1건 대조다(`agent_port.rs:1474-1560`). 검색 경로 순서가 바뀌어 같은 함수를 다시 불렀을 때 첫 파일이 달라지는 경우(`harness_path.rs:107-129,158-177`)는 §6의 셸 보관 · 재대조 기준으로 차단하며, 그 드리프트 양상은 `re_resolving_claude_on_changed_search_dirs_shifts_target_unless_compared_to_stored_preview` 시험으로 고정하고 셸 구현 이슈에서 「미리보기-확인 경로 동일(양성) vs 경로 변경 · 기록 없음(음성)」 짝 시험으로 마감한다.

---

## 4. 두 경로의 구분 — 도구 실행 파일 vs 서명된 앱 안의 헬퍼 경로

허락 화면 1번(어느 도구인가)과 2번(실행할 명령 글자 그대로)에 들어가는 두 경로는 출처 · 역할 · 검증 규칙이 서로 다르며 절대 섞거나 치환하지 않는다.

| 구분 | ① 도구 실행 파일 경로 (`claude`) | ② 서명된 앱 안의 헬퍼 경로 (`oort` helper) |
|---|---|---|
| **역할** | 맥 앱이 `Command::new(program)`으로 셸 없이 실행하는 외부 CLI 바이너리 | `claude mcp add-json`의 JSON `headersHelper`에 등록되어, Claude Code가 `/v1/mcp/me`에 연결할 때마다 호출해 `{"Authorization":"Bearer ..."}` 1줄을 표준출력으로 내는 oort 실행 파일 |
| **허락 화면 자리** | **항목 1** (도구 이름 「Claude Code」와 이 맥에서 찾은 실행 파일 절대 경로) + **항목 2** 명령 맨 앞 실행 파일 | **항목 2** 명령 안 JSON의 `"headersHelper":"<헬퍼 절대 경로> me <연결 id 자리>"` |
| **출처 (Rust)** | `harness_path::find_on_path("claude", &harness_path::current_search_path())` | `std::env::current_exe()` → `std::fs::canonicalize()` |
| **검증 규칙** | 맨 이름(`claude`)만 허용 · 검색 디렉터리 절대 경로만 허용 · 일반 파일 + 실행 비트(`0o111`) · 실행 직전 `program.is_absolute()` 재확인 | `helper_path_chars_ok`: `/` 시작, `/../`·`/..` 금지, 문자 `[A-Za-z0-9/._-]`만 허용(공백·`'`·`"`·`$`·`` ` ``·`;` 금지)<br>`helper_location_ok`: 심볼릭 링크 거부(`symlink_metadata().is_file()`), group/other 쓰기 비트(`0o022`) 금지, `<name>.app/Contents/MacOS/<exe>` 번들 경로(조상 폴더 전부 실디렉터리·world-writable 금지·root/본인 외 group-writable 금지) **또는** 본인 소유 `0700` 폴더 |
| **실패 시 동작** | `manual` (`cli_missing`), 예시 경로 대체 금지, 연결 생성 0 · CLI 실행 0 | `manual` (`helper_path_not_allowed`), 예시 경로 대체 금지, 연결 생성 0 · CLI 실행 0 |
| **서버 전송** | **0건** | **0건** |

> 참고: D3-j의 `headersHelper` 인자는 `<헬퍼 절대 경로> me <연결 id>`다(`me` 고정 낱말 + 소문자 UUID). 기존 D3-h 에이전트 문 헬퍼(`<헬퍼 절대 경로> <에이전트 멤버 id>`)와 인자 수·첫 낱말·저장소 폴더를 분리한다(ADR-0190 D3-j 641행).

---

## 5. 실패 · 거절 → 수동 안내(`manual`) 표와 보안 불변식

### 5.1 수동 안내 분기표 (연결 만들기 전 판정, 서버 호출 0 · CLI 실행 0 · 예시 경로 0)

| 경우 | 검증 지점 | 결과 | 비고 |
|---|---|---|---|
| **찾지 못함** (`claude` 미설치 또는 실행 비트 없음) | `harness_path::find_on_path("claude", &search_path) == None` | `manual` (`cli_missing`) | 앱이 도구를 설치하지 않음. 예시 경로 대체 금지 |
| **상대 경로 — 검색 `PATH` 항목** (`relative/bin`) | `harness_path::search_path` / `find_on_path`의 `.filter(\|d\| d.is_absolute())` | 무시 → `None` → `manual` (`cli_missing`) | 작업 디렉터리 기준 상대 탐색 불가 |
| **상대 경로 — 프로그램 이름** (`./claude`, `../claude`) | `harness_path::find_on_path`의 `'/'`·`'\\'`·`".."`·`"."` 거부 | `None` → `manual` | 맨 이름 외 경로 주입 불가 |
| **상대 경로 — 실행 직전 방어** | `run_exit_only` / `run_status`의 `if !program.is_absolute()` | `None` → `manual` | 이중 방어선 |
| **상대 경로 — 헬퍼 경로** (`relative/oort`) | `helper_path_chars_ok` (`starts_with('/')`) | `false` → `manual` (`helper_path_not_allowed`) | `headersHelper` JSON 미생성 |
| **유효하지 않은 헬퍼 경로 — 금지 문자** (공백·`'`·`"`·`$`·`` ` ``·`;`·`/../`) | `helper_path_chars_ok` (`[A-Za-z0-9/._-]` 닫힌 문자집합) | `false` → `manual` (`helper_path_not_allowed`) | Claude Code가 셸 명령처럼 해석할 위험 차단 |
| **유효하지 않은 헬퍼 경로 — 심볼릭 링크 · 쓰기 가능 권한 · 비허용 위치** | `helper_location_ok` (`symlink_metadata`, `mode & 0o022 == 0`, `.app/Contents/MacOS/` 조상 폴더 검사 또는 본인 `0700` 폴더) | `false` → `manual` (`helper_path_not_allowed`) | 타 계정·느슨한 폴더의 바이너리 바꿔치기 차단 |
| **D3-j 추가 사전 차단** (옛 정리 표식 `legacy-retired-v1` 없음 · 비루프백 평문 `http` 오리진) | D3-j 실행 전 판정(ADR-0190 656·671행) | `manual` | 연결 생성 전 차단 |
| **D3-j 미리보기 기록 없음 · 경로 변경** (미리보기와 확인 사이 `executablePath` 또는 `helperPath` 불일치) | D3-j 확인 시 셸 보관 미리보기 대조(§6.3, ADR-0190 643·671·689~690행) | `manual` (`preview_missing` / `preview_path_changed`) | 연결 생성 0 · CLI 실행 0 · 화면에서 경로를 돌려받지 않음 |

### 5.2 서버 수집 0건 · 화면 입력 필드 0개
- **서버 수집 0건**: `server-rust/`와 `docs/api/openapi.yaml` 전수 확인 결과, 로컬 도구 실행 파일 경로 · 헬퍼 경로 · `headersHelper` 문자열을 받거나 저장하는 라우트 · DTO 필드 · DB 열은 **0개**다. 향후 D3-j 연결 생성(`POST /v1/workspaces/{ws}/dev-access/credentials` 등 기존 연결 만들기 길)에도 로컬 경로를 싣지 않는다.
- **화면 입력 필드 0개**: S12 허락 화면은 셸이 내려준 검증 결과를 **읽기 전용**으로만 표시한다(허락 화면 1~2). 실행 파일 경로 · 헬퍼 경로 · 명령 문자열 · 인자 · JSON을 사용자가 입력하거나 편집하는 필드는 **0개**다.
- **IPC 경계 (ADR-0190 D3-k #2)**: 웹뷰가 D3-j 미리보기 및 실행 명령에 건네는 값은 닫힌 도구 enum(`claude_code`) 하나뿐이며, 요청 구조체는 `#[serde(deny_unknown_fields)]`로 `executablePath` · `claudePath` · `helperPath` · `headersHelper` · `args` · `argv` · `command` · `url` · `json` · `connectionId` 등 모든 추가 필드를 거절한다. (기존 `agent_port::ConnectRequest`의 `deny_unknown_fields` 차단도 `connect_request_rejects_executable_or_helper_path_and_args_fields` 시험으로 확인했다.)

---

## 6. 선행 작업 — UXUI / 맥 앱 셸 보완 계약 (S12 착수 전 필수)

현재 맥 앱 셸은 실제 경로를 웹뷰에 제공하지 못하므로, **S12 허락 화면이 실제 경로를 그리기 전에 아래 맥 셸 보완 칸이 선행되어야 한다.**

1. **`detect_local_harnesses` 계약은 건드리지 않는다.** 4도구의 `{ id, installed, auth }` 3필드 계약(ADR-0228 A6)을 유지해 온보딩 · 내 도구 화면에 경로가 불필요하게 흐르지 않게 한다.
2. **D3-j 전용 읽기 미리보기 명령을 추가한다** (전용 capability 파일, `webviews: ["main"]`, `remote` 없음, CLI 실행 0회, 서버 호출 0회):
   - 입력: 닫힌 객체 `{ tool: "claude_code" }` (`#[serde(deny_unknown_fields)]`). 그 밖의 도구(`codex` · `grok` · `antigravity`)와 모든 추가 필드는 거절.
   - 내부 판정(실행 명령과 **같은 단일 함수** 공유):
     1. `claude` 경로 = `harness_path::find_on_path("claude", &harness_path::current_search_path())`
     2. 헬퍼 경로 = `std::env::current_exe()` → `std::fs::canonicalize()` → `helper_location_ok(&exe, current_uid())`
     3. 앱이 연 서버 오리진 검증(`https` 또는 루프백 `http` → `<origin>/v1/mcp/me`) 및 옛 정리 표식(`legacy-retired-v1`) 확인
   - 셸 보관(미리보기 핀): 모두 통과하면 **셸 내부 상태에 해당 미리보기의 두 검증 경로 `(executablePath, helperPath)`를 보관**한다. 실패한 미리보기는 기존 보관 기록을 비워 오래된 경로가 남지 않게 한다.
   - 출력:
     - 모두 통과: `{ outcome: "ready", tool: "claude_code", executablePath, helperPath, commandPreview }` — `commandPreview`는 D3-j 1번 줄(`"<executablePath>" mcp add-json --scope user oort '{"type":"http","url":"<origin>/v1/mcp/me","headersHelper":"<helperPath> me <connection-id>"}'`)의 표시용 구조(비밀 0글자, 연결 id는 고정 자리표시).
     - 하나라도 실패: `{ outcome: "manual", reason }` (`cli_missing` | `helper_path_not_allowed` | `endpoint_not_allowed` | `legacy_not_retired` | `unsupported_platform` | `unsupported_tool`). 경로 필드 없음, 예시 경로 대체 금지.
3. **확인 시 보관 경로 재대조 · 일치 검증**: `harness_path::find_on_path`를 같은 인자로 다시 불러도 그사이 검색 순서상 앞 폴더에 새 파일이 생기거나 첫 파일이 사라져 뒤 폴더로 밀리면 반환 경로가 바뀔 수 있다(`harness_path.rs:107-129,158-177`). 따라서 사람이 허락 화면의 「연결」을 눌러 확인 명령을 부를 때, **연결을 만들기 전과 CLI 1번 줄을 실행하기 전**에(ADR-0190 671·689~690행) 아래 대조를 반드시 거친다:
   - **화면에서 경로를 돌려받지 않는다.** 확인 명령의 웹뷰 입력은 `{ tool: "claude_code" }` 하나(`#[serde(deny_unknown_fields)]`)를 유지한다(ADR-0190 643행).
   - 셸은 **보관해 둔 해당 미리보기의 `(executablePath, helperPath)` 기록을 꺼내**(1회 소비) 같은 단일 해석기로 다시 구한 `(executablePath, helperPath)`와 각각 정확히 대조한다.
   - **보관 기록이 없거나**, 다시 구한 검증이 실패했거나, **두 경로 중 하나라도 보관 값과 달라졌으면** 서버 연결 생성(서버 호출 0건)과 CLI 실행(실행 0건)을 모두 즉시 멈추고 `manual`(`preview_missing` | `preview_path_changed` | 해당 실패 사유)로 닫는다. 다른 검색 순서의 바이너리로 넘어가거나 예시 경로로 대체하지 않는다.
   - 셸 구현 이슈에서는 미리보기-확인 사이 ① 두 경로 동일(양성), ② 미리보기 기록 없음(음성), ③ `executablePath` 변경(앞 폴더 새 파일 가로채기 · 첫 파일 삭제 후 뒤 폴더 낙하)(음성), ④ `helperPath` 변경(음성)을 짝으로 시험한다.
4. **D3-k 1~10 및 실기기 조건 보존**: 허용 목록 정확히 2줄(D3-h와 별도 카운트), `Stdio::null()` + 종료 코드만, 연결 값의 argv/env/로그/설정 파일 0, 도구 호출(`tools/call`) 401 실기기 확인 전 D3-j 미개방(ADR-0190 626행)을 모두 유지한다.

---

## 7. 미검증 (`runtime-unverified`) 및 되돌리기

- **미검증**:
  - 실제 서명된 macOS `.app` 번들(`/Applications/oort.app/Contents/MacOS/oort`)에서의 `std::env::current_exe()` + `canonicalize` + `helper_location_ok` 실기기 실행(단위 시험은 임시 샌드박스 `.app/Contents/MacOS/oort`로 검증).
  - 실제 `claude` 바이너리(2.1.327 이후 최신 판)와 팀 서버 `/v1/mcp/me` 간 도구 호출 401 왕복(ADR-0190 724행 그대로 구현 칸 완료 조건으로 유지).
  - `#7187` 4도구 탐색 코드(`origin/track/uxui@465a4ad69`)가 `track/engine`과 병합된 트리에서의 동시 실행(`track/engine`에는 아직 승격·동기화 전).
- **되돌리기**: 이 계약 문서, `docs/planning/ENGINE_HANDOFF.md`의 `A-53` 행, 그리고 `clients/desktop/src-tauri/src/agent_port.rs`의 단위 시험 5건을 제거하면 이전 상태로 복귀한다. 프로덕션 코드 · DB 스키마 · OpenAPI 변경은 0건이다.
