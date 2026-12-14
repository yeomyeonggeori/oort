# 워크스페이스 내보내기 형식 메모 — 표마다 zstd로 싼 JSONL + 첨부 목록

> **상태: 제안 — 구현과 ADR 전**
>
> 생성: 2026-12-14 · 이슈: #7338 · 뿌리: 압축 · 파일 관리 조사(2026-12-14) 5.1절 X1 · 5.2절 (라) · 5.3절 및 반론 검토.
> 이 문서는 결정(ADR)이나 구현 스펙이 아니라 **제안 메모**다. 현재 oort에는 워크스페이스 내보내기 API나 CLI가 없다. 구현 칸을 열기 전에, 나중에 바꾸려면 기존 묶음을 전부 다시 써야 하는 뼈대만 먼저 적어 두고, 바꿔 끼울 수 있는 축은 열어 둔다.

---

## 1. 지금 고정할 것과 열어 둘 것

| 구분 | 항목 | 까닭 |
|---|---|---|
| **지금 고정할 뼈대** (바꾸면 기존 묶음을 다시 써야 함) | ① 판 번호 자리 하나(`meta.json`의 `format_version`)<br>② 표마다 한 줄 = 한 기록(`<표>.jsonl.zst`, 헤더 줄 없음)과 정렬 키<br>③ 첨부 목록(`manifest.jsonl`)과 내용 지문 기반 경로(`attachments/<sha256>`, 지문 없음 예외 포함)<br>④ 허용 목록(allowlist) 기반 반출 경계 | 이미 반출된 묶음을 1년·5년 뒤에도 같은 도구로 읽고 변환·복원할 수 있어야 한다. |
| **열어 두는 축** (호환을 깨지 않고 바꿀 수 있음) | ① zstd 압축 단계(예: 기본 `-3`, 장기간 보관용 `-9` 등 — 표준 zstd 프레임이면 읽는 쪽은 동일)<br>② 분석용 사본 형식(예: Parquet·DuckDB DB 파일 — 원본 묶음에서 오프라인 변환으로 파생)<br>③ 내보내기 실행 방식(비동기 잡·스트리밍 생성·스토리지 경유 전달) | 묶음의 논리 계약을 바꾸지 않고도 성능·용량 요구에 따라 언제든 교체할 수 있다. |

---

## 2. 묶음 구조와 파일별 규약

겉 컨테이너는 **무압축 tar**(POSIX PAX 포맷, 확장자 `.tar`)다. 표 파일이 이미 zstd로 압축돼 있고 첨부 바이트 대부분이 PNG·JPEG·PDF·MP4처럼 이미 압축된 바이너리이므로, tar 바깥을 gzip·zstd로 이중 압축하지 않는다. 무압축 tar 덕분에 묶음 안의 특정 표나 첨부 한 건만 스트리밍으로 바로 꺼낼 수 있다.

```text
oort-export-<workspace_slug>-<YYYYMMDDTHHMMSSZ>.tar   (무압축 POSIX PAX tar)
├── meta.json                                         (UTF-8 JSON, 무압축 — 판 번호의 유일한 자리)
├── workspace.jsonl.zst                               (표마다 1파일, zstd로 싼 JSONL)
├── member.jsonl.zst
├── human.jsonl.zst
├── workspace_membership.jsonl.zst
├── agent.jsonl.zst
├── agent_profile.jsonl.zst
├── channel.jsonl.zst
├── membership.jsonl.zst
├── message.jsonl.zst
├── reaction.jsonl.zst
├── message_pin.jsonl.zst
├── message_ref.jsonl.zst
├── message_unfurl.jsonl.zst
├── attachment.jsonl.zst
├── attachment_media.jsonl.zst
├── manifest.jsonl                                    (UTF-8 JSONL, 무압축 — 첨부 목록)
└── attachments/
    ├── <sha256>                                      (내용 지문이 있는 첨부 바이트, 64자리 소문자 hex)
    └── <attachment_id>                               (내용 지문이 없는 첨부 바이트, UUID v7)
```

### 2.1 `meta.json` — 판 번호의 유일한 자리

**판 번호는 오직 `meta.json` 한 곳에만 둔다.** `<표>.jsonl.zst`나 `manifest.jsonl`의 첫 줄에 판 번호·헤더 레코드를 넣지 않는다. 첫 줄부터 순수 데이터 레코드여야 `zstd -d` 파이프나 DuckDB `read_json`이 헤더를 건너뛰지 않고 바로 읽고, 줄 수가 곧 레코드 수와 일치한다.

| 필드 | 형 | 필수 | 뜻 |
|---|---|---|---|
| `format_version` | 양의 정수 | 필수 | 내보내기 형식 판 번호. 최초 제안판은 `1`. |
| `server_version` | 문자열 | 필수 | 묶음을 만든 oort 서버 판(예: `"v0.1.48"`). |
| `last_migration` | 양의 정수 | 필수 | 내보내기 스냅샷 시점에 DB에 적용된 마지막 `server/Migrations/` 번호(예: `249`). |
| `exported_at` | 문자열(RFC 3339 UTC) | 필수 | 묶음을 만든 시각(예: `"2026-12-14T00:05:00Z"`). |
| `workspace_id` | 문자열(UUID) | 필수 | 이 묶음이 담고 있는 단일 워크스페이스 ID. |
| `tables` | 문자열 배열 | 필수 | 이 묶음에 실린 표 이름의 오름차순 목록. 묶음 루트의 `<표>.jsonl.zst` 파일 집합과 1:1 일치해야 한다. 행이 0건인 허용 표도 0줄을 zstd로 감싼 빈 프레임 `<표>.jsonl.zst`로 남긴다(표 누락과 빈 표를 구분). |

### 2.2 `<표>.jsonl.zst` — 표마다 zstd로 싼 JSONL

- **인코딩**: UTF-8, 줄바꿈은 LF(`\n`, CRLF 금지), **한 줄 = 한 JSON 객체(한 기록)**. JSONL 파일 안에 BOM을 넣지 않는다.
- **시각 표현**: Postgres `timestamptz`는 RFC 3339 UTC 문자열(`"2026-12-14T00:00:00Z"`, 필요 시 소수 초 포함).
- **압축**: 표준 zstd 프레임(RFC 8878). 압축 단계는 열어 둔다(권장 기본 `-3`).
- **정렬 키**: 같은 스냅샷에서 항상 같은 순서가 나오도록 표마다 결정적 정렬 키를 고정한다. 특히 **`message.jsonl.zst`는 `(channel_id ASC, seq ASC)`** 로 정렬한다.

| 파일 | 정렬 키 | 비고 |
|---|---|---|
| `workspace.jsonl.zst` | `id ASC` | 단일 워크스페이스 1행 |
| `member.jsonl.zst` | `id ASC` | 사람(`human`) · 에이전트(`agent`) 공통 명부 |
| `human.jsonl.zst` | `member_id ASC` | 사람 멤버 허용 열만(`password_hash` 제외) |
| `workspace_membership.jsonl.zst` | `member_id ASC` | 워크스페이스 역할 원장(ADR-0128) |
| `agent.jsonl.zst` | `member_id ASC` | 에이전트 허용 메타만(`base_url` 등 제외) |
| `agent_profile.jsonl.zst` | `agent_member_id ASC` | 에이전트 프로필 허용 열만 |
| `channel.jsonl.zst` | `id ASC` | 공개·비공개·DM·그룹 DM |
| `membership.jsonl.zst` | `(channel_id ASC, member_id ASC)` | 채널 참여 이력(`left_at` 포함) |
| `message.jsonl.zst` | **`(channel_id ASC, seq ASC)`** | 채널별 gapless 순서 정본(`message.seq`) |
| `reaction.jsonl.zst` | `(message_id ASC, emoji ASC, member_id ASC)` | 메시지 반응 |
| `message_pin.jsonl.zst` | `(channel_id ASC, pinned_at ASC, message_id ASC)` | 채널 고정 글 |
| `message_ref.jsonl.zst` | `(message_id ASC, ordinal ASC)` | 글·채널 참조 |
| `message_unfurl.jsonl.zst` | `(message_id ASC, source_url ASC)` | 링크 미리보기 허용 메타 |
| `attachment.jsonl.zst` | `id ASC` | `status = 'complete'` 첨부 메타(`drive_file_id` 제외) |
| `attachment_media.jsonl.zst` | `attachment_id ASC` | 영상·이미지 크기/길이 메타(`poster_bytes` 제외) |

> `thread` 표는 `message.root_id` · `message.seq` · `message.author_member_id`에서 결정적으로 재계산되는 파생 요약이므로 기본 표 목록에 넣지 않는다.

### 2.3 `manifest.jsonl`과 `attachments/`

`manifest.jsonl`은 묶음에 실리는 첨부의 색인이다(무압축 UTF-8 JSONL, **`attachment_id ASC`** 정렬). 한 줄에 첨부 한 건을 적는다.

| 필드 | 형 | 필수 | 뜻 |
|---|---|---|---|
| `attachment_id` | 문자열(UUID) | 필수 | `attachment.id` |
| `name` | 문자열 | 필수 | 원본 파일 이름(`attachment.name`) |
| `size_bytes` | 0 이상 정수 | 필수 | 첨부 바이트 길이(`attachment.size_bytes`) |
| `mime` | 문자열 | 필수 | MIME 타입(`attachment.mime`) |
| `sha256` | 문자열(64자 소문자 hex) 또는 `null` | 필수 | 첨부 바이트의 SHA-256 **논리 지문 필드**(§5 참조) |
| `path` | 문자열 | 필수 | 묶음 안 상대 경로(`attachments/<sha256>` 또는 `attachments/<attachment_id>`) |

- `attachments/` 아래 바이트 파일은 **무압축 원문 바이트** 그대로 저장한다.
- 경로 탐색 방지를 위해 `path`는 반드시 `attachments/`로 시작하고 `..`이나 추가 하위 디렉터리 구분자(`/`)를 포함할 수 없다.

---

## 3. 판 번호 규칙과 호환성

- **필드를 더하면 같은 판**: 기존 표나 `meta.json` · `manifest.jsonl`에 새 선택 필드를 추가하거나, 새 허용 표 `<새표>.jsonl.zst`를 추가할 때는 `format_version`을 올리지 않는다.
- **뜻을 바꾸거나 필드를 빼면 판을 올림**: 기존 필드의 의미·단위·형(예: RFC 3339 → epoch ms, 정수 → 문자열)을 바꾸거나, 필수 필드를 삭제하거나, 경로 규약(`attachments/<sha256>`)을 바꿀 때는 `format_version`을 올린다(`1 → 2`).
- **읽는 쪽은 모르는 필드를 무시**: 지원하는 `format_version` 안에서는, 읽는 쪽이 알지 못하는 최상위 키·중첩 키·새 표 파일을 만나도 실패하지 않고 무시한다(forward-compatible reader).

---

## 4. 읽는 쪽의 거절 기준 (예시 셋)

읽는 쪽(검사기·변환기·가져오기 도구)은 다음 세 상황에서 모호하게 넘어가지 않고 아래 기준으로 행동한다.

| 상황 | 판정 | 까닭과 권장 동작 |
|---|---|---|
| **1. 지원하지 않는 판 번호**<br>(`meta.json`의 `format_version`이 읽는 쪽 지원 범위를 벗어남, 또는 `meta.json` 누락·손상) | **묶음 전체 거절** | 필드 뜻이나 경로 규약이 달라졌을 수 있어 억지로 읽으면 데이터 왜곡·오해석이 생긴다. 즉시 실패하고 필요한 최소/최대 지원 판 번호를 알린다. |
| **2. `manifest.jsonl`에 있는데 묶음(`attachments/`)에 없는 첨부** | **그 항목만 건너뜀** | 보관소 일시 장애·만료로 일부 첨부를 싣지 못했거나 첨부를 생략한 경량 묶음일 수 있다. 대화 기록과 나머지 유효 첨부는 온전하므로 해당 `attachment_id`를 누락 경고 목록에 기록하고 계속 읽는다. *(호출자가 엄격 모드를 명시한 경우에만 전체 실패로 승격할 수 있다.)* |
| **3. 지문이 바이트와 안 맞는 첨부**<br>(`manifest.jsonl`의 `sha256`이 `null`이 아닌데 실제 `attachments/<sha256>` 바이트의 SHA-256과 다름) | **묶음 전체 거절** | 단순 누락이 아니라 전송·저장 손상 또는 악의적 변조의 직접 증거다. fail-closed 원칙에 따라 그 묶음의 무결성을 신뢰하지 않고 전체를 거절한다. *(재난 구출처럼 손상을 감수하고 텍스트만 꺼낼 때는 운영자가 명시 플래그로 별도 구출 모드를 선택해야 한다.)* |

---

## 5. 지문이 없는 첨부 규칙과 논리 필드 이름

내용 지문이 비어 있는 첨부는 **옛 첨부**(지문 저장 도입 이전 업로드)뿐 아니라 **보관소 어댑터가 업로드·조회 시 지문 값을 주지 않은 새 첨부**에서도 생긴다. 이 경우를 오류로 처리하지 않고 다음 규칙으로 다룬다.

1. **논리 필드 이름 사용**: 이 문서와 묶음 형식(`manifest.jsonl` · `attachment.jsonl.zst`)에서는 지문 필드를 DB 열 이름에 묶지 않고 **논리 필드 이름 `sha256`**으로 적는다. `#7342`에서 DB 열 이름과 내부 저장 형식(예: `bytea` 32바이트)이 굳기 전·후에도 내보내기 형식 계약이 DB 스키마 열 이름에 종속되지 않게 하기 위함이다. JSON 직렬화 값은 64자리 소문자 16진수 문자열 또는 `null`이다.
2. **지문이 있는 첨부**: `manifest.jsonl`의 `sha256`에 64자리 소문자 hex를 적고, 바이트 파일 이름은 `attachments/<sha256>`으로 둔다. 같은 워크스페이스 안에서 같은 지문의 첨부가 여럿이면 바이트 파일 한 벌을 공유한다(워크스페이스 안 중복 제거만 수행하며, 워크스페이스 간 전역 비교는 하지 않는다 — ADR-0231 D1 정합).
3. **지문이 없는 첨부**:
   - `manifest.jsonl`과 `attachment.jsonl.zst`의 `sha256`은 JSON **`null`** 로 적는다.
   - 바이트 파일 이름은 **첨부 id** — `attachments/<attachment_id>`(UUID v7, 36자 하이픈 포함 소문자)로 둔다.
   - 64자리 hex(`^[0-9a-f]{64}$`)와 UUID(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)는 길이와 하이픈 유무로 문법이 완전히 분리되어 이름이 절대 충돌하지 않는다.
   - 읽는 쪽은 `sha256`이 `null`인 항목에 대해 SHA-256 대조를 건너뛰고 `size_bytes`와 실제 바이트 길이 일치 여부만 확인한다.

---

## 6. 허용 목록(Allowlist)과 제외 목록

**내보내기는 철저히 허용 목록 방식이다.** 아래 표에 이름이 없는 표·열·JSON 키는 모두 버린다. 앞으로 새 migration으로 표나 열이 추가되어도 허용 목록에 명시적으로 넣기 전에는 묶음에 절대 실리지 않는다.

### 6.1 표별 허용 열 목록

| 표 (`<표>.jsonl.zst`) | 싣는 열 (허용 목록) | 같은 표에서 의도적으로 빼는 열 예시 |
|---|---|---|
| `workspace` | `id`, `slug`, `name`, `created_at`, `updated_at`, `deleted_at` | `settings`, `avatar_media_id`, `model_key_monthly_cap_micro_usd` |
| `member` | `id`, `workspace_id`, `kind`, `status`, `display_name`, `handle`, `status_emoji`, `status_text`, `created_at`, `updated_at`, `deleted_at` | `avatar_url`, `avatar_media_id`, `avatar_image_id`, `presence_status`, `presence_dnd_until`, `status_expires_at` |
| `human` | `member_id`, `workspace_id`, `email`, `tz`, `created_at` | **`password_hash`**, `email_verified` *(이메일 마스킹/선택 제외는 ADR에서 최종 확정)* |
| `workspace_membership` | `id`, `workspace_id`, `member_id`, `role`, `joined_at`, `updated_at` | — |
| `agent` | `member_id`, `workspace_id`, `model`, `owner_human_id`, `invocation_scope`, `personal_agent`, `created_at`, `updated_at` | **`base_url`**, `system_prompt`, `tool_schema`, `config`, `subscription_device_id`, `uses_owner_key` |
| `agent_profile` | `agent_member_id`, `workspace_id`, `instructions`, `model_pref`, `version`, `updated_by`, `updated_at` | `enabled_tools`, `triggers`, `paused`, `effort_pref`, `paused_by_admin`, `admin_paused_by`, `admin_paused_at` |
| `channel` | `id`, `workspace_id`, `kind`, `name`, `topic`, `dm_key`, `created_by`, `archived_at`, `browse_listed`, `is_default`, `created_at`, `updated_at` | `client_request_id`, `request_fingerprint`, `icon` |
| `membership` | `id`, `workspace_id`, `channel_id`, `member_id`, `role`, `joined_at`, `left_at`, `history_from_seq` | `muted` |
| `message` | `id`, `workspace_id`, `channel_id`, `seq`, `hlc_ts`, `hlc_count`, `author_member_id`, `type`, `state`, `body`, `props`(§6.2 허용 키 필터 적용), `root_id`, `reply_to_id`, `also_in_channel`, `sent_via`, `edited_at`, `deleted_at`, `created_at` | `run_id`, `client_msg_id` *(단, `state = 'deleted'` 또는 `deleted_at IS NOT NULL`인 삭제 tombstone은 `body: null`, `props: {}`로 비우고, 그 메시지에 딸린 행·첨부 바이트는 §6.3대로 싣지 않는다)* |
| `reaction` | `id`, `workspace_id`, `message_id`, `member_id`, `emoji`, `created_at` | — |
| `message_pin` | `id`, `workspace_id`, `channel_id`, `message_id`, `pinned_by`, `pinned_at` | — |
| `message_ref` | `id`, `workspace_id`, `message_id`, `ordinal`, `role`, `kind`, `target_id`, `created_at` | `run_id`, `on_behalf_of_member_id` |
| `message_unfurl` | `id`, `workspace_id`, `channel_id`, `message_id`, `source_url`, `status`, `title`, `description`, `domain`, `site_name`, `created_at` | **`image_proxy_key`**, **`icon_proxy_key`**, `url_key`, `image_url`, `icon_source_url`, `fetched_at`, `expires_at` |
| `attachment` | `id`, `workspace_id`, `channel_id`, `uploader_member_id`, `message_id`, `message_seq`, `name`, `mime`, `size_bytes`, `status`, `sha256`(논리 필드), `created_at` | **`drive_file_id`**, `reserved`, `unreserved_at` *(`status = 'complete'` 행만 싣고 `pending`/`failed` 제외)* |
| `attachment_media` | `workspace_id`, `attachment_id`, `duration_ms`, `width`, `height`, `created_at` | `poster_mime`, `poster_width`, `poster_height`, `poster_bytes` |

### 6.2 `message.props` 같은 JSON 열의 허용 키 규칙

JSON 열은 통째로 복사하지 않고 **허용 경로 트리**를 따라 내려가며 필터링한다. 허용한 객체 키 안에서도 허용 목록에 없는 하위 키는 버린다. 필터 뒤 하위 키가 하나도 남지 않은 중첩 객체 키는 생략하고, 최상위 `props`에 남는 키가 없으면 `{}`로 직렬화한다.

| `message.props` 허용 키 | 허용 형 · 중첩 하위 키 | 제외되는 키 예시 |
|---|---|---|
| `mention_member_ids` | `string[]` (UUID 배열) | 배열 원소가 문자열이 아니면 버림 |
| `source` | `string` (예: `"external_webhook"`, `"github"`) | — |
| `kind` | `string` (카드·시스템 글 종류) | — |
| `webhook_label` | `string` (웹훅 표시 라벨) | `webhook_installation_id`, `webhook_has_raw_payload`, `webhook_redacted_count`, `webhook_truncated_string_count`는 버림 |
| `webhook_mode` | `string` (`"native"` \| `"slack_compatible"`) | — |
| `slack_compatible` | `string` (`"true"`) | — |
| `github_event`, `github_action`, `github_repository`, `github_url` | `string` | 그 밖의 `github_*` 미등록 키 |
| `momo.stream` | 중첩 객체 — 허용 하위 키: `rev`(정수), `streaming`(불리언), `provisional`(선택 불리언) | `momo.stream` 아래 목록 밖 하위 키 전부 버림 |
| `momo.harnessRefine` | 중첩 객체 — 허용 하위 키: `scope`(문자열), `trigger`(문자열), `summary`(선택 문자열), `edits`(배열 — 각 원소는 `action`, `kind`, `id` 문자열만 허용) | `refinementId`, `rollbackId` 및 목록 밖 하위 키 전부 버림 |

목록 밖 최상위 키(`requestedApps`, `appsUsed`, `approval_id`, 내부 실행 추적 키, 미등록 커스텀 키 등)는 값의 모양과 무관하게 **전부 버린다.**

### 6.3 지워진 메시지에 딸린 행과 첨부 본문

**지워진 메시지에 딸린 행과 첨부 본문은 내보내지 않는다.** 지워진 메시지(tombstone)는 `message` 표에 자리(`id`·`channel_id`·`seq`·`author_member_id`·`state`·`deleted_at`·`created_at` 등 순서 정본 열)만 남기고 `body: null`, `props: {}`로 싣는다. 그 `message_id`를 가진 딸린 행은 아래 표대로 처리한다. 판정 기준은 `message.state = 'deleted'` 또는 `message.deleted_at IS NOT NULL`이며, 딸린 행은 `message_id`로 이 메시지에 이어진 것을 가리킨다.

**코드 확인(근거)**: 실제 삭제 경로(`server-rust/crates/momo-messaging/src/interaction.rs`의 삭제 함수, 약 1327–1356줄)는 `message`를 `state = 'deleted'`, `body = NULL`, `deleted_at = clock_timestamp()`로만 바꾸고, `reaction`과 `message_pin`의 해당 행만 `DELETE`한다. **`props`는 지우지 않고, `attachment` · `message_unfurl` · `message_ref`는 건드리지 않는다.** 따라서 DB 원본에는 지워진 메시지의 첨부 이름·바이트 길이, 링크 미리보기 제목·설명·`source_url`, 참조 행, `props`(언급 대상 등)가 그대로 남아 있고, 내보내기가 스스로 걸러야 한다. 열·FK는 `server/Migrations/017`(`attachment.message_id` → `ON DELETE SET NULL`), `079`(`message_unfurl.message_id` → `ON DELETE CASCADE`), `194`(`message_ref` → `ON DELETE CASCADE`)로 확인했다. 이 FK 동작은 메시지 행을 실제로 `DELETE`할 때의 것이고, 위 소프트 삭제 경로에서는 발동하지 않는다.

| 대상 | 지워진 메시지에 딸린 경우 | 근거 |
|---|---|---|
| `message.body` | `null`로 비움 | 삭제 경로가 `body = NULL`로 설정 |
| `message.props` | `{}`로 비움(§6.2 허용 키도 싣지 않음. `mention_member_ids` 포함) | 삭제 경로가 `props`를 지우지 않음 → 내보내기가 비워야 함 |
| `reaction` | 싣지 않음 | 삭제 경로가 지움(방어적으로 내보내기도 걸러 냄) |
| `message_pin` | 싣지 않음 | 삭제 경로가 지움(방어적으로 내보내기도 걸러 냄) |
| `attachment` (`message_id`가 이 메시지) | **행을 싣지 않음**(`name` · `mime` · `size_bytes` · `sha256` 포함) | 삭제 경로가 건드리지 않아 `message_id`가 남음 |
| `attachment_media` (위 첨부의 `attachment_id`) | 싣지 않음 | 첨부 행에 종속 |
| `manifest.jsonl` 항목과 `attachments/` 바이트 | 싣지 않음(`attachments/<sha256>`는 같은 지문을 지우지 않은 메시지의 첨부가 쓰는 동안만 남기고, 그 첨부가 하나도 없으면 바이트 파일도 싣지 않는다) | 첨부 행과 같은 규칙 |
| `message_unfurl` (`message_id`가 이 메시지) | 싣지 않음(`title` · `description` · `source_url` 포함) | 삭제 경로가 건드리지 않음 |
| `message_ref` (`message_id`가 이 메시지) | 싣지 않음 | 삭제 경로가 건드리지 않음 |
| `message_ref` (다른 살아 있는 메시지가 이 메시지를 `target_id`로 가리킴) | 싣는다(식별자 한 개일 뿐, 본문 없음) | 살아 있는 메시지 쪽 행 |
| 이 메시지를 `root_id` · `reply_to_id`로 가리키는 살아 있는 답글 | 답글은 그대로 싣는다. 답글의 `root_id` · `reply_to_id`는 지워진 메시지 `id`를 가리키는 채로 둔다 | 답글은 지워지지 않았고 `thread`는 파생 표라 재계산됨 |

- **확인 필요**: 첨부 바이트 자체를 보관소에서 지우는 별도 재수거 작업이 있는지, 있다면 소프트 삭제된 메시지의 첨부에도 적용되는지는 이번 확인 범위에서 코드로 확인하지 못했다(`150_attachment_reclaim.sql`은 `message_id IS NULL`인 첨부만 후보로 삼는 것까지만 확인). 이 규칙은 보관소 상태와 무관하게 내보내기가 해당 첨부를 싣지 않는 것을 요구한다.
- **확인 필요**: `message` 외에 `message_id`를 가진 다른 표(`unfurl_job`, `thread_follow`, `message_reminder`, `inbox_item`, `mem_*` 등)는 §6.4·§6.1 허용 목록에 없으므로 어차피 싣지 않는다. 이 표들이 이후 허용 목록에 추가될 때는 같은 지워진 메시지 규칙을 적용해야 하며, 표별 삭제 경로는 이번에 코드로 확인하지 않았다.
- 이 규칙은 구현 ADR에서 읽기 쿼리(지워진 `message_id`를 가진 행 제외)와 시험으로 고정한다.

### 6.4 싣지 않는 것 (명시적 제외 목록)

허용 목록에 없다는 원칙에 더해, 아래 범주와 표·열은 **절대 묶음에 싣지 않는다**고 이름으로 고정한다.

1. **내부 보관소 ID**: `attachment.drive_file_id` (Google Drive 파일 ID · S3 오브젝트 키 등 저장소 내부 주소), `message_unfurl.image_proxy_key`, `message_unfurl.icon_proxy_key`.
2. **토큰 일체**: `token` (`token_hash` 포함 모든 사람·에이전트·위임 bearer 토큰), `device_link_token`, `self_media_token`, `attachment_write_token`, `agent_upload_token`, `terminal_attach_capability` (원격 PTY·관전 capability `token_hash`), `hosted_oauth_authorization_request` (OAuth 인가 코드·PKCE challenge), `invite_code`, `invite_code_redemption`, `dev_login_authorization`.
3. **비밀 일체**: `human.password_hash`, `webhook_secret_key` (`secret_ref`, `token_hash`), `member_device_key`, `human_control_nonce`, `refresh_proof_nonce`, `work_host_request` (서명 재생 방지), `github_app`, `github_app_installation` (연동 자격).
4. **금고 값 일체**: `momo_vault_private` 스키마 전체, `provider_link` (`bearer_ciphertext`), `provider_link_chain` (`bearer_ciphertext`), `personal_provider_link` (`bearer_ciphertext`, `key_fingerprint`) — 서버 안 모델 키·개인 앱 토큰 금고(ADR-0228 · ADR-0211) 전체.
5. **세션 원장 일체**: `session_refresh_key`, `work_session`, `work_session_share`, `work_control`, `display_control_window`, `hosted_agent_connection`, `hosted_agent_connection_artifact`, `hosted_agent_inbox_counter`, `hosted_agent_inbox_event`.
6. **푸시 토큰 일체**: `push_token` (`apns_token` 등 기기 푸시 토큰), `push_dispatch_log`.
7. **outbox 전체**: `outbox` (`broadcast` · `agent_job` · `push_candidate` · `push_system` · `webhook_delivery` 등 모든 큐 행).
8. **다른 워크스페이스의 행 및 전역 운영 표**: 내보내기 읽기는 `momo_app`(NOBYPASSRLS) 또는 전용 읽기 트랜잭션에서 `SET LOCAL app.workspace_id = '<대상 workspace_id>'`와 FORCE RLS로 **단일 워크스페이스 행만** 읽는다. 다른 `workspace_id` 행은 단 1행도 싣지 않으며, 워크스페이스 소속이 아닌 전역 운영 표(`model_pricing`, `worker_heartbeat` 등)도 제외한다.
9. **기타 파생·실행·비용·감사 표(참고)**: `agent_run`, `agent_run_event`, `approval`, `usage_ledger`, `credit_entry`, `model_key_*`, `unfurl_job`, `unfurl_url_cache`, `webhook_raw_payload`, `webhook_receipt`, `mem_*`(팀 기억 파생물), `audit_log`(감사 기록 반출 여부는 별도 ADR 범위).

---

## 7. 실제 내보내기 구현의 선행 조건

다음 **세 가지가 Accepted ADR로 정해지기 전에는 내보내기 구현 칸(API · 워커 · CLI)을 열지 않는다.**

1. **누가 내보낼 수 있나 (권한과 기밀 경계)**
   - 워크스페이스 `owner` 전용인지 `admin`까지 허용하는지, 게스트·에이전트·API 토큰 호출을 어떻게 차단하는지, 단계 상승 재인증(step-up)이 필요한지 정한다.
   - 비공개 채널·DM·그룹 DM의 포함 범위와, 특히 **기밀 채널(ADR-0231 D5 — 「이 채널 안에서만」)** 의 메시지와 첨부를 내보내기에서 기본 제외할지 별도 승인·예외 절차로 다룰지 정한다.
2. **감사 기록 (Audit)**
   - 내보내기 요청·생성 완료·실패·묶음 다운로드마다 누가·언제·어느 범위(채널·기간·첨부 포함 여부·기밀 포함 여부)를 반출했는지 `audit_log`에 원자적으로 기록하는 계약과, 다른 워크스페이스 관리자·멤버에 대한 알림 정책을 정한다.
3. **묶음 암호화 (Encryption)**
   - 묶음은 워크스페이스의 대화 원문과 첨부 전체를 담는 고위험 산출물이다. 임시 저장(at-rest) 및 전달 중 묶음 암호화 방식(예: 비밀번호 또는 공개키 기반 AEAD/age 봉투 암호화), 키 보관·폐기 책임, 일회용 다운로드 URL 만료·폐기 규칙을 정한다.

---

## 8. 다른 메신저 내보내기 형식과의 필드 대조

아래 표는 대표적인 세 메신저의 공식 내보내기 형식과 oort 제안 형식을 구조·필드 단위로 대조한 것이다. 변환기 구현은 이번 범위 밖이며, **나중에 oort 묶음에서 각 형식으로 변환할 때 필요한 필드가 oort 형식에 들어 있는지**를 빠짐없이 점검하는 목적이다.

### 8.1 컨테이너 · 구조 요약 (출처 포함)

| 서비스 | 겉 컨테이너 | 메타 · 메시지 구조 | 첨부 저장 방식 | 공식 출처 |
|---|---|---|---|---|
| **Slack** | `.zip` | 루트에 `users.json` · `channels.json`(· `dms.json` 등), 채널별 폴더 `<채널명>/<YYYY-MM-DD>.json` (날짜별 JSON 배열) | 바이트 미동봉 — 메시지 JSON의 `files[].url_private_download` 등 **임시 다운로드 링크**만 포함 | [How to read Slack data exports](https://slack.com/help/articles/220556107-How-to-read-Slack-data-exports) · [Export your workspace data](https://slack.com/help/articles/201658943-Export-your-workspace-data) |
| **Mattermost** | `.zip` | 최상위 `import.jsonl` 한 파일(JSON Lines, 줄마다 `type`: `version` · `team` · `channel` · `user` · `post` · `direct_channel` · `direct_post` 등) | `data/` 폴더 아래 **무압축 파일 바이트 동봉**, `post.attachments[].path`로 참조 | [Bulk export tool](https://docs.mattermost.com/manage/bulk-export-tool.html) · [Bulk loading data](https://docs.mattermost.com/onboard/bulk-loading-data.html) |
| **Zulip** | `.tar.gz` | `realm.json`(조직·사용자·스트림·구독), `messages-000001.json` 등 분할 JSON, `attachment.json`, `uploads/records.json` | `uploads/` 아래 파일 바이트 동봉, `uploads/records.json`으로 메타 연결 | [Export your organization](https://zulip.com/help/export-your-organization) · [Export and import (docs)](https://zulip.readthedocs.io/en/latest/production/export-and-import.html) |
| **oort (제안)** | **무압축 `.tar`** | `meta.json`(판 번호 유일 자리) + 표마다 `<표>.jsonl.zst`(한 줄 = 한 기록, 정렬 키 고정) | `manifest.jsonl` + `attachments/<sha256>` (지문 없으면 `attachments/<attachment_id>`) **무압축 바이트 동봉** | 본 문서 |

### 8.2 Slack 형식으로 바꿀 때의 필드 대조

| Slack 대상 파일 · 필드 | 뜻 | oort 대응 필드 | 비고 |
|---|---|---|---|
| `users.json[].id` | 사용자 식별자 | `member.id` | UUID → Slack ID 매핑표 생성 |
| `users.json[].name` | 핸들 | `member.handle` | — |
| `users.json[].real_name` | 표시 이름 | `member.display_name` | — |
| `users.json[].profile.email` | 이메일 | `human.email` | 에이전트는 `null` |
| `users.json[].is_bot` | 봇 여부 | `member.kind` | `kind == "agent"` → `true` |
| `users.json[].tz` | 시간대 | `human.tz` | — |
| `users.json[].deleted` | 삭제 여부 | `member.deleted_at` | `!= null` → `true` |
| `channels.json[].id` | 채널 식별자 | `channel.id` | — |
| `channels.json[].name` | 채널 이름 | `channel.name` | DM은 `null` |
| `channels.json[].topic.value` | 채널 주제 | `channel.topic` | — |
| `channels.json[].purpose.value` | 채널 목적 설명 | **없음** | oort `channel`에 별도 `purpose` 열 없음 |
| `channels.json[].is_archived` | 보관 여부 | `channel.archived_at` | `!= null` → `true` |
| `channels.json[].members[]` | 참여자 목록 | `membership.member_id` | `left_at == null` 행 집계 |
| `channels.json[].created` | 생성 시각(epoch s) | `channel.created_at` | RFC 3339 → epoch 변환 |
| `<ch>/<YYYY-MM-DD>.json[].ts` | 메시지 타임스탬프 ID | `message.created_at` + `message.seq` | `seq`로 같은 초 내 결정적 순서 보장 |
| `<ch>/<YYYY-MM-DD>.json[].user` | 작성자 | `message.author_member_id` | — |
| `<ch>/<YYYY-MM-DD>.json[].text` | 본문 | `message.body` | — |
| `<ch>/<YYYY-MM-DD>.json[].thread_ts` | 스레드 루트 `ts` | `message.root_id` | 루트 메시지의 `ts`로 역참조 |
| `<ch>/<YYYY-MM-DD>.json[].reactions[]` | 이모지 반응 | `reaction.emoji`, `reaction.member_id` | `message_id` 기준 집계 |
| `<ch>/<YYYY-MM-DD>.json[].files[].name` / `mimetype` / `size` | 첨부 메타 | `manifest.jsonl` (`name`, `mime`, `size_bytes`) + `attachment.message_id` | — |
| `<ch>/<YYYY-MM-DD>.json[].files[].url_private_download` | 원격 다운로드 링크 | **없음** | oort는 외부 만료 링크 대신 로컬 바이트(`attachments/...`)를 직접 동봉 |
| `<ch>/<YYYY-MM-DD>.json[].subtype` | 시스템 글 구분 | `message.type`, `message.props.kind` | — |
| `<ch>/<YYYY-MM-DD>.json[].blocks` | Slack Block Kit 구조 | **없음** | oort는 `blocks`를 저장·지원하지 않음 |

### 8.3 Mattermost `import.jsonl` 형식으로 바꿀 때의 필드 대조

| Mattermost 대상 타입 · 필드 | 뜻 | oort 대응 필드 | 비고 |
|---|---|---|---|
| `version` 줄 | 포맷 판 번호 | `meta.json` (`format_version`) | Mattermost는 첫 줄 `{"type":"version","version":1}` |
| `team.name` / `display_name` | 팀 슬러그 / 이름 | `workspace.slug` / `workspace.name` | — |
| `channel.team` / `name` / `display_name` | 채널 소속·이름 | `workspace.slug`, `channel.name` | — |
| `channel.type` | 공개(`O`) / 비공개(`P`) | `channel.kind` | `public` → `O`, `private` → `P` |
| `channel.header` | 채널 머리글/주제 | `channel.topic` | — |
| `channel.purpose` | 채널 목적 | **없음** | oort `channel`에 별도 `purpose` 열 없음 |
| `user.username` / `email` / `nickname` | 사용자 식별·표시 | `member.handle`, `human.email`, `member.display_name` | — |
| `user.first_name` / `last_name` | 이름·성 분리 | **없음** | oort는 `display_name` 단일 열 |
| `user.auth_service` | 외부 SSO 제공자 | **없음** | 인증 자격/연동 정보는 반출 제외 |
| `user.roles` | 워크스페이스 역할 | `workspace_membership.role` | — |
| `post.team` / `channel` / `user` | 글 소속·작성자 | `workspace.slug`, `channel.name`, `member.handle` | `message.channel_id`, `author_member_id` 조인 |
| `post.message` | 본문 | `message.body` | — |
| `post.create_at` / `edit_at` | 생성·수정 시각(epoch ms) | `message.created_at`, `message.edited_at` | RFC 3339 → epoch ms 변환 |
| `post.props` | 부가 속성 | `message.props` | 허용 키만 존재 |
| `post.hashtags` | 해시태그 목록 | **없음** | oort는 별도 해시태그 열 없음 |
| `post.replies[]` | 스레드 답글 배열 | `message.root_id` | 루트 기준 그룹화 후 `seq ASC` 정렬 |
| `post.reactions[]` | 반응 목록 | `reaction.emoji`, `reaction.member_id`, `reaction.created_at` | — |
| `post.attachments[].path` | 동봉 첨부 경로 | `manifest.jsonl` (`path`) + `attachment.message_id` | `attachments/...` 바이트를 `data/...`로 배치 |
| `direct_channel.members[]` / `direct_post` | DM 참여자·글 | `channel.kind = 'dm'` + `membership.member_id` + `message.*` | — |

### 8.4 Zulip 형식으로 바꿀 때의 필드 대조

| Zulip 대상 파일 · 필드 | 뜻 | oort 대응 필드 | 비고 |
|---|---|---|---|
| `realm.json` `zerver_realm.string_id` / `name` | 조직 슬러그 / 이름 | `workspace.slug` / `workspace.name` | — |
| `zerver_userprofile.email` / `full_name` / `is_bot` / `timezone` / `is_active` | 사용자 정보 | `human.email`, `member.display_name`, `member.kind`, `human.tz`, `member.status` | — |
| `zerver_stream.name` / `description` / `invite_only` / `deactivated` | 스트림(채널) 정보 | `channel.name`, `channel.topic`, `channel.kind`, `channel.archived_at` | `private` → `invite_only: true` |
| `zerver_subscription` | 채널 구독(참여) | `membership.channel_id`, `membership.member_id`, `membership.left_at` | — |
| `messages-*.json` `zerver_message.sender` / `recipient` | 발신자·수신 채널/DM | `message.author_member_id`, `message.channel_id` | — |
| `zerver_message.subject` | 스트림 안 토픽 이름 | **없음** | oort는 스레드(`root_id`) 모델이라 고정 토픽 열이 없음(변환 시 `root_id` 기반 합성 토픽명 필요) |
| `zerver_message.content` / `date_sent` | 본문 원문 / 전송 시각 | `message.body`, `message.created_at` | — |
| `zerver_message.rendered_content` | 서버 사전 렌더 HTML | **없음** | oort는 원문 `body`만 저장 |
| `zerver_reaction` | 이모지 반응 | `reaction.message_id`, `reaction.member_id`, `reaction.emoji` | — |
| `uploads/records.json` + `uploads/...` | 첨부 목록 및 바이트 | `manifest.jsonl` + `attachments/...` | `size_bytes`, `name`, `path` 대응 |

---

## 9. 예시로 검증

아래 예시는 **메시지 3줄 · 지문 있는 첨부 1개 · 지문 없는 첨부 1개**로 구성한 최소 묶음(`example-export.tar`)이다. 최소 검증 묶음이므로 `meta.json.tables`에는 검증 대상 두 표(`["attachment", "message"]`)만 싣는다.

### 9.1 예시 묶음 내용

**`meta.json`**

```json
{
  "format_version": 1,
  "server_version": "v0.1.48",
  "last_migration": 249,
  "exported_at": "2026-12-14T00:05:00Z",
  "workspace_id": "019b1c2d-0000-7000-8000-000000000001",
  "tables": [
    "attachment",
    "message"
  ]
}
```

**`message.jsonl.zst` 해제 내용 (3줄, `(channel_id ASC, seq ASC)` 정렬, 첫 줄 헤더 없음)**

```json
{"id":"019b1c2d-0001-7000-8000-000000001001","workspace_id":"019b1c2d-0000-7000-8000-000000000001","channel_id":"019b1c2d-0000-7000-8000-000000000010","seq":1,"hlc_ts":1797206400000,"hlc_count":0,"author_member_id":"019b1c2d-0000-7000-8000-0000000000a1","type":"text","state":"sent","body":"안녕하세요, 설계 문서를 공유합니다.","props":{"mention_member_ids":["019b1c2d-0000-7000-8000-0000000000a2"]},"root_id":null,"reply_to_id":null,"also_in_channel":false,"sent_via":null,"edited_at":null,"deleted_at":null,"created_at":"2026-12-14T00:00:00Z"}
{"id":"019b1c2d-0002-7000-8000-000000001002","workspace_id":"019b1c2d-0000-7000-8000-000000000001","channel_id":"019b1c2d-0000-7000-8000-000000000010","seq":2,"hlc_ts":1797206460000,"hlc_count":0,"author_member_id":"019b1c2d-0000-7000-8000-0000000000a2","type":"text","state":"sent","body":"확인했습니다. 정리본을 답글에 붙입니다.","props":{"momo.stream":{"rev":3,"streaming":false}},"root_id":"019b1c2d-0001-7000-8000-000000001001","reply_to_id":"019b1c2d-0001-7000-8000-000000001001","also_in_channel":false,"sent_via":null,"edited_at":null,"deleted_at":null,"created_at":"2026-12-14T00:01:00Z"}
{"id":"019b1c2d-0003-7000-8000-000000001003","workspace_id":"019b1c2d-0000-7000-8000-000000000001","channel_id":"019b1c2d-0000-7000-8000-000000000020","seq":1,"hlc_ts":1797206520000,"hlc_count":0,"author_member_id":"019b1c2d-0000-7000-8000-0000000000a1","type":"text","state":"sent","body":"옛 첨부 마이그레이션 전 테스트 파일입니다.","props":{},"root_id":null,"reply_to_id":null,"also_in_channel":false,"sent_via":null,"edited_at":null,"deleted_at":null,"created_at":"2026-12-14T00:02:00Z"}
```

**`manifest.jsonl` (2줄 — 지문 있는 첨부 1건 + 지문 없는 첨부 1건)**

```json
{"attachment_id":"019b1c2d-0001-7000-8000-000000000101","name":"design-note.txt","size_bytes":49,"mime":"text/plain","sha256":"219272d865379f3a2213850ce55e0b0dfa7829149153d06e16f2e3b0e3d131fe","path":"attachments/219272d865379f3a2213850ce55e0b0dfa7829149153d06e16f2e3b0e3d131fe"}
{"attachment_id":"019b1c2d-0002-7000-8000-000000000102","name":"legacy-note.txt","size_bytes":54,"mime":"text/plain","sha256":null,"path":"attachments/019b1c2d-0002-7000-8000-000000000102"}
```

이 예시 묶음에는 지워진 메시지가 없다(`state` 모두 `sent`, `deleted_at` 모두 `null`). 지워진 메시지가 있는 묶음은 §6.3대로, 그 메시지가 `message` 표에 `body: null`, `props: {}` 한 줄로만 남고 딸린 `attachment` · `attachment_media` · `message_unfurl` · `message_ref` 행, `manifest.jsonl` 항목, `attachments/` 바이트가 들어 있지 않아야 한다.

첨부 바이트 원문:
- `attachments/219272d865379f3a2213850ce55e0b0dfa7829149153d06e16f2e3b0e3d131fe`: `oort export example: verified attachment payload\n` (49 B)
- `attachments/019b1c2d-0002-7000-8000-000000000102`: `oort export example: legacy attachment without digest\n` (54 B)

### 9.2 실제 검증 명령과 출력

#### ① `tar` · `zstd -d` · `shasum -a 256` 실측 결과 (2026-12-14, `zstd` v1.5.7)

```bash
# 1) 겉 컨테이너가 무압축 POSIX tar임을 확인
file example-export.tar
# 출력: example-export.tar: POSIX tar archive

# 2) 묶음 안 파일 목록 확인
tar -tf example-export.tar
# 출력:
# meta.json
# attachment.jsonl.zst
# message.jsonl.zst
# manifest.jsonl
# attachments/219272d865379f3a2213850ce55e0b0dfa7829149153d06e16f2e3b0e3d131fe
# attachments/019b1c2d-0002-7000-8000-000000000102

# 3) zstd -d 로 message.jsonl.zst 를 바로 풀어 줄 수 확인
tar -xOf example-export.tar message.jsonl.zst | zstd -d | wc -l
# 출력: 3

# 4) 지문 있는 첨부 바이트의 실제 SHA-256 과 manifest.jsonl.sha256 대조
tar -xOf example-export.tar attachments/219272d865379f3a2213850ce55e0b0dfa7829149153d06e16f2e3b0e3d131fe | shasum -a 256
# 출력: 219272d865379f3a2213850ce55e0b0dfa7829149153d06e16f2e3b0e3d131fe  -
# -> manifest.jsonl 첫 줄의 sha256 값 및 파일 이름과 바이트 단위 일치

# 5) 지문 없는 첨부(sha256: null)의 바이트 길이와 manifest.jsonl.size_bytes 대조
tar -xOf example-export.tar attachments/019b1c2d-0002-7000-8000-000000000102 | wc -c
# 출력: 54
# -> manifest.jsonl 둘째 줄의 size_bytes(54)와 일치
```

#### ①-2 지워진 메시지 누수 0건 점검 목록 (구현 ADR의 시험 후보 · 이번 PR에서는 실행하지 않음)

묶음을 만든 뒤 다음이 모두 0건이어야 한다. 하나라도 있으면 그 묶음은 거절한다.

1. `message.jsonl.zst`에서 `state = 'deleted'` 또는 `deleted_at != null`인데 `body != null`이거나 `props != {}`인 줄.
2. 지워진 `message.id`를 `message_id`로 가진 `attachment` · `message_unfurl` · `message_ref` · `reaction` · `message_pin` 줄(`message_ref.target_id`가 지워진 메시지를 가리키는 살아 있는 메시지 쪽 줄은 제외).
3. 위 첨부의 `attachment_id`를 가진 `attachment_media` 줄 · `manifest.jsonl` 항목 · `attachments/` 바이트 파일(다른 살아 있는 첨부와 같은 `sha256`을 공유하는 파일은 그 첨부가 쓰는 한 예외).
4. 지워진 메시지의 원래 본문·첨부 이름·링크 제목·`source_url` 문자열이 묶음 안 어디에도(압축을 푼 모든 표 · manifest) 나타나는 경우. 시험은 지워진 메시지를 가진 전용 fixture로 만들어 위 문자열을 심은 뒤 묶음 전체에서 검색한다.

#### ② DuckDB `read_json` 검증 명령 (`runtime-unverified` — 작성 환경에 `duckdb` 미설치)

> 아래 DuckDB 실행은 작성 환경에 `duckdb` 바이너리가 없어 **`runtime-unverified`** 상태다. `duckdb`가 설치된 환경에서 묶음을 풀어 실행한 뒤 실측 출력으로 갱신한다.

```bash
mkdir -p out && tar -xf example-export.tar -C out
duckdb -c "SELECT count(*) AS row_count FROM read_json('out/message.jsonl.zst', format='newline_delimited');"
# 기대 출력(미실행, runtime-unverified): row_count = 3
```

---

## 10. 열린 물음

형식 제안 단계에서 미리 답을 굳히지 않고, 실제 내보내기·가져오기 ADR에서 풀어야 할 두 가지 큰 물음을 따로 남긴다.

1. **큰 워크스페이스를 나눠 내보내기 (분할·샤딩)**
   - 수십~수백 GB 규모의 워크스페이스를 단일 `.tar`로 내보내면 전송 재개·브라우저 다운로드·디스크 임시 공간에 한계가 생긴다.
   - 분할 기준을 **크기 상한(예: 4 GiB 파트)** 으로 둘지, **표·기간(월별 `message-2026-12.jsonl.zst`)·첨부 별도 파트**로 나눌지, 그리고 여러 파트를 하나의 논리 스냅샷으로 묶는 `meta.json` 파트 색인 규약을 어떻게 둘지가 열려 있다.
   - 긴 내보내기 동안 진행되는 새 쓰기에 대해 단일 스냅샷 일관성(`REPEATABLE READ` 스냅샷 vs 채널별 `seq` 상한 컷오프)을 어떻게 보장할지도 함께 정해야 한다.
2. **가져올 때 ID 충돌**
   - 같은 워크스페이스나 다른 워크스페이스로 묶음을 가져올 때, 원래 `UUID v7` ID를 그대로 보존할지 새로 발급해 재매핑할지 정해야 한다.
   - `workspace.slug`, `member.handle`, `human.email`, `channel.name`, `channel.dm_key`, `message(channel_id, seq)` 같은 유일 제약이 대상 DB의 기존 행과 충돌할 때의 병합·이름 바꾸기·거절 규칙이 필요하다.
   - ID를 재매핑하는 경우 `message.root_id` · `reply_to_id` · `message_ref.target_id`뿐 아니라 `message.props.mention_member_ids` 같은 JSON 내부 UUID 참조와 `manifest.jsonl`의 지문 없는 첨부 경로(`attachments/<attachment_id>`)까지 일관되게 갱신해야 한다.
