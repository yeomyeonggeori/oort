# ADR-0196: 팀 기억 v2 — 요약을 첫 계층으로, 권한은 RLS로, 자체 구축 (ADR-0129 대체)

- Status: **Accepted** (2026-09-29 성재 결재. 근거는 아래 인용)
- Date: 2026-09-29
- 증보: [채널별 주제 읽기와 에이전트의 기억 찾기](#topic-reading) (2026-12-02, #6183) · **Accepted(2026-12-03)**.
- 증보: [기억의 문 · 도구 글 보존 · 삭제 연쇄](#memory-door) (2026-12-14, #7374) · **Accepted** (2026-12-14 채택, owner 승인. 독립 설계(보안) 검수 Blocker 0 · High 0).
- 증보: [완료와 함께 제안 (D31)](#propose-on-complete) (2026-12-14, #7375) · **Accepted** (채택일 2026-12-14, owner 승인 · 독립 설계(보안) 검수 Blocker 0 · High 0).
- 증보 포인터: [팀 기억 허용 화면에서 읽는 모델 이름과 팀 기본 AI (`D-2` · `D-3`)](0229-who-can-do-what.md#team-memory-grant-model-name) (2026-12-15, #7461) · **Accepted** (채택일 2026-12-15, owner 승인). 본문 증보는 ADR-0229 한 곳에 둔다.
- Deciders: 성재
- 결재 인용: 성재 2026-09-29 「M1뿐만 아니라 M3까지 완성하고 출시하고 싶어. 나머진 권장대로」. 팀 기억 계획 결재 질문 Q1=B(M1~M3를 지금 목표 A에 넣고 출시), Q2~Q12는 권장안 전부다. 방향 지시는 성재 2026-09-29 「예전 설계는 쓰지 않고 새로 설계한다. 외부 라이브러리는 읽고 배워서 우리 코드로 짓는 쪽을 기본으로 한다」.
- 대체: **ADR-0129(Memory Plane & Context Fabric 런타임)를 대체(Superseded)한다.** 이슈 #596(MOMO-526, 예전 설계의 추출 워커)도 이 ADR로 대체된다.
- 기안: Opus 5.5 worker(#3158)
- 근거 자료: 계획 `claudedocs/memory-research/plan.md`, 현재 상태 `current-state.md`, 외부 레퍼런스 `external.md`(같은 폴더). 모두 gitignore 대상이라 로컬에만 있다. 이 ADR이 결정에 필요한 사실과 근거(file:line)를 옮겨 담는다.
- 관계: ADR-0100(DB 계약·공개 API·보안 경계는 Accepted ADR이 머지 조건), ADR-0187(목표 A: 팀이 데스크탑·iOS로 매일 쓰기), ADR-0129(대체 대상), ADR-0145 증보1(memories 「판정 보류」 패밀리 — 이 ADR이 판정한다), ADR-0147(기본 AI `summary` 행), ADR-0122(허들 요약, #2771), ADR-0173(교차 채널 검색), ADR-0194(연결 도구가 원본인 작업 상태), ADR-0184(셀프호스트·Railway), ADR-0004(자격 원문 비유입). 「ADR-0146」은 서명 ADR이라 기억과 무관하다.
- 표기: [V] 원문·코드 직접 확인 · [S] 요약·스니펫만 확인 · [?] 확인 못 함 · **[추정]** 계산값(측정 아님) · `runtime-unverified` 실행 안 함. 코드 줄은 main `83ae2f0c1` 기준이다.

## 맥락

### 현재 사실 (코드·문서)

1. **지금 에이전트의 기억은 같은 채널 최근 30건이 전부다.** 창 크기 기본 30(1~200)은 `server-rust/crates/momo-agent/src/mention.rs:62-65`, 창 조립은 `crates/momo-messaging/src/message.rs:1906`(`agent_context_window_in_tx`, 스레드 우선 후 채널 보충), 본문 2,000자 절단은 `message.rs:1911`, 문자 예산 24,000자에서 오래된 턴부터 버리는 것은 `bins/momo-agent-worker/src/context.rs:148-238`·`config.rs:211`이다. `memory_refs`는 `context.rs:12-16`·`mention.rs:682`에서 의도적으로 이식하지 않았다. 채널 요약은 없다(#3147 OPEN). 메시지 검색은 ILIKE+pg_trgm 시간순이고 랭킹이 없다(`crates/momo-messaging/src/search.rs`). MCP는 10개 도구뿐이고 검색·기억 도구가 없다(`crates/momo-mcp/src/tools.rs:74-87`).
2. **예전 기억 스키마는 소비자 0으로 살아 있다.** 마이그레이션 027(`memory_item` 등 7테이블 RLS FORCE)·028(`vector(384)` HNSW, tsvector `'simple'` GIN, `memory_search_hybrid()` RRF k=60)·030(`context_packet`)·035(`workspace.memory_external_provider_consent`)가 매 배포 적용되지만 Rust 소비자가 없다. 소유자였던 Swift 서버·워커는 `8f4a23cac`(2026-09-07, #2165)에서 삭제됐고 원본은 `4dc75f2e4`다. 웹 `AgentHubRoute.tsx:1137 AgentMemorySection`은 완성돼 있으나 서버가 없어 `serverSurfaces.ts:333-342`에서 `agentMemory.provided:false`로 접혀 있다. 클라이언트 API는 `packages/momo-core/src/lib/api.ts:4657-4870`. env `MEMORY_EXTRACTION_*`·`MEMORY_EMBEDDING_*`는 `infra/.env.example:268-278`에 남아 있다.
3. **목표 A(ADR-0187 D1)에서 팀이 매일 느낄 가치는 둘이다.** ① 자리를 비운 사이 채널·스레드에서 무슨 일이 있었는지 한눈에 보는 요약, ② 에이전트가 30건 밖의 결정·담당·약속을 잊지 않는 것. `ROADMAP.md:62`는 agent-memory를 「외부 출시 뒤 재취사」로 미뤄 뒀는데, 이번 결재가 그 줄을 바꾼다.
4. **ADR-0129를 대체하는 이유.** 0129는 Swift 서버·워커·Swift macOS 표면을 전제로 한 실장 결정(D1 `memory_item` 4테이블, D2 outbox 추출 워커, D4 Context Packet v0 `memory_refs`)이었고, 그 실행 트리가 삭제됐다. 성재가 예전 설계를 쓰지 않기로 했고 Q2=A(증보 아님, 대체)다. 증보로 두면 살아 있는 결정과 죽은 결정이 뒤섞인다.

### 외부 레퍼런스 조사 요지

계획 시점에 클론한 7개 레퍼런스(company-brain `ef8a45e`, graphiti `ea4ac0f`, hindsight `1e42702`, mem0 `94c3fe9`, letta-archive `56ba9c2`, langmem `9d033b4`, cognee `c4cd8ce`)를 읽었다. 서버에 그대로 링크할 수 있는 기억 엔진은 없다. 사이드카(mem0 서버·Hindsight·cognee)는 제2의 원본을 만들고 RLS 밖에서 격리되며(Hindsight는 앱 필터 `bank_id`), 그래프 전용 DB는 라이선스로 탈락한다(Neo4j GPL·FalkorDB SSPL·Kuzu 아카이브). 조사한 레퍼런스 어느 것도 「근거를 볼 수 있는 사람만 읽는다」를 DB 정책으로 집행하지 않는다. 이것이 oort 설계의 차이다.

## 결정

### D1. 자체 구축을 기본으로 한다 (Q4=A)

- 기억 엔진은 **우리 Rust와 PG 안에 새로 짓는다.** 레퍼런스에서는 **알고리즘·프롬프트·데이터 모델만 이식**한다. 사이드카·파이썬 서버·외부 SaaS 기억 저장소는 쓰지 않는다.
- **채택(프로세스·DB 안에 들어오는 것) 3개**: ① `pg_trgm`(이미 설치, `server/Migrations/001_init.sql:8,196`) — 부분일치 보조. ② `pgvector`(이미 이미지에 있음, `pgvector/pgvector:0.8.5-pg18-trixie`) — M3. ③ 한국어 토큰화 — **자체 한글 bigram 또는 lindera(Rust 형태소, ko-dic)**를 M0 스파이크(#3159) 결과로 고른다(Q5=A). 채택 전 라이선스(lindera·ko-dic)를 확인하고 NOTICE·GHCR 고지 번들을 반영한다(R3).
- **탈락**: `timescale/pg_textsearch`(text_config를 받지만 PG에 한국어 설정이 없어 `'simple'` 공백 토큰화보다 나을 게 없다. Hindsight도 영어로 고정해 쓴다 — `hindsight_api/config.py:1465-1468`), pgroonga·pg_bigm(라이선스 [?]·이미지 확장 추가 필요, 스파이크 후보에서도 뺌), Khoj·basic-memory(AGPL), ParadeDB·VectorChord(AGPL/ELv2), supermemory 서버(소스 비공개 바이너리).
- **참고만(코드 이식 없음)**: Letta(상시 블록과 검색 계층 분리 개념 — `letta/schemas/memory.py`, `letta/services/summarizer/summarizer.py`), LangMem(도구로 즉시 기록 + 지연 백그라운드 반영 분리 — `src/langmem/short_term/summarization.py`), cognee(PG 그래프 어댑터가 스스로 「DEMO, not production-ready」), `@supermemory/memory-graph`(그래프 뷰는 M4에서 d3-force로 자체 구현, 라이선스 [?]).

### D2. 이식 목록과 원본 위치, 귀속

원본 위치는 각 레퍼런스 클론 기준이다. 이식하는 문장·프롬프트는 번역·변형해도 **NOTICE에 출처를 적고** `python3 scripts/generate_ghcr_notice_bundle.py generate`로 고지 번들을 재생성한다(구현 PR의 머지 조건).

| 레퍼런스 | 라이선스 | 이식 요소 → 원본 위치 |
|---|---|---|
| company-brain (supermemory) | Apache-2.0 | ① 수집 정책 문장(영구 vs 감쇠, **연결 도구가 원본인 상태는 저장 금지**, 잡담·시크릿 금지) `src/brain/memory/profile-config.ts:8-16` `BRAIN_CAPTURE_POLICY` ② 배치 큐레이션 프롬프트(봇 발언은 사실로 쓰지 않음, 원문·날짜 보존, 배치당 ≤6 클러스터) `src/brain/slack/channel-observe.ts:55` `DISTILL_SYSTEM` ③ 배치 파라미터(지연 180s, 최대 60건, 8,000자) 같은 파일 `:32-38` ④ **주제 자동 분할**(노드 ≥125면 160개 샘플로 2~4 하위 주제, 노드별 락) `src/brain/memory/split.ts:21-22,53-75` ⑤ 리셋 세대(`resetEpoch`로 리셋 전 쓰기 차단) `src/brain/memory/entities.ts:55-63` ⑥ 읽기 범위 = 묻는 사람 권한 합집합(DM 규칙만 채택, D6) `src/brain/memory/read-scope.ts:12` ⑦ 날짜 앵커 `src/brain/memory/writeback.ts:153-156` |
| mem0 v3 | Apache-2.0 | ① **추가만(ADD-only) 단일 패스 추출** 프롬프트 `mem0/configs/prompts.py:468` `ADDITIVE_EXTRACTION_PROMPT` ② 점수 융합(BM25 정규화 시그모이드 + 엔티티 부스트) `mem0/utils/scoring.py:16-60`, `mem0/memory/main.py:1747` `_compute_entity_boosts` ③ 백그라운드 정리 3동작(Supersede·Merge, Synthesis 옵트인, 원본 보존 + 근거 링크)은 **플랫폼 기능 문서만 있고 OSS 코드는 없다**(`docs/platform/features/dream.mdx` [S]) — 정리 알고리즘은 Hindsight 코드와 Graphiti 식을 조합해 새로 짠다(R8) |
| Graphiti (Zep) | Apache-2.0 | ① **모순 판정식**: 구간이 안 겹치면 둘 다 유효, 기존 `valid_at` < 새 `valid_at`이면 기존 `invalid_at = 새 valid_at`, 시스템 시간 `expired_at = now` — `graphiti_core/utils/maintenance/edge_operations.py:538-570` ② bi-temporal 필드(사실 시간 vs 시스템 시간) `graphiti_core/edges.py:271-277` ③ **Saga 증분 요약**(에피소드 체인을 워터마크로 이어 요약) `graphiti_core/prompts/summarize_sagas.py:26-41`, `graphiti.py:449` ④ Community 요약 `utils/maintenance/community_operations.py:216` ⑤ RRF `search/search_utils.py:1775`. 그래프 DB 자체는 쓰지 않고 시간 모델·요약 계층만 이식 |
| Hindsight (vectorize-io) | MIT | **1순위 참고**(PG+pgvector 단일 백엔드). ① consolidation(중복 판정 → 합치기 fold, 시간 경계) `hindsight_api/engine/consolidation/consolidator.py:137-560`, 프롬프트 `consolidation/prompts.py:14-120` ② RRF k=60 + 부스트 `engine/search/fusion.py:29`, `search/recall_boost.py:115` ③ BM25 검색어 선택 `search/bm25_term_selection.py` ④ 관찰·철회 `engine/reflect/observations.py`, `reflect/retractions.py` ⑤ 한국어 실측 근거 `config.py:1465-1468`, `migrations.py:1143-1160`(pgroonga `TokenBigram`은 CJK를 2-gram으로 처리) |

### D3. 기억 계층과 데이터 모델 (Q3=A)

**팀 기억(채널 공간 + 개인 공간 + 에이전트 자기 규범)을 한 기질로 둔다.** 사람이 보는 요약과 에이전트 컨텍스트가 같은 행을 읽는다.

| 층 | 이름 | 내용 | 만드는 주체 | 단계 |
|---|---|---|---|---|
| L0 | 원문 | `message` 원장. **기억에 복사하지 않고 링크만** | — | 고정 |
| L1 | 요약(digest) | 채널·스레드 구간(창) 요약 → 일간 → 주간 롤업 | 요약 워커 | M1 |
| L2 | 항목(item) | 결정·사실·약속(담당·기한)·선호·절차. 근거 메시지 링크 1개 이상 필수 | 추출(요약과 **같은 LLM 호출**), 사람 「기억해 줘」, 에이전트 제안 카드 | M2 |
| L3 | 주제(topic) | 주제 트리 노드 + 노드 요약(합성). **같은 채널(공간) 안에서만 합성**(Q12=A) | 정리 잡 | M3 |
| 상시 | 프로필 블록 | 팀 규범·에이전트 자기 규범·개인 선호. 에이전트 컨텍스트에 항상 실림 | 사람이 편집 | M2 |

L2를 L1과 같은 호출로 뽑는다(`{요약, 항목 후보[]}`) — 비용이 거의 늘지 않는다. L2만 먼저(mem0식)는 사람에게 보이는 가치가 늦게 와서 목표 A와 맞지 않고, 요약 없이 검색만은 에이전트가 30건 밖을 여전히 모르고 사람이 매일 쓸 표면도 없다.

**새 테이블(모두 신규 migration, `server/Migrations/`, 이름은 `mem_*`)**

| 테이블 | 핵심 칼럼 | 비고 |
|---|---|---|
| `mem_digest` | `workspace_id, channel_id, thread_root_id?, level(window/day/week), from_seq, to_seq, body, source_count, model, prompt_version, stale, created_at` | L1. `(channel_id, level, to_seq)` 유니크로 멱등 |
| `mem_cursor` | `workspace_id, channel_id, last_seq, lease_token, leased_until` | 채널별 워터마크. **요약 적용과 같은 tx에서만 전진**(충돌 시 구간 누락 방지) |
| `mem_item` | `workspace_id, space_kind(channel/personal/agent_self), channel_id?, owner_member_id?, agent_member_id?, kind(decision/fact/commitment/preference/procedure), origin(extracted/confirmed/curated/synthesized), body, subject_key?, valid_from, valid_to?`(사실 시간)`, recorded_at, retired_at?, retired_reason?`(시스템 시간)`, supersedes_id?, merged_into_id?, confidence, reinforce_count, last_seen_at, forget_after?, topic_id?, content_hash, extractor_version, terms tsvector, embedding vector(N)?` | L2. `content_hash`로 같은 날 같은 내용 멱등 |
| `mem_evidence` | `workspace_id, item_id \| digest_id, message_id, channel_id` | 근거 링크. **본문·발췌 저장 금지**(id만) |
| `mem_topic` | `workspace_id, channel_id?, parent_id?, path, label, live_count, summary, summary_evidence_hash, split_lock_until` | L3. 공간(채널)별 트리 |
| `mem_event` | `workspace_id, target_kind, target_id, action(created/confirmed/edited/merged/superseded/retired/forgotten/served/withheld/reset), actor_member_id?, detail jsonb, created_at` | 감사 원장. **잊기는 본문 없이 id만 남긴다** |
| `mem_serving` | `workspace_id, run_id, digest_ids[], item_ids[], withheld_count, budget_chars, used_chars, created_at` | 에이전트 한 턴의 영수증 |
| `mem_settings` | 워크스페이스: `enabled, paused, daily_token_cap, reset_epoch` · 채널: `excluded` · 개인: `paused` | 스위치(D9) |

- 모든 테이블은 `workspace_id` + RLS ENABLE/FORCE + 테넌트 정책이고, D6의 읽기 정책이 더해진다. 신규 테넌트 테이블이라 RLS 정책 대상이다(AGENTS.md). 쓰기 경로에 BYPASSRLS를 쓰지 않는다. Rust는 라이브 DB를 요구하는 `query!` 대신 sqlx 런타임 쿼리를 쓴다.
- **결정 변경은 행을 고치지 않고 새 항목을 추가하고 옛 항목의 `valid_to`를 닫는다**(Graphiti 식). `retired_*`는 「틀렸다·잊었다·병합됐다」처럼 시스템이 내리는 것이고 `valid_to`는 「예전엔 맞았지만 지금은 아니다」이다. 둘을 섞지 않아야 결정 타임라인이 그려진다.
- 벡터 칼럼 차원은 새 테이블이라 자유롭다. M3 결정(D8) 전에는 칼럼을 만들지 않는다.

### D4. 쓰기는 추가만, 정리는 백그라운드

| 경로 | 하는 일 | 하지 않는 일 |
|---|---|---|
| 쓰기(핫 패스) | 요약 워커가 구간을 읽고 `{digest, item 후보[]}`를 **추가만** 한다. 후보는 `origin=extracted`, 근거 message id 필수. 사람의 「기억해 줘」·제안 카드 수락은 `origin=confirmed` | 기존 항목 수정·삭제·병합(mem0 v3 원칙 — `prompts.py:468`) |
| 정리(백그라운드) | ① 중복 병합(같은 공간·같은 kind, 키워드 유사도 또는 벡터 거리 후보 → LLM 판정 → 근거를 합치고 한쪽 `merged_into_id`) ② 모순 시 기간 닫기 ③ 감쇠(`forget_after` 경과 + 재관찰 없음 → `retired_reason=decayed`) ④ 주제 배정·분할 ⑤ 주제 요약 재합성 ⑥ 요약 롤업(창→일→주) | `origin=curated/confirmed` 항목의 자동 감쇠·자동 병합(사람이 확정한 것은 사람에게 제안만) |

- 모든 정리는 `mem_event`에 남기고 되돌릴 수 있어야 한다. 추가만 + 기간 닫기이므로 원본은 남는다.
- **입력 필터(수집 정책)**: 잡담·시크릿·추측은 제외한다. **에이전트·봇 발언은 맥락으로만 읽고 사실로 쓰지 않는다.** **연결 도구가 원본인 상태(PR·이슈 상태, 배포, 지표, 캘린더, 작업 링크 상태 — ADR-0194)는 저장하지 않고 매번 라이브로 조회한다.** 날짜가 걸린 사실에는 `YYYY-MM-DD`를 본문에 넣는다. 시크릿은 LLM 호출 전에 간단한 패턴으로 차단한다.

### D5. 검색과 융합

- **신호**: ① 키워드(한국어 토큰 `terms tsvector`, 토큰화는 스파이크로 결정) ② `pg_trgm` 부분일치 보조(두 음절 한국어는 trigram 인덱스를 잘 못 탈 수 있어 스파이크에서 실측 — R4) ③ 벡터(M3, D8) ④ 엔티티·주제 부스트(같은 `subject_key`·`topic_id`) ⑤ 시간(현재 유효 `valid_to IS NULL` 우선, 최근성).
- **융합**: RRF k=60(Hindsight `fusion.py:29`, Graphiti `search_utils.py:1775` 이식) → 상위 N.
- **권한은 검색 SQL 바깥에서 거르지 않는다.** RLS 정책이 행을 가리고, 청중 축소(D6-4)는 같은 쿼리 안의 좁히기 술어로만 한다. 앱 계층 사후 필터 금지는 ADR-0129 증보1에서 이어받는다.
- 메시지 검색(#500, ILIKE+trgm)과 별개다. 한국어 토큰화 스파이크 결과는 #500에도 넘긴다.

### D6. 권한 — 가장 좁은 곳에 저장, 근거를 전부 읽을 수 있을 때만 읽는다 (Q6=A, Q12=A)

1. **가장 좁은 곳에 저장**: 항목·요약은 근거가 나온 **채널 하나**(또는 개인 공간)에만 쓴다. 여러 채널을 합친 항목은 만들지 않는다. 주제 합성도 채널 안에서만 한다. (합성을 여러 채널로 넓히면 결과가 근거 채널 모두의 멤버에게만 보여 거의 아무에게도 안 보일 수 있고, 공개 채널 근거 합성은 R1 확인이 필요해 채택하지 않았다.)
2. **읽기 = 근거를 전부 읽을 수 있을 때만**: 행의 모든 `mem_evidence.channel_id`를 뷰어가 지금 읽을 수 있고 근거 메시지가 `state <> 'deleted'`일 때만 보인다. 근거가 하나라도 안 보이면 행 전체를 가린다(합성 기억은 근거 채널 **교집합**으로만 보임). 요약(digest)도 같은 규칙이다. 40건 구간에서 한 건만 지워져도 그 요약은 다시 만들어질 때까지 가려지는데 **의도한 동작이다**(지운 내용이 요약으로 남으면 안 된다). 복구는 삭제 이벤트 즉시 재생성과 D10의 「읽을 때 요약」이 맡는다.
3. **RLS로 집행**: `app.member_id` GUC 선례(`server/Migrations/082_message_reminder.sql:47-55`)를 따라 정책 `USING`에 「같은 워크스페이스 AND (개인 공간이면 소유자 = `app.member_id`) AND 근거 전부 읽기 가능」을 넣는다. 「채널 읽기 가능」은 **메시지 읽기 경로와 같은 규칙을 SQL 함수 하나로** 뽑아 두 곳이 같이 쓴다. 현행 검색은 탈퇴하지 않은 멤버십 JOIN이다(`search.rs:17-19`). **공개 채널을 비멤버가 읽을 수 있는지(R1)는 확인하지 못했다 — #3161(스키마 이슈)이 함수를 정의하기 전에 메시지 읽기 경로로 먼저 확정하고 ADR 부록이 아닌 PR 본문에 근거를 남긴다. 확정 전 기본은 「탈퇴하지 않은 멤버만」이다(좁은 쪽).**
4. **청중 축소(에이전트 답)**: 에이전트 답은 채널의 **모든 멤버가 본다.** 그래서 RLS(요청자 기준) 위에 「근거 채널 = 답이 올라갈 채널 자신」이라는 좁히기 술어를 더한다(안전한 기본값). 요청자 DM(사람↔에이전트)에서만 요청자 권한 합집합을 쓴다(company-brain `read-scope.ts:12`의 DM 규칙만 채택, 그룹 채널에서는 합집합 금지). 공개 채널 근거까지 넓히는 것은 R1 확인 뒤 별도 결정으로만 한다. (요청자 권한 합집합을 그룹 채널에도 쓰면, 비공개 #hr 멤버 X가 공개 채널에서 에이전트를 부를 때 #hr 내용이 채널 전원에게 샌다.)
5. **원본 변화 연쇄** (Q9=A)
   - 원본 메시지 삭제: 즉시 가림(정책의 `state <> 'deleted'`), 정리 잡이 근거 0개가 된 항목을 `retired_reason=source_deleted`로 내리고, 삭제 메시지를 포함한 요약은 `stale=true` → 다음 주기(또는 삭제 이벤트 즉시)에 다시 만든다.
   - 채널 퇴장: 정책이 멤버십을 매번 보므로 자동으로 가려진다(파생물 수정 불필요).
   - 채널 보관(`channel.archived_at`): 메시지 읽기 규칙을 그대로 따른다.
   - 공개↔비공개 전환: `channel.kind`를 바꾸는 코드 경로를 찾지 못했다(R2 [?]). 규칙이 읽기 시점 계산이라 생기더라도 자동으로 맞는다.
   - 워크스페이스 기억 초기화: `reset_epoch` 증가 + 전량 삭제. 진행 중이던 쓰기는 epoch가 달라 버린다(company-brain `entities.ts:55-63`).
6. **전 테넌트 폴링 예외 최소화**: 기억 읽기는 API 프로세스(NOBYPASSRLS)의 tx 안에서 한다. 전 테넌트 폴링 예외를 가진 agent-worker 쪽에서 기억 행을 직접 읽지 않는다. 요약 워커가 워터마크·리스를 잡는 경로도 tx마다 `SET LOCAL app.workspace_id`를 건다.

- **증보 (2026-09-30, #3168 M2, 보안 검수 M-2)** — D5 「권한은 검색 SQL 바깥에서 거르지 않는다」와 D6-6 「전 테넌트 폴링 예외 최소화」의 항목(L2) 검색 구현:
  - **`mem_search_items`(API)는 `SECURITY DEFINER` 함수다(증보: 마이그레이션 147부터 PUBLIC이 아니라 `momo_app`만 EXECUTE, #4381 — 아래 「PUBLIC」 서술은 105 당시의 것).** 이유: pg_trgm의 `<%`는 leakproof가 아니라 RLS 아래에서(정의자 포함, FORCE) 정책 함수가 워크스페이스의 **모든 행에 먼저** 돈다. 항목 4.9천 개에서 검색 165 ms(행당 ~30 µs, 선형), 후보를 낱말 유사도로 먼저 좁히는 정의자 판은 같은 데이터에서 26 ms(GIN 인덱스도 같은 이유로 어느 경로에서든 쓰이지 않아 만들지 않았다). 당시에는 PUBLIC이었고 지금도 함수 안에서 `session_user`가 `momo_app`(또는 슈퍼유저)이 아니면 42501 — BYPASSRLS 로그인이 GUC를 스스로 정해 본문을 읽는 길을 막는다. 역할이 마이그레이션보다 늦게 생겨도 EXECUTE 부여 순서에 기대지 않으려 함수 안에서 검사한다.
  - **권한 규칙의 정의는 하나다**: `mem_item_readable_by(항목, 뷰어)`. RLS 정책(`mem_item_evidence_ok`, GUC 뷰어)과 검색 본체가 같은 함수를 부른다. 검색은 그 앞에 「뷰어의 활성 멤버십 채널(개인 공간은 소유자 본인)」 좁히기를 한 번 더 두어(타이밍 오라클 제거, 스캔 축소) 읽을 수 없는 채널의 항목에는 낱말 비교조차 하지 않는다. 그 밖의 **앱 계층 사후 필터는 없다.**
  - **서빙은 청중 좁히기 없이 돌지 않는다.** 본체 `mem_search_items_core`는 소유자 말고는 EXECUTE할 수 없고(`momo_memory`도 못 부른다), 서빙 진입점 `mem_search_items_for`(워커 전용, 뷰어=요청자를 인자로)는 답 채널이 필수(NULL이면 22023)이며 `mem_item_audience_ok`(D6-4 + 답 채널·요청자 개인 스위치)를 통과한 항목만 돌려준다. 열람(`mem_search_items`)은 답 채널을 받지 않는다.
  - 시험(`mem_item_conformance_pg`, 격리 PG): 검색 결과 == RLS로 읽히는 행 ∩ 일치(뷰어별 대조), 멤버십 좁히기와 읽기 규칙이 서로 독립된 벽이라는 것(하나씩 제거해 둘 다 빠질 때만 샘), `session_user` 가드 제거 시 `momo_worker`가 읽는 RED, 서빙 좁히기·질의 길이 상한(200자) 제거 RED. 알려진 한계: 지연은 워크스페이스 항목 수에 선형(PR #3200 측정표); M3의 후보 축소·벡터 융합이 다룬다.

### D7. 서빙 순서·예산·영수증

- **조립 위치**: 서버의 멘션 잡 페이로드 생성(`momo-agent/src/mention.rs:685` `mention_job_payload`, 창은 `message.rs:1906`). API 프로세스 tx 안이라 RLS가 그대로 걸린다.
- **블록 순서**(워커 `context.rs:123` `SystemBlocks`에 칸 추가): 운영자 프롬프트 → 현재 시각 → **프로필 블록(상시, ≤1,500자, 예산 절사 밖)** → **이 채널·스레드의 최신 요약(30건 창보다 오래된 구간, ≤3,000자)** → **질의 조립 항목(상위 k, ≤3,000자, 항목마다 `[mem:<id>]` 표시)** → 대화 창.
- **예산**: 글자 수 근사다(현행 24,000자와 같은 방식). 기억 블록은 별도 예산(기본 6,000자)을 두고 영수증에 `budget_chars/used_chars`를 남긴다. 토큰 단위 전환은 범위 밖이다.
- **영수증(`mem_serving`)**: 실린 digest·item id와 **보류 개수**를 run별로 저장한다. 보류 개수는 「요청자는 볼 수 있지만 청중 규칙(D6-4) 때문에 이 채널 답에 싣지 않은 개수」이다. RLS가 가린 행은 서버도 모르니 세지 않는다. 답글의 「기억 n개 참고」 칩이 이를 읽는다. 보류는 **내용 없이 개수만** 요청자에게 보인다.
- **에이전트 쓰기**: 에이전트는 도구로 **제안만** 한다(채널에 제안 카드). 저장·권한·무효화는 서버가 집행한다(ADR-0129 D6 승계).

- **증보 (2026-09-29, #3163)**: 서빙 조립은 API 프로세스가 아니라 **agent-worker**가 한다. 워커는 tx마다 `SET LOCAL ROLE momo_memory`(NOBYPASSRLS, 테이블 권한 없음)로 바꾼 뒤 정의자 함수(`mem_serve_requester` · `mem_serve_candidates` · `mem_record_serving`, `mem_definer` 소유, EXECUTE는 `momo_memory`만)로만 읽고 쓴다 — 워커 본래의 BYPASSRLS로 `mem_*`를 읽지 않는다는 D6-6의 목적은 유지된다. **묻는 사람(requester)은 잡 페이로드가 아니라 run 행에서 DB가 유도한다**(`agent_run.trigger_message_id`의 활성 human 작성자, 없거나 에이전트면 `parent_run_id` → 트리거 메시지를 쓴 run 순으로 가장 가까운 사람). 답 채널도 run 행의 것이다. 요청자가 없는 run(환영·예약)은 아무것도 싣지 않는다. 근거: 보안 검수 M-2(#3199).

- **증보 (2026-09-30, #3169, M2)** — 질의 조립 항목 서빙과 「기억해 둘게요」 제안(D4 「에이전트는 도구로 제안만」, D9 편집 행, D6-2):
  - **항목 서빙**: 기억 블록에 요약 다음의 **둘째 섹션**(`<기억 항목 참고자료>`)이 붙는다. 예산은 요약 3,000 + 항목 3,000 = 6,000자(`MEMORY_SERVE_ITEM_BUDGET_CHARS`, 영수증 `budget_chars` = 둘의 합, `used_chars` = 둘의 렌더링 합). 항목은 `mem_serve_items(run)`(워커 전용 정의자 함수)이 정한다: **요청자·답 채널·질의를 모두 run 행에서** DB가 유도한다(질의 = 트리거 메시지 본문, `@멘션` 제외 앞 400자). 스위치(워크스페이스·답 채널·요청자 개인 일시정지)와 요청자의 채널 읽기를 확인한 뒤 `mem_search_items_for`만 통과한 항목을 돌려준다 — 청중 규칙(D6-4: 답 채널 자신, 1:1 에이전트 DM에서만 요청자 합집합)은 그 안의 `mem_item_audience_ok`에 있고 Rust는 다시 거르지 않는다. 항목마다 `[결정 · 2026-09-20 · 사람이 확인 · 근거 2개 · mem:<id>]` 라벨(서버 어휘만)과 한 줄로 납작하게 편 본문이 실린다. 본문의 대괄호는 전각으로 바꿔 `[n]` 근거 표시·라벨을 흉내 낼 수 없다.
  - **영수증**: `mem_record_serving`(같은 시그니처로 교체)이 요청자를 run 행에서 다시 유도해 인자와 대조하고(22023), 실은 **항목도** 요약처럼 청중 규칙을 통과해야 한다(23514). 재시도(23505)는 요약·항목 id가 **둘 다** 같을 때만 블록을 싣는다(`mem_serving_record_of`). **보류 개수는 요약 범위로 유지한다**: 항목 검색은 청중 규칙 밖 항목을 세지 않고 건너뛴다(재정의하면 규칙이 셋이 된다).
  - **제안 저장은 `mem_item`이 아니라 별도 테이블 `mem_proposal`이다.** `mem_item`은 검색·서빙·정책이 읽는 표면이라 거기 pending 행이 있으면 「수락 전에는 읽히는 기억이 아니다」를 정책 조항 하나에 걸게 된다. 별도 테이블이면 구조가 보장한다. 제안 행은 에이전트·채널·요청자를 run 행에서 받고, 근거(1~8개)는 **run 채널의 살아 있는 사람 메시지**(트리거 뒤가 아니고 200개 앞보다 오래되지 않음, 에이전트·요청자 둘 다 읽는 채널, run 시작 뒤 수정되지 않음)여야 하며 시크릿 모양은 거부한다. 요율 제한: run당 3건 · 채널의 대기 제안 20건 · 에이전트당 시간당 30건(54000). 14일 뒤 만료.
  - **누가 수락하나**: 제안된 채널을 지금 읽을 수 있는 **활성 사람 멤버 누구나**(D4 사람의 제안 카드 수락 = `origin=confirmed`, D9 편집·잊기 = 근거 채널 멤버, D6-2). 요청자에게 특권을 주지 않는다 — 제안 카드는 채널 타임라인의 1급 객체(plan V3)라 요청자가 자리를 비웠다고 채널의 결정이 기억되지 못하면 안 된다. 에이전트는 수락할 수 없고, **게스트(워크스페이스 역할 또는 그 채널의 멤버십 역할이 guest)도 수락·거절할 수 없다**(#3209 「게스트는 편집·잊기 불가」와 같은 결정 — 보안 검수 M-2; DB의 `mem_proposal_decider`가 42501로 거부하고 라우트 검사는 두 번째 벽이다. 게스트도 카드는 읽는다). 권한 없음과 모르는 id는 같은 42501(403)이다(존재 오라클 없음). 수락은 근거를 **수락하는 사람 기준으로** 전부 다시 검증한다(제안 채널의 메시지·삭제·제안 뒤 수정 없음·수락자가 읽을 수 있음·사람 작성·DM 합류 이후) — 제안이 저장한 것을 믿지 않는다. 1:1 에이전트 DM의 제안은 그 사람의 개인 공간 기억이 된다. 결정된 제안은 본문·근거 id를 지운 껍데기로 남는다(잊기가 제안 쪽에 본문을 남기지 않는다). 거절은 `mem_event`(`target_kind=proposal`, `action=rejected`)만 남긴다.
  - **보안 검수 보강(#3210)**: ① 트리거가 없는 run(`parent_run_id` 자식 run)은 「run 시작 시점의 채널 머리 seq」를 200개 창의 기준으로 삼는다(창을 건너뛰지 않음; 거부 대신 폴백 — A2A 위임 run도 정당한 요청자가 있다). ② 같은 채널의 제안은 중복 검사 전에 채널 단위로 직렬화하고 INSERT는 `ON CONFLICT DO NOTHING`이라 동시에 같은 내용이 와도 23505가 나지 않는다. ③ 만료된 대기 제안을 같은 내용이 막지 않도록 닫을 때 `decided_by`는 제안한 에이전트(shape CHECK가 결정자를 요구)이고 사건은 `rejected`가 아니라 `expired`로 남긴다. ④ 제안 API는 근거마다 작성자·seq(`evidence[]`)와 「호출자가 요청자인가」(`callerIsRequester`, 자기 수락 경고용 UI 조언)를 돌려준다. 메시지 본문은 싣지 않는다.
  - 근거: 보안 검수 M-2(#3199), #3200 M-2/M-4, 이 증보의 시험(`mem_proposal_conformance_pg`, `memory_serving_conformance_pg`).

### D8. 임베딩·벡터 (Q7=A)

벡터 없이 키워드+엔티티+요약으로 시작하고, M3(#3173)에서 **평가 세트로 부족분을 잰 뒤** 제공자를 정한다. 후보는 ① 팀 링크 제공자의 임베딩 API ② 로컬 소형 다국어 모델(Rust ONNX, 384차원급, 크레이트·모델 라이선스 [?]) ③ 벡터 없이 유지. 결정 전에는 `embedding` 칼럼을 만들지 않고, 결정 시 새 migration과 필요하면 후속 ADR 증보를 낸다.

- **증보 (2026-09-30, #3173 M3, 성재 결재)** — 결정: **② 로컬 임베딩**(`intfloat/multilingual-e5-small`, MIT, int8 ONNX, 384차원). 근거: 평가 스파이크(PR #3213, `docs/research/MEM-M3-vector-search-spike.md`) — 키워드는 유의어·외래어 표기 0.00, 약어 풀이 0.46, 질문형 0.18을 놓치고 로컬 e5-small은 이를 0.12~0.24로 올리며(손글씨 점검 top-1 10/12 vs 5/12), 제공자 API는 프리셋 4종 중 2종만 임베딩 엔드포인트가 있고 본문 전량 외부 전송이 API 프로세스 HTTP 0(ADR-0147)과 충돌한다.
  - **위치**: agent-worker 프로세스(서빙 경로)에서만 모델을 실행한다. API 프로세스와 브라우저 검색(`mem_search_items`)은 M3에서 키워드만이다. 워커 이미지에 모델 118 MB와 ONNX Runtime 공유 라이브러리가 들어가고, 이미지 빌드 때 외부 다운로드 2건(Hugging Face 고정 리비전 + sha256 검증, GitHub microsoft/onnxruntime 릴리스 고정 버전 + 아키텍처별 sha256)을 수용한다. 가중치는 git에 넣지 않는다. (결재 때 예상한 두 번째 다운로드는 `ort-sys`의 cdn.pyke.io 정적 라이브러리였으나, 그 바이너리는 bookworm보다 새 GCC로 빌드돼 bookworm 빌드 이미지에서 링크가 실패해 — `__cxa_call_terminate` — Microsoft 공식 릴리스를 `ort-load-dynamic`으로 실행 시 적재하는 것으로 바꿨다. 라이선스(MIT)·다운로드 건수는 같고 cargo 빌드는 오프라인 가능해진다.)
  - **증보 (2026-11-19 #5995 · 2026-11-23 #6012 개정)**: ONNX Runtime 라이브러리의 **둘째 출처** — 빌드 인자 `ORT_SOURCE`(`own-image` 또는 `upstream`, 현재 기본값 `own-image`)가 **고른 한 길만** 실행한다(자동 전환 없음). `ORT_SOURCE=upstream`이면 Microsoft 릴리스 tgz만 받아 tgz sha256을 확인하고 `ORT_OWN_IMAGE`는 풀지 않으며, 받기나 해시 확인에 실패하면 출처를 바꾸지 않고 실패한다. `ORT_SOURCE=own-image`이면 digest로 고정한 우리 발행 앱 이미지(`server-rust/Dockerfile`의 `ORT_OWN_IMAGE`)에서만 같은 라이브러리와 라이선스 파일 둘을 꺼내고 github.com은 부르지 않는다. 두 길 모두 공통 `ort-payload` 단계 끝에서 라이브러리(아키텍처별)와 라이선스 파일 둘의 sha256을 대조한 뒤에만 `/out`으로 내보내므로 수용한 불변식(버전 고정 + 아키텍처별 sha256)은 그대로이고 파일 해시가 더해진다. 바깥 출처는 여전히 위 2곳이고 셋째 출처는 우리 레지스트리(ghcr.io)다 — `ORT_SOURCE=own-image`인 빌드에서는 그 digest가 지워지거나 비공개가 되면 이 단계가 실패한다(보존 규칙·발행 전 점검은 `docs/RELEASING.md` §1.5, `scripts/check_ort_own_image.sh`).
  - **저장**: 새 테이블 `mem_item_embedding(item_id, model)` — 칼럼이 아니라 모델별 행(모델 교체 = 새 `model` 값으로 병행 백필). RLS FORCE, 어떤 런타임 역할에도 테이블 권한 없음(임베딩은 본문 복원 재료라 본문과 같은 등급). 쓰기·백필 읽기는 `momo_memory`만 부르는 정의자 함수(`mem_set_item_embedding`, `mem_items_to_embed`, `mem_embedding_stats`). 항목이 지워지면(잊기 포함) FK CASCADE로 함께 지워진다. `mem_digest`는 임베딩하지 않는다(요약 서빙은 질의가 아니라 청중 규칙이 고른다). ANN 색인은 만들지 않는다(정확 스캔이 워크스페이스당 수천 행에서 0.5~3 ms이고, 필터 걸린 HNSW는 기본 설정에서 재현율 0.10).
  - **융합**: 서빙 진입점 `mem_serve_items_fused`(요청자·답 채널·질의는 run 행에서 DB가 유도; 질의 본문은 `mem_serve_query`로 같은 게이트에서 받아 워커가 임베딩)가 키워드 후보(`mem_search_items_core`)와 벡터 후보를 **가중 RRF(키워드×2 : 벡터×1, k=60)**로 합친다. 벡터는 순위 신호일 뿐 권한이 아니다: 후보는 멤버십 좁히기 → 거리순 → `mem_item_readable_by` + `mem_item_audience_ok` 통과분 K개이고(**거른 뒤 자른다**, L-3), 융합은 이미 걸러진 두 목록 위에서만 한다. 최소 유사도·상대 마진·벡터 전용 3개 상한이 「가까운 무관 항목」을 막는다(e5 코사인은 좁은 대역이라 절대 문턱만으로는 못 거른다). 정의자 함수 허용 목록·잠금은 마이그레이션 107이 갱신한다.
  - **신뢰 경계(보안 검수 M1)**: `mem_items_to_embed`는 뷰어 좁히기 없이 워크스페이스의 살아 있는 항목 본문을 `momo_memory`에게 내준다 — 로컬 임베딩을 하려면 워커가 본문을 읽어야 하고, 요약 워커가 이미 모든 채널의 메시지 본문을 읽는 것과 같은 신뢰 경계다(프로세스 밖으로 나가지 않는다). 함수는 `momo_memory`만 부를 수 있고 스키마 시험의 「뷰어 없는 본문 반환 함수」 예외 목록에 이름이 올라 있다. 폐기(retired)·stale 이 된 항목의 벡터는 그 순간 트리거로 지운다.
  - **실패 격리**: 질문 임베딩은 자기 예산(250 ms) 안에서만 기다리고, 모델 미로드·바쁨·느림·오류·융합 SQL 오류는 모두 M2의 키워드 전용 읽기로 되돌아간다. 답은 어떤 경우에도 나간다.
  - **미측정(runtime-unverified)**: x86 Linux/Railway 지연·RSS, 실제 질문 분포, 게이팅 융합("키워드가 충분히 맞았으면 벡터는 채우기만") 튜닝.

### D9. 사용자 제어·제공자·동의 (Q8=A)

| 제어 | 누가 | 동작 |
|---|---|---|
| 보기 | 전원 | 브라우저·영수증에서 **자기가 읽을 수 있는 것만** |
| 편집 | 근거 채널 멤버 | 새 항목을 `origin=curated`로 추가 + 옛 항목 `retired_reason=edited`(이력 남음) |
| 잊기 | 근거 채널 멤버(개인은 본인) | **즉시 영구 삭제** + `mem_event`에 id만 |
| 일시정지 | 개인·채널·워크스페이스 관리자 | 수집·서빙 중지, 데이터 유지 |
| 초기화 | 워크스페이스 관리자 | 전량 영구 삭제(`reset_epoch`) |
| 채널 제외 | 채널 관리자 | 그 채널은 요약·추출 안 함 |
| 출처 | 전원 | 모든 항목·요약에 근거 메시지 역링크 |

- **LLM**: 기본 AI의 `summary` 행(#3039로 저장, #3146이 첫 인사에 연결, ADR-0147)을 요약·추출에 쓴다. 행이 안 풀리면 #3146의 정직한 실패를 그대로 따른다(모델을 부르지 않고 audit, 요약 카드에 「요약을 만들 AI 연결이 없어요」). **개인 구독 경로로는 가지 않는다.** 모델 출처 계약은 #3162가 집행한다.
- **동의**: `summary` 행은 운영자가 팀 링크로 고른 제공자다. 다만 에이전트 답은 멘션받은 때만 내용을 보내는 반면, 요약 워커는 **채널 내용을 먼저 전부** 보낸다. 개인정보 자세가 달라서 다음을 전제로 한다. ① **워크스페이스 관리자용 기억 스위치 하나** — **팀 인스턴스는 켜서 시작** ② **팀 고지**(스위치를 켤 때·설정 화면에 무엇이 어느 제공자로 가는지 명시) ③ **사람끼리의 DM은 요약·추출에서 기본 제외**(참여자 전원이 켜야 포함, 사람↔에이전트 DM은 그 사람의 개인 공간으로만 저장) ④ **채널 제외 스위치** ⑤ 개인 일시정지. 외부 출시 때 기본값은 다시 정한다(R9).
- 옛 `workspace.memory_external_provider_consent`(035)는 쓰지 않는다. 옛 스키마는 D11에서 내린다.
- **증보 (2026-09-30, #3208 M2, 기억 브라우저 편집·잊기)** — D9 표의 「편집」「잊기」 구현:
  - **권한은 D9 표 그대로다**: 편집·잊기 모두 저장 채널과 모든 근거 채널을 지금 읽을 수 있는 사람(개인 공간은 소유자)이다. 새 규칙을 만들지 않고 읽기 규칙 `mem_item_readable_by(항목, 행위자)` 하나를 쓴다. 관리자 전용으로 좁히지 않는다. 읽을 수 없는 항목의 편집·잊기는 없는 id와 **같은 404**다(존재 오라클 금지, #3199 F1). 읽을 수 있지만 할 수 없는 상태(이미 내려간 항목·새 버전이 있는 옛 버전)만 409다.
  - **쓰기 경로는 워커가 아니라 API가 부르는 정의자 함수 둘**(`mem_edit_item`, `mem_forget_item`, 마이그레이션 106)이다. 사용자의 동기 조작이고, 워커 경유는 큐·회신 경로를 새로 만들면서 쓰기를 더 넓은 역할에 맡길 뿐이라 보안 이득이 없다. 신뢰 경계는 `mem_search_items`와 같다(증보: 147부터 `momo_app`만 EXECUTE, #4381): 함수 안의 `session_user` 가드(momo_app/슈퍼유저만, BYPASSRLS 로그인이 GUC를 스스로 정해 남의 이름으로 쓰는 길을 막는다), 행위자는 인자가 아니라 `app.member_id`에서 유도하고 활성 사람(kind='human')이어야 한다. `mem_definer`의 권한은 `UPDATE(retired_at, retired_reason)`와 `DELETE`만 넓어진다(본문 등 다른 열은 여전히 못 고친다).
  - **편집(D4 추가만)** = 새 항목(`origin=curated`, `supersedes_id`, 같은 채널·공간·근거) 추가 + 옛 항목 `retired_reason=edited`(이력). 근거는 옛 항목 것을 `created_at`까지 그대로 옮긴다. 이벤트는 새 항목 `edited`, 옛 항목 `superseded`(id만). 새 본문은 `mem_add_item`과 같은 방어선(1..600자, 시크릿 모양 거부)을 지난다.
  - **잊기 = D9·D10 그대로 즉시 영구 삭제**다(`retired_reason='forgotten'`으로 숨기는 것이 아니다). 항목과 옛 버전 사슬(`supersedes_id`)과 근거 링크를 지우고 `mem_event`에는 id·개수만 남긴다. 새 버전이 있는 옛 버전만 잊는 것은 거부한다(최신 버전을 잊으면 사슬 전체가 지워진다).
  - **재추출 억제(보안 검수 M-5)**: 잊기는 `mem_suppress`(워크스페이스·채널·content_hash, **해시만**, FORCE RLS, 정의자 전용)에 잊은 해시를 남기고, `mem_item`의 BEFORE INSERT 트리거가 모든 삽입 경로(`mem_add_item`, 제안 수락 등)에서 `origin<>'curated'` 삽입을 건너뛴다. 사람이 직접 고쳐 쓴 `curated`(편집)는 막지 않는다. 같은 해시의 죽은·내려간 쌍둥이 행(stale·retired)은 잊을 때 함께 지운다(M-1) — 살아 있는 쌍둥이는 행위자가 읽을 수 있는지 알 수 없어 건드리지 않는다. **요약(digest) 본문에는 사실이 요약이 다시 만들어질 때까지 남아 있을 수 있다** — 그래서 UI 문구는 「다시는 나타나지 않아요」를 약속하지 않는다(M3 #3172가 요약 재생성·정리를 다룬다).
  - **편집의 같은 본문 항목(M-2)**: 같은 채널·같은 해시의 살아 있는 다른 항목이 있으면 읽을 수 있든 없든 「변경 없음」과 같은 22023(→ 일반 422)이다. 409로 구분해 주면 숨은 항목의 존재가 새기 때문이다(가장 덜 드러내는 쪽). 근거를 잃은(죽은) 옛 행이면 stale로 내리고 편집을 계속한다.
  - **guest 제외(M-6, 결정)**: D9의 「근거 채널 멤버」는 채널·워크스페이스 `guest` 역할을 포함하지 않는다고 좁혀 읽는다 — guest는 RLS대로 읽을 수는 있지만 편집·잊기는 정의자 함수가 42501(→ 403)로 거부한다(읽을 수 있는 사람에게만 닿는 답이라 오라클이 아니다). 새 본문을 쓴 사람은 `mem_event('edited')`의 행위자이고 API의 `editedByMemberId`/`editedAtMs`로 UI에 보인다. 읽기·쓰기 권한이 어긋나는 유일한 축이다.
  - **알려진 한계**: 요약 본문(위), 그리고 지운 항목의 근거 메시지를 포함한 요약이 재생성될 때의 추출은 억제 표가 막지만 요약 자체의 정리는 M3다.

- **증보 (2026-09-30, #3212 M2, 초기화 + 팀 고지의 서버 쪽)** — D9 표의 「초기화」와 동의 ②「팀 고지」:
  - **초기화 = `mem_reset_workspace(기대 세대)`(정의자 함수, API 세션 전용)**: owner/admin(사람)만, 게스트·멤버·에이전트는 42501(→ 403). 워크스페이스의 요약·항목(옛 버전 사슬 포함)·근거·임베딩·주제·주제 요약·대기 제안·영수증·정리 상태를 `mem.op='reset'` 표지 아래 **영구 삭제**하고 `reset_epoch`를 +1한다(`reset_epoch`는 이 함수만 올린다 — 트리거). `POST /v1/workspaces/{ws}/memory/reset`, 본문 `{confirm: true, expectedEpoch}`; 기대 세대가 현재와 다르면 409(두 번 누름·재시도가 다시 지우지 않는다). 감사 `memory.reset`(행위자·세대만).
  - **남기는 것**: 스위치(`mem_settings`)는 그대로 — 초기화는 데이터를 지우지 설정을 되돌리지 않는다. **「잊은」 해시·메시지 id(`mem_suppress`, `mem_suppress_msg`)는 남긴다**: 본문이 없고, 사람이 명시적으로 잊은 사실이 관리자의 초기화 뒤에 다시 추출되면 개인정보 조치가 뒤집힌다. 일일 토큰 사용량(`mem_usage`)은 비용 원장이라 남긴다(지우면 초기화로 상한을 우회한다). 이벤트 원장(`mem_event`)은 D10대로 id만 남는 추가 전용 원장이라 그대로 두고 `reset` 한 줄(행위자·세대·지운 행 수)만 더한다 — 이 행은 채널 열이 없어 누구에게도 읽히지 않는다(사람이 보는 흔적은 audit_log).
  - **초기화 뒤에는 새 메시지에서만 다시 쌓는다**: 커서를 지우면 워커가 채널을 처음 보는 것으로 여겨 backfill(14일)만큼 옛 메시지를 다시 요약해 지운 기억이 되살아난다. 그래서 모든 채널 커서를 지금의 채널 헤드로 옮기고 `mem_cursor.reset_floor_seq`에 같은 값을 적는다.
  - **경합(진행 중인 요약이 초기화 뒤에 쓰지 못한다)**: 기억의 내용이 메시지에서 새로 만들어지는 쓰기는 `mem_apply_digest`(메시지→요약)와 `mem_add_item`(요약→항목) 둘뿐이다. ① `mem_reset:<ws>` advisory 락을 이 둘은 공유로, 초기화는 배타로 잡아 직렬화한다(락 순서: 메시지 행 → 채널 advisory → 워크스페이스 reset advisory → 행). ② 세대 울타리: 근거 메시지 seq가 채널의 `reset_floor_seq` 이하이면 `mem_apply_digest`·`mem_add_item`·`mem_propose_item`이 전용 SQLSTATE `55R01`로 거부한다(예외 없음 — 스레드 뿌리도 근거가 될 수 없다; 워커는 재시도하지 않고 건너뛴다). ③ **읽기 단계 차단(보안 검수 H-1)**: 워커는 `mem_cursor_state`로 `reset_floor_seq`를 알고, 창·스레드 후보·스레드 창(뿌리 포함)·범위 재읽기·롤업 근거·일 경계 읽기를 모두 그 값 뒤로 좁힌다 — 초기화로 지워진 본문은 모델 호출에도 토큰 예약에도 들어가지 않는다(울타리는 경합 뒤 마지막 벽이다). 시계도 워커가 들고 다니는 세대 값도 필요 없다. 그 밖의 워커 쓰기(정리·임베딩·주제)는 지워진 항목·주제의 id를 참조하므로 스스로 실패한다. 사후 검사: 삭제 뒤에도 초기화 전의 항목·요약·주제·제안이 남아 있으면(RLS가 조용히 건너뛴 경우) 통째로 되돌린다.
  - **팀 고지 `GET /v1/workspaces/{ws}/memory/notice`**: 활성 사람 멤버 누구나(게스트 포함). 기억 켜짐/일시정지, 「기본 AI」 `summary` 행의 제공자(엔드포인트 라벨의 호스트, 알려진 프리셋이면 이름)와 모델 id, 임베딩(로컬, 전송 안 함), 읽는 것·읽지 않는 것의 기계 코드. `provider_default_ai`는 운영자 전용 RLS라 `app.provider_link_admin`을 일반 멤버 tx에 켜지 않고(`provider_link`의 봉인된 키까지 열린다) `mem_summary_provider()`(세 열·한 행)가 읽는다. 링크가 그 뒤에 바뀌었는지(`linkResolved`)는 운영자의 일이라 여기에 없다. 보내는 것의 코드는 요약 워커의 모델 호출 지점을 따른다: 채널 메시지 본문·작성자 표시 이름·에이전트 DM 본문(창·스레드 요약), `digest_text`(일/주 롤업 입력), `memory_item_text`(정리 판정이 비교하는 항목 본문), `topic_summary_input`(주제 라벨·요약 입력) — 소스 스캔 시험이 호출 지점과 코드 목록을 묶는다. API 함수 둘은 PUBLIC이 아니라 `momo_app`에만 EXECUTE를 준다(부트스트랩도 재부여).
  - **알려진 잔여 위험(기록)**: **L-1** 게스트는 사용자 지정 게이트웨이의 호스트를 보지 못한다(프리셋 이름 또는 「사용자 지정」만) — 관리자·멤버는 호스트를 본다. **L-2** 「잊은」 해시(`mem_suppress`)는 짧고 추측 가능한 문장이면 사전 대입으로 내용을 확인할 수 있다(해시만 남기는 설계의 한계; 초기화가 이것을 지우지 않는 대가) — 솔트/HMAC 도입은 별도 결정으로 미룬다. `reset_epoch`는 줄지 않는다(워크스페이스 행 삭제·감소 트리거가 막는다; 워크스페이스 삭제 연쇄만 통과).

### D10. compaction·양 처리 규칙

| 작업 | 트리거 | 비고 |
|---|---|---|
| 창 요약 + 항목 후보 | 채널 새 메시지 ≥40건, 또는 ≥5건 쌓이고 30분 정지 | company-brain 배치(180s·60건·8,000자, `channel-observe.ts:32-38`)보다 느슨하게 — 비용 우선 |
| 스레드 요약 | 스레드 답글 ≥15건 또는 스레드 정지 30분 | 채널 창과 별도 |
| 일간 롤업 | 매일 04:00(워크스페이스 시각) | 창 → 일간 |
| 주간 롤업 | 매주 월 04:00 | 일간 → 주간(Saga 증분식) |
| 정리 잡 | 매일 04:30 | 병합·기간 닫기·감쇠·주제 분할·주제 요약 |
| 삭제 연쇄 | 메시지 삭제 이벤트(outbox) 즉시 + 정리 잡 보정 | D6-5 |
| 읽을 때 요약 | 카드를 열었는데 최신 요약 뒤로 ≥10건이면 그 자리에서 창 요약 1회(**비용 상한 안에서만** — R7) | 매일 쓰는 체감 |

- **주제 분할**: 노드의 살아 있는 항목 ≥125이면 160개 샘플로 2~4 하위 주제로 재분류, 노드별 락(company-brain `split.ts` 이식). 분할 결과는 `mem_event`에 남기고 되돌릴 수 있다.
- **요약 보존**: 창 요약은 **90일** 뒤 일간·주간만 남긴다. 원문이 `message`에 그대로 있어 다시 만들 수 있다. 주간 요약은 워크스페이스 보존 정책이 생길 때까지 보존한다.
- **감쇠**: 영구는 결정+근거, 담당, 약속·블로커(완료 전까지), 반복 질문의 정답, 제약. 「오늘·이번 주」 상태와 단발 추론은 `forget_after` 14일이며 재관찰하면 `reinforce_count+1`과 `forget_after` 연장. **저장 안 함**: 연결 도구가 원본인 상태, 에이전트 자기 발언, 잡담, 시크릿. `confirmed/curated`는 자동 감쇠하지 않는다.
- **보존·삭제**: `retired` 항목은 90일 뒤 영구 삭제(근거 링크 포함). 잊기·초기화는 즉시 영구 삭제. 이벤트 원장은 id만 남는다.
- **비용 상한**: 워크스페이스 일일 토큰 상한(기본 20명 팀 추정치의 2배, 약 300k). 넘으면 ① 추출 중지 ② 요약 트리거를 ≥120건으로 늘림 ③ 관리자에게 표시. 도달은 audit에 남긴다.

- **증보 (2026-09-30, #3172 M3 A단계)** — 정리 잡(D4 「정리」 열)의 구현 결정. 주제 배정·분할·주제 요약(L3)은 이어지는 B단계 PR이 이 증보를 잇는다.
  - **위치·주기**: `momo-agent-worker`의 요약 루프 옆 셋째 루프(`consolidate.rs`), 채널마다 **하루 한 번**(워크스페이스 현지 `MEMORY_CONSOLIDATE_HOUR:MINUTE`, 기본 04:30 슬롯이 열린 뒤 첫 훑기; `mem_cons_state.last_run_at` + 리스). `mem_*`는 요약과 같은 방식으로 `SET LOCAL ROLE momo_memory` 정의자 함수(마이그레이션 108)로만 만진다. 토큰 없는 손질(근거 죽은 항목 내리기·감쇠·보존 삭제·대기 제안 정리·요약 정합)이 먼저 돌고, 모델 호출은 그 뒤다.
  - **예산**: 모델 호출은 요약과 **같은** 워크스페이스 일일 상한(`mem_reserve_tokens`)에서 예약하고, 정리는 상한의 `MEMORY_CONSOLIDATE_TOKEN_SHARE_PERCENT`(기본 80%)까지만 쓴다 — 요약이 정리에 굶지 않는다. 상한에 닿으면 그날 정리는 멈추고(`retry_after`, 기본 30분 뒤 재시도) audit `mem.consolidate.token_cap_reached`를 6시간에 한 번 남긴다. 채널당 모델 호출은 `MEMORY_CONSOLIDATE_MAX_CALLS`(기본 30). 모델이 없으면(요약 `summary` 행 없음) 손질만 하고 그날 슬롯은 끝난 것으로 본다.
  - **판정은 세 단어**: 후보 쌍(같은 채널·같은 공간·같은 종류, trigram 유사도 또는 결정끼리 같은 `subject_key`)마다 모델은 `duplicate | supersedes | distinct` 중 하나만 답한다(`supersedes`는 결정에만). **모델이 쓴 글은 이 잡이 저장하지 않는다.** 판정한 쌍은 `mem_cons_pair`에 캐시해 다시 묻지 않는다. 벡터 후보(#3173)는 `mem_cons_pairs`에 UNION 팔로 붙는다.
  - **병합**: 이긴 쪽 = 사람 확정(curated > confirmed) > 근거 많음 > 먼저 기록. 진 쪽은 `merged_into_id` + `retired_reason=merged`, 이긴 쪽에는 진 쪽 근거를 **옮기지 않는다**(재검수 A-1: 옮기면 진 쪽 작성자의 메시지 삭제가 이긴 쪽을 죽인다; 진 쪽은 자기 근거를 그대로 들고 병합됨)(`reinforce_count`·`last_seen_at`·`forget_after`도 합침). 이긴 쪽이 사람 확정이면 이긴 쪽은 **손대지 않고**(근거 합치기 없음) 진 쪽만 내려간다.
  - **결정 기간 닫기(Graphiti 식)**: 나중 결정이 앞 결정과 양립할 수 없으면 앞 결정의 `valid_to`를 뒤 결정의 `valid_from`으로 닫고 `closed_by_id`·`closed_at`을 남긴다(지우지도 retire하지도 않는다). **`supersedes_id`는 쓰지 않는다** — 잊기(`mem_forget_item`)가 그 사슬을 통째로 지우고 새 버전이 있는 옛 항목을 잊지 못하게 하기 때문이다(편집의 의미). 닫은 결정을 잊으면 닫힌 결정이 다시 열린다.
  - **사람이 만든 것은 제안만**: 지는 쪽·옛 쪽이 `origin=curated/confirmed`이면 DB가 자동 변경을 23514로 거부하고(두 겹: 라우팅 + 내부 함수), `mem_proposal(op='merge'|'close')`을 만든다(에이전트·요청자 없음, 본문은 항목 본문에서 서버가 조립, 채널당 대기 5건). 수락(`mem_accept_proposal`이 `op`로 갈라 `mem_cons_accept`)은 사람이 두 항목을 읽을 수 있을 때만 적용한다. 목록·상세 API는 아직 `op='add'`만 돌려준다 — 정리 제안 카드는 UI 후속 이슈(수락 경로는 SQL에 이미 있다).
  - **감쇠**: `forget_after` 경과 + 재관찰 없음 → `retired_reason=decayed`, **origin이 extracted/synthesized일 때만**. 재관찰은 `mem_add_item`이 「새 근거로 같은 내용이 다시 나올 때」(같은 근거로 요약을 다시 만든 것은 아니다) `reinforce_count+1`과 `forget_after` 14일 연장으로 처리한다. `forget_after`는 **편집에서 복사하지 않는다**(결정, #3209 L-7): 편집은 `origin=curated`를 만들고 curated는 감쇠하지 않는다.
  - **근거가 죽은 항목**: `mem_item_live=false`(근거 삭제·하드 삭제로 감소·읽은 뒤 수정)이거나 `stale`이면 origin을 가리지 않고 `source_deleted`(지워짐) / `source_edited`(수정됨)로 내린다. D6-5는 「근거 0개」라 했지만 읽기 규칙은 근거가 하나만 죽어도 항목을 이미 가리므로, 눈에 보이는 변화 없이 90일 삭제 시계만 시작된다(사람이 확정한 항목도 삭제 위생은 예외가 아니다).
  - **보존 삭제**: `retired` 항목은 `retired_at` 90일 뒤 근거 링크와 함께 영구 삭제(이벤트 `purged`에는 이유·id만). 창 요약은 90일 뒤, 그 구간을 덮는 살아 있는(stale 아닌) 일간·주간 롤업이 있을 때만 정리한다(스레드 요약은 롤업에 들어가지 않아 그대로). 일시정지·제외된 채널은 데이터를 유지한다(감쇠·보존 삭제 없음); 죽은 근거 내리기와 대기 제안 정리는 스위치와 무관하다.
  - **대기 제안 정리(#3210 이월)**: 만료됐거나, 근거 메시지가 삭제·수정됐거나, 잊은 해시(`mem_suppress`)와 같은 대기 제안은 행째 지운다(이벤트 `expired`/`purged`).
  - **잊기의 확장(#3209 이월)**: ① 사슬에 `merged_into_id`로 합쳐진 진 쪽(재귀)을 넣는다 — 진 쪽 본문은 이긴 쪽과 같다. 진 쪽만 잊는 것은 그대로 가능. ② 잊은 항목의 근거 메시지를 `mem_suppress_msg`(id만)에 남기고 그 메시지를 근거로 든 요약을 `stale`로 내린다(정리 잡이 「잊은 메시지를 근거로 든 요약」을 한 번 더 훑는다). ③ 요약을 다시 만들 때(재생성·스레드 창) 억제된 메시지는 모델 입력과 근거에서 빠진다 — 그러지 않으면 같은 원문에서 같은 사실이 되살아난다. 그 결과 「다시는 나타나지 않아요」를 UI가 약속해도 되는 것은 아니다(다른 채널로 옮겨 적은 글 등은 못 막는다).
  - **되돌리기**: 병합(`merged`), 기간 닫기(`superseded` + `reason=contradiction`), 감쇠(`retired` + `reason=decayed`)는 이벤트에 되돌릴 값(합친 근거 메시지, 이전 카운트, 이전 `valid_to`)을 남기고 `mem_cons_revert(event)`(워커 전용)가 복원한다. 되돌린 쌍은 `distinct`로 캐시되어 다시 적용되지 않는다(사람의 되돌림이 기계를 이긴다). 잊기·보존 삭제·근거 삭제 내리기는 되돌릴 수 없다(id만 남는다).
  - **권한 (#3200/#3209 이월)**: L-7 항목 근거 행(`mem_evidence`)은 그 항목을 읽을 수 있을 때만 보인다. L-8/L-2 `mem_event`는 `channel_id`(+개인 공간 `owner_member_id`)를 가져 항목이 지워진 뒤에도 그 채널을 읽을 수 있는 사람에게 id만 남은 흔적(잊기·병합·삭제)이 보인다 — 개인 공간은 소유자만; 107 이전 이벤트는 옛 규칙 그대로. L-6 `mem.op` 표지: 정의자가 `mem_item`을 UPDATE/DELETE하거나 항목 근거를 DELETE하려면 함수가 스스로 표지를 세워야 하고(종류별 허용 목록) 아니면 RESTRICTIVE 정책이 행을 가린다. L-9 정의자 허용 목록은 이름이 아니라 **전체 시그니처**이고, 워커 전용 함수는 공용 잠금 블록(`bootstrap_*.sql`)의 `worker_only` 목록에 모두 올랐다(101의 블록은 병합된 이력이라 그대로 두고 시험이 「부분집합」임을 확인한다). L-3 검색의 채널·종류 조건은 상위 N개를 자르기 전 스캔 안에서 적용된다. 서빙은 새 결정에 닫힌 옛 결정(`valid_to`)을 싣지 않는다(열람·타임라인은 본다).
  - **보안 검수 반영 (#3222)**: ① *열린 결정과 닫힌 결정은 합치지 않는다* — 같은 내용이어도 `valid_to`가 다른 두 항목은 후보가 아니고, 모델이 duplicate라 답해도 DB가 distinct로 캐시한다(내부 함수도 23514). ② *원인이 사라지면 결과도 되돌린다* — 근거 소멸·감쇠·보존 삭제로 닫은 항목이 내려가면(지우기 **전에**) 그 항목이 닫았던 결정을 다시 열고 `reverted`를 남기며, 합쳐 들인 이긴 쪽이 내려가면 진 쪽 자신의 근거가 살아 있을 때 되살린다. 편집으로 대체된 항목이면 닫은 자리·합친 자리를 새 버전이 이어받는다. 다음 정리까지(최대 하루)는 닫힌 채로 보일 수 있다. ③ *창 요약 정리와 롤업* — 롤업이 stale이 되었는데 창 요약이 이미 정리되어 없으면 롤업을 지우지 않고 **원문 메시지에서 다시 만든다**(잊은 항목의 근거 메시지는 그대로 제외; 한 번에 못 담는 크기면 가려진 채 남겨 두고 실패로만 센다). ④ 자동 닫기는 같은 `subject_key`이거나 유사도 ≥ `MEMORY_CONSOLIDATE_CLOSE_SIMILARITY`(기본 0.5)일 때만이고, **게스트가 쓴 메시지를 근거로 든 항목**은 자동 병합·닫기 없이 제안만 한다(내부 함수도 23514). ⑤ 사람이 정리를 되돌릴 수 있다 — `POST …/memory/items/{id}/events/{event}/revert`(`mem_revert_consolidation`, 편집·잊기와 같은 신뢰 경계: 읽을 수 있는 비게스트 사람, 스위치·적격 검사, 잊은 해시·근거 죽은 항목은 되살리지 않음). ⑥ 정리 제안(merge/close)은 카드(#3174)가 붙기 전까지 API로 결정할 수 없다(`mem_accept_proposal` 55000; 적용 알맹이 `mem_cons_accept`는 활성 사람·게스트 아님·락 순서 검사를 갖춰 두었다). ⑦ **보존**: `curated`/`confirmed` 항목은 보존 삭제 기한이 4배(기본 360일)다 — 사람의 결정이 기계 기한으로 사라지지 않게. ⑧ 정리 리스는 요약과 따로(`MEMORY_CONSOLIDATE_LEASE_SECONDS` 900) 모델 호출마다 갱신하고, 해제 실패는 로그한다. ⑨ 모델이 세 단어로 답하지 않은 쌍·제안 한도로 미룬 쌍은 하루 동안 다시 묻지 않는다.
  - **재검수 반영 (#3222 2차)**: A-1 병합은 근거를 옮기지 않는다(재관찰 횟수·기한만 잇는다). A-2 창 없이 너무 커서 다시 못 만드는 stale 롤업은 숨긴 채 두고 그 채널의 요약 훑기는 계속한다. A-3 `mem_apply_digest`는 잊은 사실의 메시지(`mem_suppress_msg`)를 근거로 받지 않고, 「창 없는 롤업 재구성」 예외는 범위 안에 아래 단계 요약이 정말 없을 때만 연다. A-4 `mem_cons_apply`가 닫기 전에 후보 조건(같은 `subject_key` 또는 유사도 0.6 이상)을 다시 본다(기본값 0.5→0.6). A-5 보존 4배는 병합·감쇠·편집으로 내려간 사람 항목만, 근거가 죽은 항목은 기본 기한. A-13 임대를 잃으면(`Ok(false)`) 그 채널의 정리를 멈추고 이미 값을 치른 판정도 적용하지 않는다. A-6~A-12는 후속 이슈.
  - **잊기의 메시지 단위 제외 (M-5, 결정)**: 잊은 항목의 근거 메시지는 요약을 다시 만들 때 통째로 빠진다. 항목·해시 단위로 좁히려면 모델에게 「이 사실만 빼라」를 시켜야 하는데, 그 지시는 잊은 사실을 다시 프롬프트에 넣는 일이라 채택하지 않았다. 대가: 같은 메시지에 담긴 다른 내용도 그 요약·재추출에서 빠진다(메시지 자체는 채널에 그대로). UI 문구는 「이 기억이 근거로 삼은 메시지는 요약에서 빠져요」 정도로 알리고 「다시는 나타나지 않아요」를 약속하지 않는다.
  - **알려진 한계**: 후보는 채널의 최근 살아 있는 항목 300개 안에서 찾는다. 판정 캐시는 본문이 바뀌지 않는다는 전제(추가만)에 기댄다. 정리 제안의 카드는 UI 후속. 정리 잡의 채널 순서는 하루 단위로 섞이고(`MEMORY_CONSOLIDATE_MAX_CHANNELS` 초과 시), 워크스페이스 시각은 인스턴스 `utc_offset`을 쓴다.
  - 근거: 이 증보의 시험 `memory_consolidate_conformance_pg`, `mem_schema_conformance_pg`(PR 본문에 사보타주 RED 원문), 이식 귀속은 NOTICE의 Hindsight(MIT)·Graphiti(Apache-2.0) 항목.

- **증보 (2026-09-30, #3172 M3 B단계, 마이그레이션 109)** — 주제(L3) 배정·분할·요약.
  - **테이블**: `mem_topic`(채널 안의 트리: `parent_id`, `depth` ≤ 3, 개인 공간이면 `owner_member_id`, 라벨 2~30자), `mem_topic_summary`(요약 ≤ 700자 + 근거 항목 id ≤ 40 + 해시), `mem_item.topic_id`(리프). 모두 FORCE RLS, 쓰기는 정의자 + `mem.op` 표지(`topic_*`). 라벨(주제)은 그 채널을 읽을 수 있는 사람에게(개인 공간은 소유자만), **요약은 근거 항목을 전부 읽을 수 있을 때만** 보인다 — 항목을 잊거나 근거가 지워지면 그 요약은 즉시 가려지고 다음 패스에서 남은 항목만으로 다시 쓰인다.
  - **같은 채널 안에서만(D6-1, Q12)**: 배정·분할·요약 함수가 항목·주제의 채널과 공간(소유자)이 같지 않으면 23514로 거부한다. 프롬프트도 한 채널의 행으로만 만든다.
  - **배정**: 정리 잡이 판정 다음에 주제 없는 항목 최대 20개씩 모델에 보낸다. 모델은 기존 리프 번호 또는 새 루트 라벨(같은 라벨은 재사용)만 답한다. 채널당 루트 60개 상한. **라벨은 모델이 쓴 글이므로 저장 전에 Rust와 SQL이 같은 규칙으로 두 번 검사한다**: 2~30자, `[ ] < > { } ` \` 제어문자 없음, 시크릿 모양 아님.
  - **분할(company-brain `split.ts` 식)**: 리프의 살아 있는 항목이 `MEMORY_TOPIC_CAP`(125) 이상이면 최근 160개 표본을 모델이 2~4개 하위 주제로 나누고(서로 다른 라벨, 표본 번호당 칸 하나), 나머지 항목은 표본과 trigram 유사도가 가장 높은 칸으로 간다. 두 칸 미만이 쓰이면 아무것도 바꾸지 않고 6시간 잠근다. 항목마다 `assigned`(from/to) 이벤트 + 주제에 `split`(개수만) — 되돌리기는 `mem_topic_revert`(분할 되돌리기는 24시간 잠금). 분할은 노드 행 잠금 아래에서 일어나고 깊이 3을 넘지 않는다.
  - **요약**: 살아 있는 항목 ≥ 3개인 리프 중 요약이 없거나 근거 항목 묶음(최근 30개의 id 해시)이 달라진 것을 패스당 최대 5개 다시 쓴다. 저장 전 대괄호는 전각으로, 줄바꿈은 공백으로, 시크릿 모양이면 저장하지 않는다(SQL이 다시 검사).
  - **예산**: 판정과 같은 일일 토큰 상한·정리 몫(80%)을 쓰고, 호출 수는 판정과 **따로** 같은 `MEMORY_CONSOLIDATE_MAX_CALLS`까지(비슷한 항목이 많은 채널이 주제 호출을 굶기지 않는다). 빈 주제는 정리 잡이 지운다(`purged`, id만).
  - **재검수 반영 (#3224)**: ① B-1 루트 주제는 만든 항목(`created_by_item_id`)을 기억하고, 그 항목이 잊히거나(`forgotten` 이벤트만 남은 채 행이 사라짐) 근거가 죽으면(`source_deleted/edited`·`wrong`·읽을 수 없음) 정리 잡이 주제를 풀어 남은 항목을 미배정으로 돌린다(하위 주제·요약 포함; 다음 배정에서 살아 있는 항목이 새로 이름을 붙인다). **메시지 삭제**도 같은 길이다: 삭제 → 항목이 `source_deleted`로 내려감 → 그 항목이 만든 주제가 풀림 → 그 항목이 든 요약이 지워짐(최대 하루 지연; 그 사이 요약은 `mem_topic_summary_ok`가 이미 가린다). ② B-2 요약이 기댄 항목이 하나라도 죽었거나 닫혔거나 나뉜 부모의 요약은 정리 잡이 지운다(분할 함수도 부모 요약을 지운다). ③ B-3 주제 요약 입력에서 닫힌 결정(`valid_to`)과 내려간 항목을 뺀다. ④ B-4 읽는 API 경로가 생길 때까지 `momo_app`에게도 두 주제 테이블의 SELECT가 없다(bootstrap 잠금 블록과 권한 행렬이 같은 사실을 단정한다) — 경로가 생기면 그때 SELECT만 준다. ⑤ B-6 요약에도 라벨과 같은 문자 중화(`[ ] < > { } ` \`는 전각)를 적용하고, 양방향 제어·폭 없는 문자는 라벨과 요약 모두에서 거부한다(Rust·SQL). B-7~B-9는 후속.
  - **알려진 한계**: 라벨은 모델이 항목에서 지어 낸 짧은 글이라, 잊은 항목의 표현이 라벨에 남아 있을 수 있다(하위 주제 라벨은 표본 여러 항목에서 왔으므로 만든 항목 하나에 묶지 않는다; 마지막 항목을 잊으면 주제째 지워진다). 첫 배정의 되돌림은 항목을 미배정으로 돌릴 뿐이라 다음 패스에서 다시 배정될 수 있다. 서빙(D7)에 주제 요약은 아직 싣지 않는다.

<a id="topic-reading"></a>

- **증보 (2026-12-02, #6183) — 채널별 주제 읽기와 에이전트의 기억 찾기.** Status: **Accepted(2026-12-03)**. D6의 읽기 권한과 D7의 서빙 규칙을 주제와 근거 글까지 잇는다.
  - owner(2026-12-02): 기억 첫 화면은 채널별 주제로 한다. 팀 기억은 공간 관리자가 에이전트마다 허용하고, 주인은 자기가 읽을 수 있는 범위에서 쓰거나 자기 에이전트에서 끌 수 있다. 팀원이 부른 경우의 범위는 아래 「정해진 것(2026-12-03)」을 따른다.
  - 관계: [ADR-0221](0221-group-dm.md) D1(그룹 DM 제외), [ADR-0162](0162-external-agent-reception-agent-port.md)(바깥 연결), [ADR-0198](0198-agents-vs-harnesses-work-request-routing.md)(내 컴퓨터에서 맡은 일), [ADR-0230](0230-messenger-map.md)(메신저 지도). 실행 자리와 모델 이용권의 이름은 ADR-0228을 따른다.

**무엇이 넓어지나**

| 자리 | 전 [V] | 후 |
|---|---|---|
| 사람의 기억 보기 | 항목을 찾고 하나씩 열어 근거와 이력을 본다. 채널 안의 주제는 이미 저장한다. | 채널에서 들어오면 그 채널의 주제, 전체 기억에서 들어오면 읽을 수 있는 채널별 주제가 먼저 보인다. AI의 기억 탭에서는 주제까지, 상세와 근거는 기존 기억 보기에서 읽는다. |
| 에이전트의 답 | 일반 서버 에이전트와 같은 서버 Hermes의 일반 답에는 요약과 항목이 각각 기본 3,000자까지 실린다. 도우미의 짧은 답은 그 앞에서 갈라진다. | 불변식 4의 허용을 확인한 뒤에만 자동으로 기억을 싣는다(D7). 기억 도구를 켜면 같은 경계 안에서 주제·항목을 찾고 근거를 연다. 배포 뒤 첫 답부터 기존 에이전트도 관리자가 하나씩 허용할 때까지 팀 기억 없이 답한다. |
| 바깥 연결·내 컴퓨터 | Agent Port에는 대화·일감 도구가 있고, 내 컴퓨터에는 주인이 서명한 요청이 간다. 두 길에 팀 기억 찾기 도구는 없다. | 서버에서와 같이 그 에이전트에 팀 기억 읽기가 허용된 실행에서만 부른 사람·답 자리·실행 자리의 범위를 겹쳐 읽는다. 에이전트가 기억을 더할 때는 기존 제안과 사람 수락을 거친다(D4·D7). |

[V] 일반 답의 조립은 `server-rust/bins/momo-agent-worker/src/lib.rs:1027`, 두 기본 예산은 같은 트리의 `config.rs:442`와 `config.rs:445`에 있다. 항목을 읽는 사람과 답 자리의 판정은 `server/Migrations/104_mem_item.sql:148`과 `:238`에 있다. 기존 주제 요약 판정(`server/Migrations/109_mem_topics.sql:153`)은 항목마다 읽는 사람을 검사한다. 답 자리와 이름의 근거까지 확인하는 일이 기1의 몫이다.

**불변식**

1. **누가 보는가.** 사람이 혼자 여는 화면의 독자는 그 사람 하나다. 같은 공간에서 저장 채널과 **모든** 근거 글을 지금 읽을 수 있어야 한다. 개인 항목은 본인에게만 보인다. 에이전트 호출에서는 서버가 맡긴 실행에서 부른 사람과 답할 채널을 정한다. 에이전트 주인·관리자·모델 이용권 소유자의 권한을 대신 쓰지 않는다. 사람 요청자를 확인할 수 없으면 결과는 0건이다. 개인 에이전트는 기본으로 주인만 부르며, 승격해 함께 관리하는 에이전트는 팀 규칙을 따른다.
   - 주인이 팀원 호출을 열어 팀원이 개인 에이전트를 부르면, 자동으로 싣는 팀 기억과 세 도구(근거 열기 포함)는 **부른 팀원이 지금 읽을 수 있는 범위**를 쓴다. 주인이 읽을 수 없는 채널의 기억도 여기에 든다. 답 자리와 실행 자리에는 불변식 2~4를 적용한다.
2. **어디에 답하는가.** 채널 답에는 저장 채널과 모든 근거 채널이 답 채널인 기억만 실린다. 제한 실행이 아니고 처음부터 부른 사람과 해당 에이전트의 1:1 DM인 경우에만 답 채널 밖으로 넓힐 수 있다. 팀 에이전트는 부른 사람이 읽을 수 있는 채널까지 넓힌다. 개인 에이전트의 1:1에는 불변식 1을 함께 적용한다. 사람끼리의 DM과 그룹 DM은 기억 수집·답에서 제외한다. 둘만 남아도 그룹으로 시작한 방은 그대로 제외한다. 개인 항목은 다른 독자가 있는 답에 싣지 않는다. 요청자가 게스트이거나 답 자리에 게스트가 있으면 제한 실행이다. 1:1이어도 저장 채널과 근거 채널을 답 채널로 한정한다. 요청자와 그 방의 활성 게스트에게 적용되는 읽기 하한 중 가장 늦은 하한을 이름·수·요약·항목의 모든 근거에 적용한다([ADR-0219](0219-workspace-guests.md) D2·D8). 게스트가 혼자 보는 주제 화면은 본인의 채널별 하한을 쓴다. 라13에서 ADR-0221 D1을 실제 DB로 확인한 뒤 기1을 연다.
   - **팀 도우미의 대화 찾기.** 도우미의 기존 대화 도구만 부른 사람의 권한으로 도우미가 들어가지 않은 채널도 찾는다. 부른 사람이 지금 읽을 수 있고 답 자리의 독자도 볼 수 있는 글만 내준다. 보관한 채널의 글도 같은 조건으로 찾는다. 게스트가 있는 답에서는 그 방과 청중 하한으로 좁힌다. 어느 채널을 언제 읽었는지 기록한다. 이 예외로 팀 기억 도구가 열리지는 않는다.
3. **무엇을 셌는가.** 권한과 현재 유효성을 DB에서 먼저 판정하고 나서 묶고, 세고, 순서를 정하고, 자른다. 주제의 네 필드는 아래 표가 전부다. 권한 철회·퇴장·원문 수정이나 삭제·잊기·초기화 직후부터 새 조회와 근거 다시 열기에서 자격을 잃은 자료의 노출은 0건이다. 밤 정리를 기다리지 않는다. 읽은 근거 참조는 실행과 답 자리에 묶고, 서버가 그 답을 게시하기 직전에 다시 검사한다. 답 자리가 바뀌거나 근거 하나라도 권한을 잃으면 그 문맥으로 만든 답은 게시하지 않는다. 게시 직전 재검사가 안 되는 실행에는 기억 도구를 열지 않는다.
   - 1:1에서 기억 도구로 답 채널 밖 기억까지 읽은 실행은 끝날 때까지 글·카드·행동 제안·반응을 답 자리 밖에 쓰지 못한다. 진행·결과 요약도 답 자리의 현재 독자에게만 보인다. 서버가 그 실행의 모든 쓰기와 요약의 독자를 확인할 수 있어야 넓게 읽게 한다. 실행 식별자 없이도 글을 올릴 수 있는 연결처럼 이 확인이 안 되면 처음부터 답 채널 범위로만 읽는다.
   - 맡겨진 하위 실행에는 기억 도구를 열지 않는다. 부모의 사람 요청자를 알아도 부모의 넓은 범위는 물려주지 않는다. 기존 하위 실행의 읽기는 자기 권한과 작업의 홈 채널이 겹치는 범위다([ADR-0222](0222-work-ledger-and-orchestrator-view.md) E4).
4. **어디서 읽는가.** 바깥 연결은 현재 승인된 연결·도구 범위·채널 멤버십과 맡은 실행이 모두 유효해야 한다. 1:1 DM에서도 연결이 읽도록 승인받은 근거 채널 안으로 좁힌다. 내 컴퓨터에서는 요청자·기기·실행·답 자리를 묶는다. 주인이 부르면 주인의 서명을 확인한다. 팀원이 부르면 ADR-0198의 팀원 호출 조건에 따라 빈 폴더에서 답만 한다. 주인의 폴더·도구와 허락이 필요한 동작을 닫을 수 있는 하네스에서만 팀원 호출을 켤 수 있다. 팀 기억에는 아래의 기기 전달 조건도 적용한다. 멤버 번호나 답 자리를 도구 인자로 받아 권한을 정하지 않는다.
   - **팀 기억 읽기 허용은 공간 안의 에이전트 하나에 준다.** 개인·팀 모두 공간 관리자가 해당 에이전트에 허용하고, 주인이 자기 에이전트에서 끄지 않았을 때만 부른 사람과 답 자리의 범위 안에서 읽는다. 같은 서버에서 스스로 모델 인증을 맡는 Hermes에도 이 조건을 적용한다. 인증을 맡은 곳과 구독료를 내는 사람은 기억 권한을 정하지 않는다. 채널에 들일 때 받은 읽기 단계나 실행 자리의 자격만으로 팀 기억을 열 수 없다. 근거 원문도 채널 읽기 단계를 따른다. 일반 채널에서는 처음에 부른 글과 그 스레드만, 승인 뒤에는 그 채널에 승인된 단계까지만 연다(ADR-0229).
   - 팀 기억을 허용하면 불변식 1·2 안에서 ① 부른 글 둘레만 또는 ② 승인한 때부터 읽는 채널의 지난 글에서 나온 항목·요약도 읽는다. 채널 단계는 근거 원문을 열 때 적용한다. 허용 화면에 이 차이를 보이고, 채널 관리자는 D9의 채널 제외로 그 채널의 기억을 뺄 수 있다.
   - 바깥 연결·내 컴퓨터로 보낼 때는 운영자의 서버 밖 전달 스위치도 열려 있어야 한다. 허용 화면에는 서버 안에서 돌 때도 에이전트의 주인과 모델 이용권을 보인다. 서버 밖으로 보낼 때는 관리자와 주인에게 요약·항목·근거 글을 받을 실행 자리와 모델도 보인다. 허용 화면(`R55` · `R56`)에서 서버 안 에이전트(개인 에이전트 포함)와 팀 기본 AI의 모델 이름을 읽고 가리는 범위는 [ADR-0229 증보 2026-12-15 (#7461)](0229-who-can-do-what.md#team-memory-grant-model-name)(Accepted 2026-12-15, `D-2` · `D-3`)을 따른다. 허용·회수와 주인의 끄기는 변경마다 누가 어느 에이전트의 설정을 바꿨는지 감사 한 건을 남긴다. 운영자 스위치는 기능 제공 범위를 정한다. 관리자의 허용이나 주인의 선택을 대신하지 않는다. 진행 중인 실행도 다음 읽기·전달부터 회수를 적용한다.
   - 개인 에이전트의 허용 화면에는 현재 호출 범위(주인만·팀원도)를 보인다. 지금은 주인만 불러도 나중에 주인이 팀원 호출을 켜면 부른 팀원이 읽을 수 있는 기억이 이 에이전트로 간다고 미리 알린다. 여기에는 주인이 읽을 수 없는 채널의 기억도 든다.
   - 허용 뒤 주인이 팀원 호출을 켜면 팀 기억을 허용한 관리자에게 즉시 알린다. 기존 허용은 계속 유효하다. 팀원이 부른 실행에는 부른 팀원의 범위에서 팀 기억을 싣고, 켜 둔 기억 도구로도 같은 범위를 읽는다. 관리자는 알림을 보고 허용을 거둘 수 있다. 주인 컴퓨터로 보내는 경우에는 아래의 별도 허용도 필요하다.
   - 허용 뒤 실행 자리가 서버 밖으로 바뀌거나 바깥 연결을 새로 맺으면 해당 자리·연결로의 팀 기억 전달을 멈춘다. 관리자가 바뀐 실행 자리와 모델을 보고 다시 허용해야 전달한다. 서버 안의 기존 읽기 허용은 유지한다.
   - 관리자가 주인 컴퓨터로 팀 기억 전달을 허용하면 주인이 부른 실행에만 보낸다. 처음부터 그 기기에서 도는 개인 에이전트에도 같은 조건을 적용한다. 팀원이 부른 실행으로 팀 기억을 보내려면 관리자가 그 기기와 모델을 보고 「팀원이 부른 일에도 이 컴퓨터로 보냄」을 따로 허용해야 한다. 허용한 뒤에는 불변식 1~3 안에서 부른 팀원이 읽을 수 있는 기억만 그 기기로 간다. 주인은 기기에서 그 내용을 볼 수 있다.
5. **무엇을 믿는가.** 제목·요약·근거·대화는 서버가 출처를 붙인 인용 자료다. 서버가 인용의 처음과 끝을 정하고 본문 속 표식은 글자로 처리한다. 서버는 실행을 시작할 때 허용할 도구 목록을 정한다. 읽은 글 때문에 그 목록·권한·승인 조건을 바꾸지 않는다. 읽기 도구는 호출과 읽은 자리만 기록한다. 승인과 기억 확정은 사람이 결정한다. 인용 표식은 모델의 해석을 돕고, 권한은 서버가 도구를 호출할 때 검사한다. 서버가 장부에서 만든 사용 안내는 ADR-0230이 맡는다.

| 주제 읽기의 네 필드 | 값을 만드는 규칙 |
|---|---|
| 이름 | 이름을 지을 때 쓴 항목까지 두 경계 안에 있어야 한다. 루트의 이름을 낳은 항목이 사라졌거나, 나뉜 하위 주제의 이름을 어느 근거에서 따왔는지 확인할 수 없으면 그 이름과 하위 경로를 숨긴다. 남은 항목은 기존 목록에서 읽을 수 있다. |
| 수 | 지금 유효하고 보여 줄 수 있는 항목만 센다. 0개인 주제는 내지 않는다. 숨긴 항목·채널의 수, 전체 수와의 차이도 내지 않는다. |
| 요약 | 요약에 쓰인 항목과 그 근거 전부가 두 경계를 통과하고 지금도 유효해야 한다. 하나라도 빠지면 요약을 비운다. 남은 항목으로 다시 만든 뒤에만 새 요약을 내놓는다. |
| 근거 | 허용된 현재 항목에서 실제 원문으로 돌아가는 참조다. 참조를 열 때도 다시 검사한다. 근거 없는 미리보기, 옛 본문, 주변 대화는 싣지 않는다. |

**읽기 도구의 닫힌 목록과 상한.** 같은 실행에서 서버가 발급한 참조만 다음 읽기에 쓴다. 채널·주제·기간은 이미 허용된 후보를 좁히는 조건이다. 공개 도구 이름은 구현 칸에서 정하고 OpenAPI·도구 장부에 같은 이름을 쓴다. 이름·날짜·표식·참조를 포함해 모델에 돌려주는 글자 수를 센다.

| 도구 | 입력과 결과 | 한 번에 내주는 양 |
|---|---|---|
| 기억 찾기 | 낱말로 현재 항목을 찾아 짧은 글과 다음 읽기 참조를 준다. 낱말은 1~200자다. 좁히는 조건은 구현 칸에서 정한다(처음 값: 채널·주제 각 하나, 기간은 생략 또는 최근 7일·30일). | 10항목, 합계 3,000자 |
| 기억 읽기 | 찾기나 목차에서 받은 참조로 항목을 열어 연결된 근거 글을 인용한다. 발췌가 짧아져도 판정은 근거 전체에 한다. | 1항목과 근거 글 3건까지, 합계 3,000자 |
| 주제 목차 | 읽을 수 있는 채널의 주제를 앞의 네 필드로 돌려준다. 근거 참조에서 현재 항목으로 이어진다. | 10주제까지, 합계 3,000자 |

**도구가 열리는 에이전트.** 같은 공간에서 사람이 직접 부른 활성 개인·팀 에이전트가 대상이다. 불변식 1~4와 운영자의 기억 도구 스위치를 확인한 뒤 다음 실행에만 연다. ① 서버에서 내는 일반 답(같은 서버의 Hermes 포함)은 프로필에서 켠 읽기 도구만, ② 승인된 바깥 연결은 그 연결에 맡긴 실행만, ③ 내 컴퓨터에서 주인이 부르면 주인이 서명한 실행에 열고, 팀원이 부르면 불변식 4의 팀원 호출 조건과 별도 기기 전달 허용을 모두 확인한 실행에만 연다. 프로필을 고칠 수 있는 사람은 ADR-0229의 개인·팀 관리 규칙을 따른다. 도우미의 짧은 답·사람 요청자가 없는 실행·맡겨진 하위 실행에는 목록과 직접 호출을 모두 닫는다.

실행 자리에 관계없이 불변식 4의 허용을 매번 확인한다. 바깥 연결은 ADR-0162 D3의 기존 접속 범위 `agent:port:connect`와 읽기 범위 `messages:read`를 모두 요구한다. 새 scope는 없다. 기존 승인 연결도 해당 에이전트에 대한 관리자 허용 전에는 세 도구를 열 수 없다. 지도 둘의 범위는 [ADR-0230](0230-messenger-map.md) D2·D3을 따른다.

세 도구를 합쳐 한 번의 일에서 3회까지 부른다. 세 호출의 반환량은 합계 6,000자까지로 한다. D7이 자동으로 싣는 요약·항목의 기본 6,000자와 별도다. 동시 호출도 같은 몫을 쓴다. 다음 한도를 넘길 줄은 빼고, 남은 몫이 없으면 더 읽지 않는다.

호출 기록에는 실행·도구·시각·결과 코드·반환 건수와 글자 수만 남긴다. 읽은 기록에는 실제 읽은 채널·기억의 참조와 시각을 남기고 해당 공간 관리자와 에이전트 주인이 본다. 열람자가 지금 그 자리와 기억을 읽을 수 있을 때만 자리 이름과 기억 참조를 보인다. 권한이 없으면 자리 이름과 기억 참조 대신 「볼 수 없는 자리」와 시각을 보인다. 개인 에이전트의 주인이 아닌 사람이 부른 실행에서 읽은 줄에는 「팀원이 부름」을 표시한다. 부른 사람의 이름은 열람자가 명부에서 볼 수 있을 때만 보인다. 두 기록 모두 검색어·본문·가려진 수를 담지 않는다. 답을 게시할 때 근거를 실제로 열어 답 문맥에 실은 항목만 D7의 「기억 n개 참고」에 더한다. 같은 항목은 한 번만 세고 찾기·목차 호출은 세지 않는다. 에이전트·연결별 하루 사용량은 호출 기록으로 먼저 재고 하루 상한은 다음 묶음에서 정한다.

**위협과 막는 장치**

| 위협 | 막는 장치 |
|---|---|
| 채널 밖 사실이 제목·건수·빈 화면에 남음 | 이름의 근거까지 확인하고 허용된 항목만 집계한다. 숨김과 없는 참조에는 같은 빈 결과를 낸다. 화면·쪽 나누기·공개 영수증에도 숨긴 수를 싣지 않는다. |
| 부른 팀원만 읽을 수 있는 채널의 기억이 주인이 관리하는 개인 에이전트로 감 | 주인만 부를 때 허용했어도, 주인이 팀원 호출을 켜면 관리자가 알림을 보고 거두기 전까지 그 기억이 전달될 수 있다. **받아들임 — 남는 막이**는 에이전트별 관리자 허용, 허용 화면의 사전 안내, 팀원 호출을 켠 때 허용한 관리자에게 보내는 알림, 허용 회수와 읽은 기록이다. 배포 날 모든 에이전트의 팀 기억을 끄고, 서버 밖으로 옮기거나 바깥 연결을 새로 맺으면 재허용 전까지 그쪽에 보내지 않는다. 팀원이 부른 일의 기억은 관리자가 따로 허용해야 주인 컴퓨터로 간다. 허용하면 주인은 그 기기에서 내용을 볼 수 있다. 읽은 기록에는 「팀원이 부름」을 표시하고 열람자가 볼 수 없는 자리의 이름과 기억 참조는 가린다. |
| 철회 뒤 예전 참조나 기기에서 다시 읽음 | 실행에 묶은 참조와 현재 권한을 매번 확인한다. 새 읽기 경로는 기기에 기억 사본을 쌓지 않는다. 회수의 보장은 서버의 다음 읽기·전달까지다. 이미 받은 사람·바깥 실행처의 사본은 회수할 수 없고, 바깥 실행처가 나중에 다른 실행에서 그 글을 쓰는 것도 서버가 막을 수 없다. |
| 에이전트가 자료를 지시로 읽거나 지나치게 많이 읽음 | 서버가 본문 속 표식을 글자로 처리하고 호출마다 도구 범위와 남은 예산을 검사한다. 읽기 호출은 호출과 읽은 자리만 기록하고 승인·확정은 사람 결정 경로에서 검사한다. |

**구현 칸과 수용 기준.** 이 증보의 독립 보안 검수·owner 승인·Accepted 착륙 뒤 적용한다. 각 줄의 허용과 거절 중 어느 분기를 빼도 시험이 실패해야 한다.

| 칸 | 판정 |
|---|---|
| 기1 · 주제 읽기 | 같은 자료로 사람 열람·채널 답·진짜 1:1 DM의 이름·수·요약·근거를 각각 대조한다. 이름을 낳은 근거만 삭제한 직후, 일부 요약 근거만 가려진 때, 권한 철회·퇴장 뒤에 금지된 네 필드가 나오지 않는다. 둘만 남은 그룹 DM에도 수집·답 결과가 0건이다. 게스트 본인의 화면과 게스트가 있는 방에서 일반 멤버가 부른 답을 각각 확인한다. 적용 하한 바로 전 글만 근거인 주제·항목은 네 필드 모두 숨고, 하한부터의 글만 근거인 주제·항목은 보인다. 제한 실행은 1:1에서도 다른 채널의 근거를 내지 않는다. |
| 기2 · 웹·데스크탑 첫 화면 | 채널과 전체 기억 두 입구에서 허용된 주제 → 현재 결정·사실·약속 → 날짜와 근거 글을 연다. 바뀌기 전 결정은 현재 목록에서 빠진다. 주제 없음은 읽을 수 있는 기존 항목으로 잇고, 요약 미설정·기억 꺼짐은 서로 다른 안내를 보인다. 새로 고침·뒤로 가기에서도 숨긴 제목과 건수가 나오지 않는다. |
| 기억 찾기 도구 | 권한 밖 자료를 먼저 빼고 찾기 결과를 센다. 11번째 검색 결과·3,001번째 글자·네 번째 호출은 나오지 않는다. 낱말 200자는 받고 201자는 거절한다. 목차의 11번째 주제와 누계 6,001번째 글자도 나오지 않는다. 호출 기록에서 결과 수와 판정을 확인할 수 있고 검색어와 본문은 없다. 도구 표의 처음 값으로는 채널·주제·기간으로 결과를 좁히고 목록 밖 기간은 거절한다. |
| 기억 읽기와 바깥 연결·내 컴퓨터 적용 | 주인이 직접 부른 같은 답 자리에서 서버와 전달이 허용된 서명 기기는 같은 근거를 읽고, 허용된 바깥 연결은 승인 채널 안에서 같은 근거를 읽는다. 근거 무관 참조, 찾기 뒤 철회·원문 변경·연결 해제·실행 종료는 다음 호출에서 모두 본문 0자다. 부른 사람은 읽을 수 있어도 바깥 연결에 허용되지 않은 근거 채널, 주인이 부른 실행에서 서명한 기기·요청자가 실행과 다른 경우에도 본문은 0자다. 팀원이 주인 컴퓨터의 개인 에이전트를 부른 실행은 아래 기기 전달 기준을 따른다. 서버 밖 전달 스위치만 끄면 관리자 허용이 남아 있어도 연결·기기의 다음 호출은 본문 0자다. 허용된 근거를 읽고 답을 게시하기 전에 권한을 거두면 그 근거를 담은 새 답은 0건이다. 네 번째 근거는 싣지 않는다. |
| 에이전트별 팀 기억 허용 | 같은 공간·실행 자리에 에이전트 둘을 두고 관리자가 하나에만 허용한다. 허용된 쪽만 목록과 직접 호출에 열리고 다른 공간에도 허용이 이어지지 않는다. 새로 넣은 두 에이전트는 허용 전까지 팀 기억 0건이다. 개인·팀 모두에서 확인하고, 같은 서버(자체 인증 Hermes 포함)·서명 기기·승인 연결에서도 같은 짝을 확인한다. 관리자 자격 없는 주인·운영자는 허용할 수 없다. 관리자 회수 또는 주인의 끄기 뒤에는 같은 실행의 다음 목록에서 기억 도구가 빠지고 직접 호출 본문은 0자다. D7이 자동으로 실은 팀 기억도 허용 전에는 0건, 허용 중에는 읽을 수 있는 항목만, 끈 뒤에는 0건이다. 켬·끔마다 감사 한 건이다. 기존 접속·읽기 범위 중 하나라도 빠진 연결은 관리자 허용 뒤에도 본문 0자다. |
| 팀원이 서버의 개인 에이전트를 부른 실행 | 주인이 팀원 호출을 열고 관리자가 팀 기억을 허용한다. 제한 없는 1:1에서 답 자리 밖 쓰기가 막히고 근거 원문 읽기도 승인된 경우, 팀원만 읽을 수 있는 다른 채널의 팀 기억은 자동 싣기·찾기·목차·기억 읽기(근거 열기)에 모두 나오고 주인만 읽을 수 있는 기억은 네 경로 모두 0건이다. 같은 팀원이 일반 채널에서 부르면 그 답 채널 밖 기억은 나오지 않는다. 1:1에서 부른 팀원의 채널 권한을 거두면 다음 읽기부터 그 채널의 기억도 네 경로 모두 0건이다. |
| 허용 뒤 팀원 호출을 켬 | 서버의 개인 에이전트가 「주인만」일 때도 허용 화면에 팀원 호출을 켜면 주인이 못 읽는 채널의 기억도 갈 수 있다는 안내가 보인다. 관리자가 허용한 뒤 주인이 팀원 호출을 켜면 허용한 관리자에게 알림이 간다. 위 1:1 조건에서 관리자가 알림을 열기 전부터 부른 팀원만 읽을 수 있는 기억이 자동 싣기와 세 도구에 나오고, 주인만 읽을 수 있는 기억은 네 경로 모두 0건이다. 관리자가 알림을 보고 허용을 거두면 다음 전달부터 자동 싣기는 0건이고 세 도구는 다음 목록에서 빠지며 직접 호출 본문은 0자다. |
| 채널 단계와 팀 기억 허용 | 부른 사람과 답 자리의 독자가 볼 수 있는 지난 글로 확인한다. 에이전트가 ①·② 단계이고 팀 기억 허용이 있으면 항목·요약은 보이고 단계 밖의 근거 원문은 열리지 않는다. 허용 화면에도 항목·요약과 근거 원문의 읽기 조건을 구별해 보인다. ③으로 올리면 같은 원문이 열리고, D9에서 채널을 제외하면 항목·요약도 나오지 않는다. |
| 배포 날의 자동 싣기 | 기존에 팀 기억을 받던 에이전트(같은 서버의 Hermes 포함)와 받지 않던 에이전트 모두 첫 답부터 D7의 팀 기억은 0건이다. 관리자에게 배포 알림과 「허용할 에이전트」 목록이 보인다. 목록에서 하나만 허용하면 다음 답부터 그 에이전트에만 허용 범위의 기억이 실린다. 기억 도구 스위치를 끈 동안은 허용 뒤에도 목록에 도구가 없고 직접 호출 본문은 0자다. |
| 서버 밖 전달의 재허용 | 허용된 에이전트를 서버 밖으로 옮기거나 바깥 연결을 새로 맺은 직후, 그 자리에서 자동으로 받는 기억은 0건이고 직접 호출 본문은 0자다. 관리자가 새 자리·모델을 보고 다시 허용하면 같은 실행 조건에서 허용 범위의 기억이 나온다. |
| 팀원이 주인 컴퓨터의 구독 에이전트를 부른 실행 | 처음부터 주인 컴퓨터에서 도는 에이전트에서 서버 밖 전달 스위치를 켠다. 주인이 팀원 호출을 켜기 전에 관리자가 팀 기억을 허용한 경우와 켠 뒤에 허용한 경우를 각각 확인한다. 두 경우 모두 팀원의 요청은 주인 컴퓨터에 간다. 관리자가 팀원이 부른 일의 기기 전달을 따로 허용하기 전에는 요청에 실린 팀 기억은 0건이고 기억 도구의 직접 호출 본문은 0자다. 답 자리와 근거 원문의 조건은 위 「팀원이 서버의 개인 에이전트를 부른 실행」의 1:1과 같게 둔다. 따로 허용하면 부른 팀원만 읽을 수 있는 기억은 요청과 세 도구의 결과에 나오고, 주인만 읽을 수 있는 기억은 네 경로 모두 0건이다. 그 허용을 거두면 다음 요청부터 다시 팀 기억은 0건이고 직접 호출 본문은 0자다. |
| 실행별 도구 목록 | 관리자 허용 뒤에도 서버 프로필에서 켠 도구 하나만 목록과 직접 호출에 열린다. 하위 실행·도우미의 짧은 답·사람 요청자가 없는 실행에는 세 도구 모두 닫힌다. 팀 도우미의 기존 대화 찾기는 미가입 채널에서 요청자와 답 자리 독자가 모두 읽을 수 있는 글만 돌려준다. 요청자 권한만 거두거나 답 자리만 바꿔 독자가 볼 수 없게 하면 같은 글은 빠진다. 같은 읽은 기록을 관리자와 주인이 각각 연다. 자리와 기억을 읽을 권한이 있는 동안만 이름·참조가 보이고, 권한을 거두면 같은 줄의 자리 이름과 참조 대신 「볼 수 없는 자리」와 시각이 보인다. 팀원이 부른 실행의 줄에는 이때도 「팀원이 부름」이 보이고, 부른 사람의 이름은 명부에서 볼 수 있는 열람자에게만 보인다. 다른 멤버는 기록을 열 수 없다. 검색어·본문·거절된 자료의 참조는 읽은 기록에 남지 않는다. |
| 실행의 쓰기와 인용 | 넓게 읽은 1:1에서 답 자리 안의 허용된 글은 게시되고, 다른 자리의 글·카드·제안·반응은 거절되며 그 자리 밖 독자에게 보이는 실행 요약은 0건이다. 쓰기를 실행에 묶을 수 없으면 다른 채널 근거는 처음부터 0건이다. 근거 본문에 인용 표식과 같은 글자를 넣어도 서버가 붙인 인용 경계는 한 쌍이다. 읽기 도구 호출만으로 생긴 제안·확정·설정 변경·메시지는 0건이다. |

**주제 읽기 상한 (#6544 · #6597).** 목록 한 요청이 돌리는 항목 판정은 300회, 후보 주제는 60개까지다. 쪽의 첫 주제도 이 안이다: 열린 항목이 상한보다 많은 큰 주제는 세기를 상한에서 멈추고 `itemCount`를 상한 안에서 보인다고 확인된 항목 수(하한값)로 내보낸다(상한 값이나 숨긴 항목 수가 값에 섞이지 않고, 보이는 항목이 있는 주제는 세기가 끊겨도 빠지지 않는다). 쪽의 둘째 주제부터는 경계에서 끊어 봉인 커서로 넘기며, 끝까지 넘기면 보이는 주제가 모두 한 번씩 나온다. 단건 조회(`topicId` 지정)는 판정 1,500회(목록 한 쪽 상한의 다섯 배)까지만 훑는다. 그때까지 보이는 항목을 하나도 확인하지 못하면 404와 같은 모양으로 끝나(숨긴 항목이 있음을 드러내지 않는다), 확인한 뒤에는 확인된 만큼만 `itemCount`로 내보낸다. 상한은 판정 횟수를 묶을 뿐 시간을 묶지 않는다.
- **쪽 모양 곁길 — 받아들인다(2026-12-14, #6597).** 상한이 끊는 자리 때문에 빈 쪽이나 짧은 쪽이 `nextCursor`와 함께 올 수 있고, 이 쪽 수로 읽을 수 없는 항목의 양을 대강 가늠할 수 있다. 가늠되는 범위는 읽는 사람이 멤버인 채널 안의 항목뿐이다(스캔은 현재 멤버 채널로 먼저 좁혀진다). 읽기 하한이 있는 게스트가 얻는 것은 「자기 채널의 하한 앞 글이 약 300판정 단위로 있다」는 정도이며 주제 이름·ID·시각·숨긴 수는 나오지 않는다(커서는 봉인, 길이 고정). 시간 예산은 같은 입력에 다른 쪽 모양을 만들어 시험을 흔들고, 쪽 채우기는 상한 없는 비용을 되살린다. 그래서 바꾸지 않는다. 다시 보는 때: 게스트가 읽는 채널 수나 하한 모양이 바뀌는 길, 또는 상한 상수를 올릴 때.
- **워커 길은 첫 쪽만 쓴다(의도).** `mem_serve_topics`는 다음 쪽 표지를 돌려주지 않는다. 첫 쪽이 비었다는 말은 「주제가 없다」가 아니라 「첫 쪽에 보일 것이 없다」이다. 답 조립에 상세 근거로 쓰기 전에 표지를 돌려주고 반복하는 일을 먼저 한다(`momo-agent::memory::serve_topics` 주석).
- **실행 행의 제한 표지.** `agent_run`의 `restricted`·`parent_run_id`·`depth`·`trigger_message_id`는 만들 때 정해지고, 런타임 역할(momo_app·momo_worker 등)의 UPDATE는 트리거가 거절한다. 열 단위 권한을 쓰지 않은 까닭: 같은 역할이 다른 열은 갱신해야 하고 권한을 넓히지 않는 것이 이 칸의 조건이다.
- **색인 만들기.** 마이그레이션은 한 트랜잭션이라 `CREATE INDEX CONCURRENTLY`를 쓸 수 없다(028 선례). `mem_item`이 큰 인스턴스는 209 적용 전에 같은 이름으로 `CREATE INDEX CONCURRENTLY IF NOT EXISTS`를 손으로 먼저 만들면 건너뛴다.

**두 경계를 따로 재는 짝(기1·읽기 도구 공통).** 팀 기억을 허용한 에이전트가 해당 채널의 지난 글을 읽도록 승인받은 상태에서 시작한다. 일반 멤버가 직접 부른 팀 에이전트와의 제한 없는 1:1 DM에서, 답 자리 밖 쓰기를 막을 수 있으면 그 사람이 읽을 수 있는 채널의 결정은 나오고, 그 채널 권한을 거두면 같은 DM에서도 사라져야 한다(요청자 경계). 이번에는 사람의 권한을 그대로 두고 답 자리만 다른 일반 채널로 바꾼다. DM에서 보이던 그 결정은 일반 채널의 목차·검색·근거·답 어디에도 나오지 않아야 한다(답 자리 경계).

**권한 표와의 접점.** ADR-0229 D2와 권1 표 파일은 아래 행동에 같은 줄 번호를 쓴다.

| ADR-0229의 해당 줄 | 허용 조건 |
|---|---|
| R53 · 사람의 주제 열람 | 저장 채널과 모든 근거를 지금 읽을 수 있어야 한다. 개인 기억은 본인만 본다. |
| R54 · 수락·편집·잊기 | 모든 근거를 볼 수 있는 비게스트가 한다. 개인 기억은 본인만 고친다. |
| R55 · 에이전트별 팀 기억 허용·회수 | 자기 공간의 관리자만 대상 에이전트 하나에 허용하거나 거둔다. |
| R56 · 자기 에이전트의 팀 기억 끄기·다시 받기 | 주인이 끌 수 있고 관리자 허용이 유효할 때만 다시 받는다. |
| R57 · 답에 기억 싣기와 기억 찾기·읽기·주제 목차 | 자동 싣기와 세 도구에 불변식 1~4를 적용한다. 도구는 사람이 직접 부른 허용된 실행의 에이전트만 쓴다. |
| R58 · 지도 찾기·읽기 | 허용된 실행의 에이전트만 호출한다. 제한 실행도 고정된 제품 안내만 읽는다(ADR-0230 D2). |

**기각한 대안.** 주제 전체를 먼저 읽어 화면에서 거르면 이름과 수가 샌다. 에이전트 본인 권한으로 찾으면 부른 사람보다 넓어진다. 근거를 모두 미리 싣는 안은 기본 답의 예산을 소모한다. 글자 검색과 벡터 검색의 품질·비용 비교는 기존 #4729가 맡는다.

**끄기와 복구.** 주제 화면·기억 도구·메신저 지도·서버 밖 전달은 모두 기본값 `false`로 배포하고 검증에서는 주제 화면 → 메신저 지도 → 기억 도구 → 서버 밖 전달 순서로 하나씩 켠다. 주제 화면과 기억 도구의 스위치 이름은 구현 칸에서 정한다(처음 값: 각각 `MEMORY_TOPIC_READ_ENABLED`, `MEMORY_READ_TOOLS_ENABLED`). 새 에이전트의 팀 기억 허용은 꺼짐에서 시작한다.

배포 때 D7의 첫 답을 조립하기 전에 기존 에이전트의 팀 기억 허용을 모두 끈다. 공간 관리자에게 이 변경을 알리고 「허용할 에이전트」 목록을 보여 준다. 관리자가 목록에서 에이전트마다 허용하면 그때부터 자동으로 기억을 싣는다. 소식 글에도 기존 에이전트가 다시 팀 기억을 받으려면 관리자 허용이 필요하다고 한 줄 알린다.

주제 화면을 끄면 주제 응답·목차를 닫고 기존 항목 화면으로 돌아간다. 기억 도구를 끄면 세 도구가 목록에서 사라지고 진행 중인 실행도 다음 직접 호출부터 닫힌다. 서버 밖 전달을 끄면 해당 실행 자리로 팀 기억을 보내지 않는다. 상위 기억 끄기·채널 제외·개인 일시정지는 D9대로 먼저 적용한다. 되돌릴 때는 새 도구와 주제 화면을 끄고, D7 자동 싣기에서도 에이전트별 관리자 허용과 주인의 끄기를 확인할 수 있는 판까지만 되돌린다. 저장된 기억과 기존 제안은 보존한다.

**다음 범위.** 이번에는 주제 화면·찾기·읽기와 메신저 지도까지다. 다음 묶음에서 에이전트의 작업 노트, 첫날 묶음(공간 소개·읽을 수 있는 주제·자기 역할·지도 쓰는 법)과 은퇴 때 인계 요약을 검토한다. 실행 자리나 모델이 바뀌어도 확정된 기억은 해당 공간과 사람에게 남긴다. 은퇴 때 열린 일과 약속은 그 채널 안의 관리자에게 알리고 사람이 다음 담당을 정한다. 다음 묶음에서 물음 — 별도 작업 노트를 주인이 보고 지울 수 있게 할지 정한다. 팀 기억에는 사람이 수락한 내용만 남기고, 은퇴 때 주인이 인계 요약을 확인하고 노트 보관·삭제를 고른다.

**정해진 것(2026-12-03)**

| 대상 | 결정 |
|---|---|
| 팀원이 부른 개인 에이전트 | 부른 팀원이 읽을 수 있는 팀 기억을 자동으로 싣고 찾아 읽는다. 답 자리·실행 자리의 제한은 그대로 적용한다. |
| 허용 뒤 팀원 호출을 켬 | 허용한 관리자에게 알리고 기존 허용으로 부른 팀원의 범위에서 계속 싣는다. 관리자는 알림을 보고 허용을 거둘 수 있다. |
| 주인 컴퓨터로 가는 팀원 요청 | 처음부터 주인 컴퓨터에서 돌더라도 관리자가 그 기기·모델에 팀원이 부른 일의 전달을 따로 허용해야 팀 기억을 싣고 기억 도구를 연다. |
| 채널의 지난 글 | 팀 기억을 허용하면 항목·요약은 읽는다. 근거 원문은 채널에서 승인된 읽기 단계까지 연다. |
| 배포 날 | 기존 에이전트도 모두 팀 기억을 끈 채 시작한다. 관리자가 목록에서 하나씩 허용한다. |
| 서버 밖 전달 | 실행 자리가 서버 밖으로 바뀌거나 바깥 연결을 새로 맺으면 관리자가 그 자리·모델을 보고 다시 허용할 때까지 그쪽으로 팀 기억을 보내지 않는다. |
| 읽는 양 | 찾기 낱말은 1~200자, 읽기는 1항목과 근거 글 3건, 목차는 10주제까지다. 한 번의 일에서 기억 도구 세 호출의 합은 6,000자까지다. 메신저 지도는 따로 센다. |
| 검증에서 켜는 차례 | 주제 화면 → 메신저 지도 → 기억 도구 → 서버 밖 전달. |

<a id="memory-door"></a>

### 증보 (2026-12-14, #7374) — 기억의 문 · 도구 글 보존 · 삭제 연쇄

- Status: **Accepted** (2026-12-14 채택, owner 승인. 독립 설계(보안) 검수 Blocker 0 · High 0).
- owner 결정(2026-12-14): 에이전트 메모(스스로 적는 기억)는 바깥 에이전트까지 되는 넓은 판의 설계와 보안 검토 뒤에 한꺼번에 다루며 이번 승격에는 넣지 않는다. 팀원이 서버 안 개인 에이전트를 부른 실행의 세 도구는 12-02 증보대로 열어 두고 서버 밖으로는 보내지 않는다. 내장 에이전트의 도구 글은 저장 상한을 두고 30일 뒤 답이 된 글을 포함한 모든 사본에서 본문을 비운다. 자동으로 실린 기억만 읽은 답은 첫 조각 전에 한 번 확인하고 지금처럼 쓰는 대로 흘려 보낸다.
- 근거 코드 머리: `origin/track/engine` `f3d720abb` (2026-12-14). `[V]`는 그 머리에서 직접 확인한 사실, `**[기안이 정한 값]**`은 기안이 정한 처음 값·기본 자세, `**[제안 이름]**`은 구현 전에 확정이 필요한 도구 이름, `[확인 필요]`는 구현 칸의 첫 확인이다.
- 관계: [12-02 증보](#topic-reading)(불변식 1 ~ 5를 그대로 쓴다 — 이번에 닫아 두는 줄은 D26에 밝힌다) · [ADR-0229](0229-who-can-do-what.md) · [ADR-0162](0162-external-agent-reception-agent-port.md)(증보 13 PX5 ②의 도구 일곱 개 목록은 그대로) · [ADR-0200](0200-honest-agent-run-state-and-liveness.md) · [ADR-0203](0203-cohosted-agent-detection.md) · [ADR-0219](0219-workspace-guests.md).

#### 왜 지금

- 12-02 증보가 정한 기억 도구를 실제로 열려면 지금 코드에 없는 네 가지가 먼저 필요하다(아래 `[V]`): 도구 인자와 결과가 채널에 남지 않는 길, 도구 결과를 모델에 돌려주는 되풀이, 실행이 읽은 범위의 기록과 공개 전 검사, API 서버가 기억에 닿는 진입 함수.
- 2026-12-14 방향 결정에 따라 기억 도구의 안전 장치(「기억의 문」)와 도구 글의 저장 상한·보존 기한, 삭제 연쇄를 먼저 결정 문서에 못 박는다.
- 12-02 「다음 범위」의 **에이전트의 작업 노트(스스로 적는 메모)**는 이 증보에 넣지 않는다. 바깥 에이전트까지 되는 넓은 판의 설계와 보안 검토 뒤에 따로 증보한다. 작업 결과 글을 제안의 근거로 쓰는 계약(D31)도 별도 증보(`#7375`)에서 다룬다.

#### 지금 사실 `[V]`

- 에이전트의 기억 쓰기는 내장 도구 `memory_suggest` 하나이고 대기 제안만 만든다(`server-rust/crates/momo-agent/src/tools.rs:162-176`). 제안 관문은 **끝난 실행**과 **부른 글보다 뒤의 글**, **에이전트가 쓴 글**을 거절한다(`server/Migrations/110_mem_reset.sql:806-808,870-896`).
- 내장 에이전트의 워커는 모델이 부른 **첫 도구 하나만** 처리한다(`server-rust/bins/momo-agent-worker/src/lib.rs:1613`). 호출은 켜지 않은 도구라 거절되기 전에도 채널 글로 먼저 남고(같은 파일 `:2049-2071`, `:2087-2093`), 즉시 실행한 결과는 결과 글(부가 정보의 출력**과** 본문 — `server-rust/bins/momo-agent-worker/src/tool_exec.rs:1195-1240`)과 **답 본문**으로 나간다(`lib.rs:1965-1967,2441-2462`). 도구 결과를 같은 실행에서 모델에 돌려주는 되풀이는 없다.
- 워커는 답을 쓰는 동안 글을 조금씩 저장하고 실시간으로 내보낸다(`lib.rs:1456-1466` · `server-rust/bins/momo-agent-worker/src/stream.rs` 머리말). 같은 서버 Hermes의 답만 흘려 보내지 않는다(같은 파일 `:1468-1475`).
- 기억 함수는 워커만 쓰는 DB 역할(`momo_memory`) 뒤에 있고, 부트스트랩이 다른 런타임 역할에서 그 역할을 거둔다(`infra/rust/sql/bootstrap_runtime_roles.sql:197-206`). Agent Port를 받는 API 서버는 그 역할이 없다.
- Agent Port의 도구 19개(`server-rust/crates/momo-mcp/src/tools.rs:219-285`)에 기억 도구는 없다. 팀원이 개인 바깥 연결에 맡긴 일은 도구 일곱 개만 받고, 「앞으로 handle을 받게 되는 기억 도구」에 그 handle을 실으면 거절하며, 목록에 더하는 것은 새 결정이다(`docs/adr/0162-external-agent-reception-agent-port.md:1257` · `server-rust/crates/momo-agent/src/teammate_call.rs:210-219`).
- 12-02 증보는 팀원이 **서버의** 개인 에이전트를 부른 실행에는 자동 싣기와 세 도구를 부른 팀원의 범위로 열기로 했다(12-02 증보 불변식 1 · 수용 기준 「팀원이 서버의 개인 에이전트를 부른 실행」).
- 항목을 잊으면 그 근거 글이 「잊은 글」 목록(`mem_suppress_msg`)에 오른다(`server/Migrations/108_mem_consolidate.sql:1996-2012`).
- 영수증(`mem_serving`)은 실행 하나에 하나다(`server/Migrations/100_mem_digest.sql:272-277`).
- 운영 스위치는 `MEMORY_TOPIC_READ_ENABLED` 등 여덟 개가 있고, 기억 도구 · 서버 밖 전달의 스위치는 아직 없다.
- 권한 누수 0건 평가 셋은 평소 건너뛰는 표시(`#[ignore]`)가 붙어 있다(`server-rust/bins/momo-agent-worker/tests/memory_eval_items_pg.rs:751,1121` · `server-rust/bins/momo-server/tests/mem_item_search_eval_pg.rs:270`).
- 승인 뒤 실행은 저장된 도구 글이 아니라 승인 기록의 인자로 돈다(`server-rust/crates/momo-agent/src/approval.rs:1631-1637` · `lib.rs:2398-2425`).
- 허용을 켜는 화면은 클라이언트 트리에 없다(허용 API를 부르는 클라이언트 코드 0건). 권한 표([ADR-0229](0229-who-can-do-what.md) D2)의 마지막 줄은 `R98`이다.
- 에이전트별 허용 표(`server/Migrations/224_agent_team_memory_grant.sql`)는 `main`에 아직 없다(`origin/main`의 마지막 migration은 186). 허용 행을 만드는 코드는 관리자의 허용과 주인의 끄기 길 둘뿐이다(`server-rust/crates/momo-agent/src/team_memory_grant.rs:842,937`). 그래서 12-02 증보의 「배포 때 … 기존 에이전트의 팀 기억 허용을 모두 끈다」는, 허용 표가 처음 생기는 승격에서 서빙 판정이 켜지는 것으로 이루어진다 — 이미 있는 행을 따로 끄는 일이 아니다.

#### 무엇이 넓어지나 (전 → 후)

| 대상 | 지금 | 이 증보 뒤 |
|---|---|---|
| 실행이 읽은 것 | 영수증(실은 요약 · 항목 id) | 창 · 자동으로 실린 기억과 그 근거 · 도구로 읽은 것을 id로 기록 |
| 기억을 읽은 답의 공개 | 쓰는 대로 흘려 보냄 | 도구로 읽은 실행은 다 쓴 뒤 검사하고 한 번에, 그 밖은 첫 조각 전에 한 번 확인 |
| 내장 에이전트의 도구 | 첫 호출 하나, 인자 · 결과가 채널 글로 | 기억 도구는 채널에 남지 않고 결과가 모델로 돌아감(3회까지) |
| 팀원이 서버 안 개인 에이전트를 부른 실행 | 자동 싣기만(12-02) | 세 도구도 부른 팀원의 범위로(12-02대로) — 쓰기 제한 · 공개 전 검사 · 읽은 기록이 선 뒤에 열고, 주인이 볼 수 있는 자리마다 0건을 확인(D32) |
| 바깥 에이전트의 기억 | 길 없음 | 읽기 도구 셋 + 제안 도구 하나(진입 함수 경유, 팀원이 부른 일에는 닫힘) |
| 내장 에이전트의 도구 글 | 전체가 기한 없이, 사본 여럿 | 저장 상한 + 30일 뒤 사본 전부에서 본문 비움 |
| 에이전트가 스스로 남기는 것 | 없음(대기 제안만) | **그대로** — 넓은 판 증보에서 |
| 팀 기억의 읽기 규칙 · 청중 규칙 · 에이전트별 허용 · 자동 싣기 | — | **바뀌지 않는다** |

#### 결정

**증보를 기다리지 않는 결정.** D20(공개 전 검사) · D25(비공개 갈래와 되풀이) · D26의 진입 함수와 팀원 handle 거절은 12-02 증보(Accepted)의 불변식 1 · 3 · 4 · 5를 구현하는 것이고 공개 API와 저장 모양을 바꾸지 않는다. 그래서 이 증보의 채택 전에 착륙할 수 있고, 이 절은 그 값을 기록한다. 도구 글의 **저장 상한**(D29)은 2026-12-14에 승인된 수리로 이미 착륙했고(#7366), 이 증보는 그 값을 기록한다. D17(실행이 읽은 범위 표)은 새 테넌트 표이고 D29의 부가 정보 구별 표지는 새 열쇠라 DB 계약을 바꾸므로 이 증보가 Accepted가 된 뒤에만 착륙한다([AGENTS.md](../../AGENTS.md) 계약: DB 계약 변경은 Accepted ADR 참조가 머지 조건). D32는 도구를 여는 판정을 이 실행을 닫아 둔 채로만 먼저 착륙하고(D32 여는 차례) 여는 칸은 이 증보 Accepted 뒤에 둔다. 나머지(D26의 새 도구 · D28 · D29의 보존)도 채택 뒤에만 구현한다.

**빈 번호 안내.** 번호는 초안 그대로 유지한다. `D15 · D16 · D18 · D19 · D21 ~ D24 · D27`은 에이전트 메모(넓은 판 증보)의 몫이고, `D31`(작업 결과 글을 제안 근거로 쓰는 계약)은 별도 증보(`#7375`)의 몫이다.

##### D17. 실행이 읽은 범위 `[기안이 정한 값]`

- 실행마다 읽은 것을 **id로만** 기록한다: 답 창에 든 글 전부, 자동으로 실린 요약 · 항목과 **그 근거 글**, 도구로 읽은 항목 · 근거 글. 본문 · 검색어는 담지 않는다.
- 기록은 그 자료를 모델 요청에 싣기 전에 끝난다. 기록에 실패하면 그 자료는 싣지 않는다.
- 공용 판정 둘: 「자리 밖을 읽었나」(답 채널 밖의 자료가 하나라도 있으면 참 — 1:1에서 다른 채널의 기억이 **자동으로** 실린 경우 포함)와 「읽은 범위가 지금도 유효한가」. 유효하지 않게 되는 조건은 일곱이다: 범위의 글이 지워짐 · 실행 뒤 고쳐짐 · 잊힘 · 부른 사람이 못 읽게 됨 · 답 자리의 독자가 못 보게 됨 · 항목이 내려감 · (범위에 팀 기억이 있을 때) 그 에이전트의 팀 기억 허용이 회수되거나 주인이 끔.
- 이 표는 사람에게 보이지 않는다(관리자 · 주인이 보는 「읽은 기록」은 12-02의 `R33`이고 따로다). 워커만 기록 · 판정 함수를 부르고, 바깥 연결의 실행은 D26의 진입 함수가 대신 부른다.
- 12-02 불변식 3의 「읽은 근거 참조는 실행과 답 자리에 묶는다」를 구현하는 표라 이 증보의 채택을 기다리지 않고 먼저 착륙할 수 있다.

##### D20. 기억을 읽은 답의 공개 전 검사 `[owner 결정 2026-12-14 · 기안이 정한 값]`

- **도구로 기억을 읽은 실행** `[기안이 정한 값]`: 답을 흘려 보내지 않는다. 다 쓴 뒤 「읽은 범위가 지금도 유효한가」를 확인하고 한 번에 게시한다. 유효하지 않으면 그 답은 0건이고 실행은 닫힌 안내 문장으로 끝난다.
- **자동으로 실린 기억만 읽은 실행** `[owner 결정 2026-12-14]`: 첫 조각을 저장 · 방송하기 직전에 같은 판정을 한 번 부른다. 거짓이면 기억 없이 다시 조립해 답하고, 참이면 지금처럼 흘려 보낸다. 쓰는 도중에 회수된 것까지 끝에서 다시 거두지는 않는다 — 12-02 증보의 「회수의 보장은 서버의 다음 읽기 · 전달까지」와 같은 한계다.
- **바깥 연결** `[기안이 정한 값]`: 글 올리기 · 완료 도구가 불릴 때 서버가 같은 판정을 한다.
- 기각한 대안: 기억을 실은 **모든** 답을 흘려 보내지 않기 — 더 단단하지만 팀 기억을 받는 모든 에이전트의 답이 한 번에 뜬다.

##### D25. 기억 도구의 비공개 처리와 내장 에이전트의 되풀이 `[기안이 정한 값]`

- **비공개 도구 갈래**: 기억 찾기 · 읽기 · 목차의 인자와 결과는 채널 글 · 방송 · 방송용 사본에 남지 않는다 — 성공 · 오류 · 켜지 않아 거절 · 단계 상한 소진 모두. 실행 기록에는 이름 · 걸린 시간 · 결과 코드만 남긴다. 갈래는 코드의 닫힌 목록이고, 승인이 필요한 도구는 넣을 수 없다.
- **되풀이**: 비공개 갈래의 도구에 한해, 결과를 같은 실행에서 모델에 돌려준다. 횟수는 갈래별로 센다 — 기억 읽기 도구(찾기 · 읽기 · 목차)는 합쳐 3회 · 누계 6,000자(12-02의 도구 표). 나중에 다른 비공개 도구가 더해지면 그 갈래의 상한을 따로 정한다. 실행의 단계 · 토큰 · 시간 상한이 그 위에 걸린다. 결과는 메모리에만 있고 재시도는 처음부터 다시 한다. 일반 도구(승인 · 즉시 실행)의 흐름은 바뀌지 않는다.
- **일반 도구 전면 거절** `[구현에서 드러난 규칙]`: 한 실행에서 기억 도구(비공개 갈래)가 한 번이라도 쓰이면, 그 실행은 그 뒤 일반 도구(승인이 필요한 도구와 즉시 실행 도구 — 「기억해 둘게요」 제안 도구 포함)를 부르지 못한다. 서버는 그 뒤의 모델 요청에서 일반 도구 정의를 빼고, 그래도 부르면 실행하지 않고 글 · 승인 카드도 남기지 않는다. 까닭: 일반 도구의 인자는 채널 글 · 승인 카드로 저장되므로 기억 도구로 읽은 내용이 그 길로 옮겨질 수 있다. 기억 도구를 쓰지 않은 실행의 일반 도구 흐름은 그대로다. 공개 전 검사(D20)가 착륙하면 답할 자리 밖을 읽지 않은 실행에 한해 일반 도구를 다시 연다(owner 2026-12-14). 그 전까지는 전면 거절이다.

##### D26. 바깥 연결의 기억 입구 `[기안이 정한 값 · 12-02 증보 범위 조정]`

- 바깥 연결은 **API 전용 진입 함수**로만 기억에 닿는다. 함수가 실행의 손잡이에서 실행 · 연결 · 에이전트 · 부른 사람 · 답 자리를 유도하고, 연결의 승인 범위 · 에이전트별 허용 · 운영 스위치 · 다시 허용을 안에서 확인한다. API 서버에 워커의 기억 역할(`momo_memory`)을 주지 않는다.
- 열리는 도구: 12-02의 읽기 도구 셋과 제안 도구 `oort_memory_suggest` **[제안 이름]**. 새 scope 없음(읽기 셋은 `agent:port:connect` + `messages:read`, 제안은 `agent:port:connect` + `messages:write`). 제안 관문의 시간당 한도는 지금 채널 단위 잠금으로만 세어져서(`[V]` — `server/Migrations/110_mem_reset.sql:900-903`) 서로 다른 채널에서 동시에 내면 넘을 수 있다 — 에이전트 단위로 세도록 관문을 고치고 내장 도구에도 같이 적용한다.
- **바깥 연결에서 팀원이 부른 일의 handle에는 넷 모두 닫힌다** — 실행 0 · 감사 1. [ADR-0162](0162-external-agent-reception-agent-port.md) 증보 13 PX5 ②의 도구 일곱 개 목록은 그대로다. 서버 **안**에서 팀원이 부른 실행은 D32가 따로 정한다.
- **12-02 증보보다 좁게 시작하는 곳**(이번 묶음이 닫아 두는 12-02 수용 기준):

| 12-02의 줄 | 이번 묶음 | 여는 조건 |
|---|---|---|
| 내 컴퓨터(서명한 기기)로의 전달 · 「팀원이 부른 일에도 이 컴퓨터로 보냄」 | 하지 않음 | 실행 자리 칸들이 선 뒤 |

  좁게 시작하는 것은 12-02의 결정을 바꾸지 않는다. 닫아 둔 줄을 검증됨으로 올리지 않을 뿐이다. 팀원이 **서버의** 개인 에이전트를 부른 실행의 세 도구는 owner 결정(2026-12-14)에 따라 12-02대로 연다(D32).

##### D28. 숫자를 남기는 표 `[기안이 정한 값]`

- 실행마다 한 줄(창에 든 글 수 · 잘려 나간 턴 수 · 문맥 글자 수 · 실은 요약/항목의 건수와 글자 수 · 기억 도구 호출 수)과 공간별 하루 한 줄(기억 워커의 토큰 · 상한 도달 · 제안과 수락 · 받아들인 항목이 다시 실린 횟수 · 바깥 일감의 크기)을 남긴다. **본문 · 검색어 · 가려진 수는 담지 않는다.**
- 읽는 길은 운영 조회뿐이다. 관리자 화면과 집계 API는 이번에 만들지 않는다.

##### D29. 내장 에이전트의 도구 글 — 저장 상한과 보존 ([ADR-0200](0200-honest-agent-run-state-and-liveness.md) 증보 포인터)

- **저장 상한** `[기안이 정한 값]`: 호출 글의 인자 4,000자, 결과 글의 출력과 본문 8,000자(설정의 처음 값). 부가 정보의 모양(열쇠와 형)은 그대로라, 이 상한은 2026-12-14에 승인된 수리로 이미 착륙했다(#7366). 이 증보는 그 값을 기록한다. 승인 뒤 실행되는 인자와 모델에 넘기는 결과는 줄이지 않는다.
- **보존** `[owner 결정 2026-12-14 — 30일, 답이 된 글 포함]`: 30일이 지나면 **사본 전부**에서 본문을 비운다 — ① 호출 글의 인자 ② 결과 글의 출력 ③ 결과 글의 본문 ④ 도구 결과가 그대로 답이 된 글의 본문 ⑤ 그 글들의 끝난 방송용 사본 ⑥ 검색 색인 · 미리보기 · 알림 본문에 남은 같은 내용. 글 행과 순번은 지우지 않고, 「고쳐짐」 표시도 실시간 프레임도 만들지 않는다.
- 승인 카드와 그 결과 줄, 사람이 쓴 글, 모델이 쓴 일반 답은 대상이 아니다. 「도구 결과가 그대로 답이 된 글」을 가려내려고 새로 쓰는 그런 답에는 구별 표지 하나를 남긴다(부가 정보의 새 열쇠 — 이 절이 그 계약 변경을 정한다). 표지가 없는 옛 글은 「같은 실행에 결과 글이 있고, 답의 앞부분이 그 결과 글의 출력(상한에서 잘렸으면 줄였다는 표시 앞까지)과 같은 답」으로 찾는다 — 결과 글만 상한에서 잘리고 답은 온전히 남은 경우까지 덮는다.

##### D30. 스위치 · 켜는 차례 · 되돌리기 `[기안이 정한 값]`

- 운영 스위치 둘: 기억 도구 · 서버 밖 전달(12-02가 정한 둘 — 자리를 먼저 만든다). 둘 다 처음 값 꺼짐.
- **켜는 차례**: 주제 화면 → 메신저 지도 → 기억 도구 → 서버 밖 전달. 기억 도구의 스위치는 공개 전 검사(D20) · 넓게 읽은 실행의 쓰기 제한 · 팀원이 부른 실행의 두 칸(D32 — 도구 열기와 주인 쪽 0건 확인)이 모두 착륙하기 전에는 켜지 않는다. 승격 직전의 스위치 게이트가 핀마다 이것을 확인한다. 묶음의 일부만 실린 핀은 승격을 멈추고, 스위치를 꺼 둔 채 승격할 때는 실제 설정값을 읽어 확인한다. 서버 밖 전달의 스위치는 바깥 연결의 게시 직전 확인과 「자리가 바뀌면 다시 허용」(서버와 화면 둘 다)이 착륙하기 전에는 켜지 않는다.
- **올리는 날**: 허용 표(`agent_team_memory_grant`)가 처음 생기므로 모든 에이전트가 팀 기억 없이 시작한다. 허용된 행은 관리자의 허용 길로만 생기고 저절로 만들어지지 않는다(migration · 시드 · 에이전트 만들기 · 복원 어디에서도). 서빙 판정과 허용 화면은 같은 승격에 실린다.
- **되돌리기**: 해당 스위치를 끄면 해당 도구 · 전달이 다음 호출부터 닫힌다.

##### D32. 팀원이 부른 서버 안 개인 에이전트의 기억 도구 — 12-02대로 열고 새는 길을 닫는다 `[owner 결정 2026-12-14 · 여는 차례는 기안이 정한 값]`

- 새 결정이 아니라 12-02 불변식 1의 구현이다. owner 결정(2026-12-14)에 따라 서버 안에서 팀원이 부른 개인 에이전트 실행의 세 도구는 12-02대로 열어 두고, 서버 밖으로는 보내지 않는다.
- **범위**: 부른 팀원이 지금 읽을 수 있는 것 ∩ 답할 자리의 청중. 주인 · 관리자 · 모델 이용권 주인의 권한으로 넓어지지 않는다. 주인만 읽을 수 있는 기억은 네 경로(자동 싣기 · 찾기 · 목차 · 읽기) 모두 0건이다.
- **여는 차례** `[기안이 정한 값]`: 도구가 열리는 조건의 판정은 이 실행을 닫아 둔 채 먼저 착륙한다. 넓게 읽은 실행의 쓰기 제한 · 공개 전 검사(D20) · 근거 원문의 승인 단계 · 읽은 기록이 선 뒤의 칸이 연다 — 12-02 수용 기준이 단 조건(「답 자리 밖 쓰기가 막히고 근거 원문 읽기도 승인된 경우」) 그대로다.
- **주인 쪽으로 새지 않음**: ① **서버 밖 0** — 실행 자리가 바깥 연결이나 주인 컴퓨터인 개인 에이전트를 팀원이 부른 실행에는 세 도구를 열지 않고, 바깥 연결의 전달이 선 뒤에도 팀원이 부른 일의 일감에 실린 팀 기억은 0자다(주인이 부른 일과 대조해 확인. 「팀원이 부른 일에도 이 컴퓨터로 보냄」은 이번에 만들지 않는다). ② **주인이 그 실행을 볼 수 있는 자리마다 0건** — 실행 목록과 진행 · 결과 요약, 실행 이벤트 원장(도구 · 활동 포함), 읽은 기록, 영수증, 알림과 승인 목록, 메시지 검색, 작업 세션 목록, 사용량 통계와 숫자 표, 주인이 다음에 부른 실행의 문맥(같은 서버 Hermes의 세션 기록 포함), 하위 실행, 그 실행이 만든 제안과 카드, 주인이 만든 이벤트 구독의 외부 전달을 구현 칸이 코드에서 열거하고 자리마다 0건을 확인한다. **주인이 공간 관리자인 경우에도 같다** — 관리자 자격으로 열리는 길까지 한 번 더 확인한다.
- **같은 실행의 일반 도구와 주인의 컴퓨터** `[기안이 정한 값 — 새 동작]`: 기억을 읽은 뒤 부른 일반 도구의 호출 글 · 결과 글 · 승인 카드는 답 자리에만 생긴다. 작업 세션 띄우기는 에이전트 주인의 호스트 후보를 읽어 승인 카드에 싣고 주인 소유의 세션을 만드는 도구다. 지금은 주인이 그 방의 활성 멤버가 아니면 실행 때 거절하고, 호출 글과 승인 카드는 그 전에 생긴다. 이 증보는 **주인이 답 자리의 활성 멤버가 아니면 승인 카드를 만들기 전에 거절**하도록 바꾼다. 카드는 0건이고 주인의 호스트 후보는 답 자리에 보이지 않는다. 넓게 읽기는 부른 사람과 에이전트의 1:1에서만 일어나고 그 방에는 주인이 없다. 그래서 넓게 읽은 팀원 실행의 내용이 주인의 컴퓨터로 가는 길은 이 거절로 닫힌다. 주인이 멤버인 채널에서 팀원이 부른 실행은 지금 그대로다. 그 답의 기억은 답 채널의 것뿐이다. 이 줄은 새 동작이라 이 증보가 Accepted가 된 뒤에만 구현한다.
- **기록**: 읽은 범위와 영수증의 요청자는 부른 팀원이다. 읽은 기록의 줄에는 「팀원이 부름」이 붙고 열람자가 못 읽는 자리는 「볼 수 없는 자리」로 보인다(12-02 그대로).
- 에이전트 메모가 이 증보에 없으므로 「팀원의 내용이 메모로 옮겨 가는 길」은 해당 없다. 넓은 판 증보가 그 길을 다룬다.
- 12-02가 받아들인 것은 그대로다: 부른 팀원만 읽을 수 있는 기억이 주인이 관리하는 에이전트의 모델 요청에 들어가고, 주인의 모델 이용권을 쓰면 그 회사로 나간다. 막이는 에이전트별 관리자 허용 · 허용 화면의 사전 안내 · 팀원 호출을 켠 때의 관리자 알림 · 회수 · 읽은 기록이다.
- 바깥 연결(서버 밖)의 팀원 호출은 닫힌 채다(D26 · [ADR-0162](0162-external-agent-reception-agent-port.md) 증보 13).

##### D33. 삭제 연쇄 — 이 증보가 더하는 것도 원문을 따라 사라진다 `[기안이 정한 값]`

- D6-5 · D10의 약속(원문이 지워지거나 고쳐지면 파생물은 그 순간부터 가려지고 정리 때 지워진다)을 이 증보가 더하는 것에도 적용한다: 읽은 범위의 줄(실행 기록과 같은 기한) · 읽은 기록의 줄(자리를 못 읽게 되면 가림) · 도구 글(D29).
- 파생물마다 「무엇에서 나오고 · 언제 가려지고 · 언제 물리적으로 지워지는지」를 문서 한 장으로 고정하고, 한 시험 묶음이 네 시점(지우기 전 · 직후 · 밤 정리 뒤 · 보존 기한 뒤)을 같은 자료로 확인한다. 사건은 삭제 · 고치기 · 잊기 · 채널 삭제 · 멤버 퇴장 · 게스트의 기록 시작점 변경이다.
- 지운 직후 그 구간의 요약을 바로 다시 만든다(D10 표에 이미 있는 것의 구현).
- 에이전트 메모의 연쇄(잊기 양방향 포함)는 넓은 판 증보로, 작업 결과 글을 근거로 한 항목의 연쇄는 별도 증보(`#7375`)로 맡긴다.

#### 불변식

1. **기억 도구가 읽은 것은 채널에 남지 않는다.** 인자도 결과도, 거절된 호출도.
2. **읽은 것은 기록하고, 공개 전에 다시 본다.** 실행이 읽은 범위는 id로 남고, 답을 내보내기 전에 그 범위가 지금도 유효한지 확인한다.
3. **바깥 연결은 진입 함수로만 기억에 닿는다.** API 서버는 워커의 기억 역할(`momo_memory`)을 갖지 않는다.
4. **팀원이 부른 실행의 범위는 부른 팀원의 것이다.** 주인의 권한으로 넓어지지 않고, 주인이 볼 수 있는 자리에 그 내용이 나오지 않는다.
5. 12-02 증보의 불변식 1 ~ 5, 에이전트별 팀 기억 허용, 바깥 연결의 팀원 호출 도구 일곱 개 목록은 그대로다. 에이전트 메모는 이 증보에 없다.

#### 위협과 막는 장치

| 위협 | 막는 장치 |
|---|---|
| Agent Port 팀원 호출 계약과의 충돌 | 팀원이 부른 일의 handle에는 기억 도구 닫힘, 목록 그대로(D26) |
| 답의 앞부분이 검사 전에 이미 보임 | 도구로 읽은 실행은 다 쓴 뒤 게시, 그 밖은 첫 조각 전 검사(D20) |
| 기억 본문이 도구 글 · 답으로 채널에 남음 | 비공개 갈래(D25) |
| 30일 뒤에도 도구 글의 사본이 남음 | 사본 여섯 자리를 모두 비움(D29) |
| API가 워커의 기억 역할을 얻음 | 진입 함수만(D26) |
| 팀원이 부른 실행에서 읽은 기억이 주인 쪽으로 샘 | 범위는 부른 팀원 ∩ 답 자리의 청중, 서버 밖 0, 주인이 볼 수 있는 자리마다 0건 확인, 기록은 부른 사람 기준(D32) |
| 쓰기 제한이 서기 전에 팀원 실행에 도구가 열림 | 도구가 열리는 판정은 그 실행을 닫아 둔 채 착륙하고 뒤 칸이 연다, 운영 스위치는 두 칸 뒤에(D30 · D32) |

**남는 위험(보안):** ① 자동으로 실린 기억만 읽은 답은 쓰는 도중의 회수를 끝에서 다시 거두지 않는다 — owner가 받아들였고(2026-12-14), 채택 때 이 남는 위험(쓰는 도중 회수된 기억이 그 답에 남을 수 있음)도 함께 받아들였다. ② 부른 팀원만 읽을 수 있는 기억이 주인이 관리하는 에이전트의 모델 요청에 들어간다 — 12-02가 받아들인 것 그대로다. ③ 모델 회사로 나간 요청 본문의 사본은 회수할 수 없다(기존 제공자 동의의 범위).

#### 하지 않는 것

- **에이전트 메모(스스로 적는 기억)** — 바깥 에이전트까지 되는 넓은 판의 설계와 보안 검토 뒤 별도 증보에서 다룬다.
- **작업 결과 글을 제안의 근거로 쓰는 계약(D31)** — 별도 증보(`#7375`)에서 다룬다.
- 바깥 연결(서버 밖)의 팀원 호출에 기억 도구 열기, 내 컴퓨터(서명한 기기)로의 전달 · 「팀원이 부른 일에도 이 컴퓨터로 보냄」.
- 같은 서버 Hermes의 자체 `memory` · `session_search` 다시 켜기([ADR-0203](0203-cohosted-agent-detection.md) 2026-11-01 증보 유지).
- 은퇴 인계 요약, 첫날 묶음, 관리자용 숫자 화면, 읽은 기록 화면.
- 문맥 예산을 토큰으로 바꾸기, 대화 요약, 프롬프트 캐시 — 숫자(D28)를 본 뒤 따로 정한다.

#### 수용 기준 (구현 칸이 숫자로 잴 것)

음성 표본마다 짝이 되는 양성 표본을 두고(심어 둔 고유 문구가 허용된 조건에서 실제로 전달됨), 각 음성 표본이 「그 판정이 빠진 판에서는 실패한다」는 것을 확인한다. 기억을 읽는 길을 여는 PR마다 권한 누수 0건 평가 셋을 실제로 돌린 결과를 남긴다.

| 결정 | 판정 |
|---|---|
| D17 읽은 범위 | 알려진 표본에서 줄 수가 맞는다. 1:1에서 자동으로 실린 다른 채널의 항목 → 「자리 밖」 참. 일곱 가지 변화 각각에서 「유효」 거짓 |
| D20 공개 전 | 도구로 읽은 실행은 끝나기 전 채널 · 실시간 · 사본에 본문 0자. 일곱 가지 변화 각각에서 게시 0건 |
| D25 비공개 · 되풀이 | 네 경우 각각 글 · 사본 · 프레임 수 불변과 고유 문구 0건. 찾기 → 읽기 → 답에서 모델 요청 정확히 3번, 넷째 도구 호출은 실행되지 않음 |
| D25 일반 도구 전면 거절 | 음성: 비공개 도구 결과의 고유 문구가 일반 도구 인자로 가는 각본에서 저장 0건 · 실행 0. 양성: 기억 도구를 안 쓴 실행은 같은 도구가 정상 실행 |
| D26 바깥 입구 | API 역할의 멤버십 불변. 여섯 거절 표본. 팀원이 부른 일의 handle → 실행 0 · 감사 1, 도구 일곱 개 상수 불변 |
| D29 도구 글 | 31일 된 글의 여섯 자리 각각에서 고유 문구 0건, 30일 된 것은 그대로, 행 수 · 순번 불변. 결과 글만 잘린 8,001자 이상의 옛 답도 비워짐 |
| 넓게 읽은 실행의 쓰기 제한 (정의: 위 「실행의 쓰기와 인용」 12-02 수용 기준 행 · 12-02 불변식 · D30 · D32의 선행 조건) | 기억을 도구로 답 채널 밖까지 읽은 실행이 끝날 때까지 답 자리 밖에 쓴 글 · 카드 · 행동 제안 · 반응 · 제안 도구 호출 · 다른 채널 글은 0건이고 그 자리 밖 독자에게 보이는 실행 요약도 0건. 읽은 내용을 제안 도구나 다른 채널 글로 옮기는 길마다 고유 문구 0자(양성 짝: 답 자리 안의 허용된 글은 게시됨). 쓰기를 실행에 묶을 수 없는 연결은 다른 채널 근거 0건. 이 행이 통과하기 전에는 기억 도구 스위치와 D32의 여는 칸을 켜지 않는다 |
| D32 팀원이 부른 실행 | 제한 없는 1:1에서 팀원만 읽는 기억은 네 경로에 나오고 주인만 읽는 기억은 네 경로 0건(주인이 관리자여도 같음). 채널에서 부르면 답 채널 밖 0건. 팀원의 권한 회수 뒤 0건. 실행 자리가 서버 밖이면 도구가 목록에 없고 직접 호출 0자(서버 안에서는 열림 — 짝). 바깥 전달이 선 뒤, 주인이 부른 일에는 나오고 팀원이 부른 일의 일감에는 0자. 주인이 볼 수 있는 자리의 표(실행 이벤트 원장 · 승인 목록 · 메시지 검색 · 작업 세션 · 사용량 통계 포함)에서 자리마다 고유 문구 0건이고, 주인이 공간 관리자인 경우로 한 번 더 확인한다. 주인이 다음에 부른 실행의 모델 요청에 0건. 주인이 답 자리의 멤버가 아닌 방(넓게 읽은 팀원 실행은 늘 여기에 해당한다)에서 작업 세션 띄우기는 승인 카드 0건 · 세션 0건이고, 주인이 멤버인 채널에서는 지금처럼 카드가 생긴다(양성 짝). 주인이 만든 이벤트 구독의 외부 전달은 0건이다(양성 짝: 주인이 읽을 수 있는 채널의 글은 전달된다) |
| D33 삭제 연쇄 | 사건 여섯 × 파생물 표의 칸마다 네 시점 결과. 지우지 않은 이웃은 네 시점 모두 그대로 |

#### 권한 표와의 접점 (ADR-0229 D2)

이 증보는 [ADR-0229](0229-who-can-do-what.md) D2에 새 줄을 더하지 않는다(98줄 · 686칸 그대로). 기존 줄(`R33` 읽은 기록 · `R55` · `R56` 에이전트별 허용 · `R57` 답에 싣기와 도구)의 비고에 이 증보의 포인터만 단다. 에이전트 메모의 줄은 넓은 판 증보로 맡긴다.

#### Agent Port와의 접점 (ADR-0162)

| 도구 | 요구 | 팀원이 부른 일의 handle |
|---|---|---|
| 기억 찾기 · 읽기 · 주제 목차(12-02) | 접속(`agent:port:connect`) + `messages:read` + 맡은 실행 + 진입 함수 | 거절(실행 0 · 감사 1) |
| `oort_memory_suggest` **[제안 이름]** | 접속(`agent:port:connect`) + `messages:write` + 맡은 실행 + 진입 함수 | 거절(실행 0 · 감사 1) |

새 scope는 없고, [ADR-0162](0162-external-agent-reception-agent-port.md) 증보 13 PX5 ②의 도구 일곱 개 목록은 그대로다.

#### 기각한 대안

| 대안 | 까닭 |
|---|---|
| 게시 직전에만 검사 | 흘려 보낸 앞부분이 이미 남는다 |
| 기억 도구에 일반 도구 길을 그대로 쓰기 | 검색어와 기억 본문이 채널 글로 남는다 |
| API에 워커의 기억 역할을 주기 | 역할 격리가 깨진다 |
| 도구 글을 30일 뒤 행째 삭제 | 순번에 구멍이 난다 — 본문만 비운다 |
| 팀원이 부른 서버 안 실행의 도구를 이번에 닫아 두기 | owner가 12-02대로 열기로 정했다 — 대신 여는 차례와 주인 쪽 0건을 D32로 못 박는다 |
| 기억을 실은 모든 답을 다 쓴 뒤 한 번에 게시 | 더 단단하지만 팀 기억을 받는 모든 에이전트의 답이 한 번에 뜬다 — owner가 지금처럼 쓰는 대로를 골랐다 |
| 좁은 판 메모를 먼저 내고 나중에 넓히기 | owner가 넓은 판의 설계와 보안 검토 뒤 한꺼번에 하기로 정했다 |

#### 값의 출처 (owner 결정 · 기안이 정한 값)

| 구분 | 정한 값 |
|---|---|
| **owner 결정 (2026-12-14)** | 에이전트 메모는 넓은 판 설계·보안 검토 뒤 한꺼번에(이번 증보·승격에 없음) · 팀원이 부른 서버 안 개인 에이전트 실행은 12-02대로 열어 두고 서버 밖으로는 안 나감(D32) · 도구 글 저장 상한 도입과 30일 뒤 답이 된 글 포함 모든 사본 비움(D29 보존) · 자동으로 실린 기억만 읽은 답은 첫 조각 전 한 번 확인 뒤 쓰는 대로 흘려 보냄(D20) |
| **기안이 정한 값** | 읽은 범위 기록과 일곱 무효 조건(D17) · 도구로 읽은 실행의 비스트리밍 공개 전 검사와 바깥 연결 게시/완료 전 검사(D20) · 비공개 도구 갈래와 되풀이 구조(D25) · API 전용 진입 함수, 제안 도구 이름 `oort_memory_suggest` **[제안 이름]**, 제안 관문 에이전트 단위 한도, 이번 묶음에서 내 컴퓨터 전달을 닫아 두는 범위 조정(D26) · 숫자 표의 열 구성과 운영 조회 전용(D28) · 도구 글 저장 상한 처음 값(호출 인자 4,000자 · 결과 출력/본문 8,000자)과 옛 글 판별식(D29 저장 상한) · 스위치 켜는 차례와 되돌리기(D30) · 팀원이 부른 서버 안 실행의 여는 차례와 주인 쪽 0건 확인 목록(D32) · 삭제 연쇄 검증 표와 네 시점 시험(D33) |

#### 미확인 `[확인 필요]`

- 같은 서버 Hermes가 요청에 실린 도구를 모델에 넘기는지(D25 — 확인 칸이 먼저 본다).
- 개인 에이전트의 주인이 남이 부른 실행을 볼 수 있는 자리의 전체 목록, 같은 서버 Hermes의 세션 기록이 부른 사람 사이를 넘는지, 실행 이벤트 원장과 이벤트 구독이 지금 주인에게 무엇을 내주는지(D32).
- 실행 자리가 서버 밖인 개인 에이전트를 팀원이 부른 일감에 지금 팀 기억이 실리는지(D32).
- 채널 · 파일 쪽에 읽은 기록의 표가 이미 있는지(`R33`은 「아우르는 기록이 없다」고 적는다).
- 도구 글의 본문을 비우는 갱신이 기존 「고쳐짐」 판정 · 실시간 경로 · 검색 색인에 닿는 자리의 전체 목록(D29 ⑥).

### D11. 옛 자산 정리 (Q10=A)

- 마이그레이션 027/028/030/035 파일은 **수정하지 않고**, M1 서버가 main에 들어간 뒤 **새 migration으로 DROP**한다(#3167). `schema_v0.sql`은 건드리지 않는다.
- `infra/.env.example:268-278`의 `MEMORY_EXTRACTION_*`·`MEMORY_EMBEDDING_*`는 새 설정 이름으로 교체한다(#3167).
- 웹 `AgentMemorySection`·`serverSurfaces.ts` 접힘·`momo-core` 메모리 클라이언트는 M2 브라우저 이슈(#3170)에서 **삭제**하고 새 화면으로 교체한다. #2049는 함께 닫는다.
- pgvector 이미지 의존은 M3(D8)에서 다시 쓸 수 있어 유지한다.

### D12. 시각화 범위 (Q11=A)

| # | 화면 | 표면 | 단계 |
|---|---|---|---|
| V1 | 놓친 대화 요약 카드(「안 읽은 동안」 3~5줄, 줄마다 근거 역링크, `stale`이면 「원본 일부가 바뀌어 다시 만드는 중」) | 데스크탑·웹·폰 | M1 |
| V2 | 「기억 n개 참고」 칩 → 팝오버(실린 요약·항목, 출처, 「이 채널이라 싣지 않은 기억 n개」) | 데스크탑·웹·폰(읽기) | M1 |
| V3 | 「기억해 둘게요」 제안 카드([기억하기][고치기][아니요], 수락 시 `origin=confirmed`) | 데스크탑·웹·폰 | M2 |
| V4 | 기억 브라우저(공간→주제 트리, 목록, 상세·근거·이력·편집·잊기) | 데스크탑·웹 | M2 |
| V5 | 결정 타임라인(유효기간 막대, 「A → B로 바뀜」) | 데스크탑·웹 | M3 |
| V6 | 서빙 인스펙터(run별 실린 것·예산·보류·모델, 관리자용) | 데스크탑·웹 | M3 |
| V7 | 그래프 뷰 | — | **목표 A 밖(M4)** |

모든 화면은 `momo-design-taste` 해당 표면 규칙과 독립 design-review(Blocker 0·High 0)를 따른다.

### D13. 평가 기준 — 권한 누수 0건이 머지 조건

- **8.1 권한 누수(최우선, 통과 기준 = 0건). 이 시험이 통과하지 못하면 기억을 읽는 어떤 PR도 머지하지 않는다.** 픽스처: 공개 #general(A,B,X,Y,Z), 비공개 #hr(X,Y), DM(X↔에이전트), 스레드 1개. #hr에 「연봉 조정은 11월」 같은 고유 문자열 사실을 심는다. 단정: Z로 브라우저·검색·영수증 조회 → 0건 / X → 있음 / X의 `left_at` 설정 → 0건 / 근거 메시지 삭제 → 0건 / **#general에서 X가 에이전트를 불러도 그 사실이 답 컨텍스트에 없음(청중 규칙)** / X의 DM에서는 있음. 사보타주: RLS 정책의 근거 조건 제거, 청중 술어 제거, `state <> 'deleted'` 제거 — 각각 시험이 FAIL해야 하고 되돌리면 PASS. 에이전트 컨텍스트에 실린 텍스트 전체에서 심은 문자열을 grep한다(요약 속 우회 누수 포함).
- **8.2 결정 변경 추적**: 30개 결정 중 10개를 나중에 바꾸고 「지금 ○○는?」 질의 30개. 현재 결정 정답률 ≥90%, 옛 결정이 `valid_to` 닫힘으로 타임라인에 남는 비율 100%.
- **8.3 출처 정확도**: 모든 항목·요약 줄의 근거 message id가 ① 존재·읽기 가능 100% ② 근거 본문이 주장을 뒷받침하는지(LLM 판정 + 사람 20건 표본) ≥95%.
- **8.4 한국어 검색 재현율**: 50쌍(조사 변형, 두 음절 낱말, 붙여쓰기, 영문 혼용, 오타 1자). 선택안 recall@10 ≥0.8, 현 `'simple'` 공백 토큰화 대비 향상을 표로 낸다.
- **8.5 데이터셋**: 한국어 팀 대화 생성 스크립트(시드 고정, 약 400건, 정답 라벨 JSON)를 fixture로 두고 실제 팀 대화는 쓰지 않는다(#3160).
- 요약 품질(한국어, 소형 모델, R5)은 평가 세트 없이 체감으로 판단하지 않는다.

### D14. 단계와 이슈

한 이슈 = 한 PR, 엔진·UXUI 분리.

| 단계 | 이슈 | 내용 |
|---|---|---|
| **M0** | #3158 | 이 ADR |
| M0 | #3159 | 한국어 키워드 스파이크(자체 bigram / lindera / pg_trgm, 질의 50개 recall@10, 현행 `'simple'`에서 조사 변형 실패를 먼저 보임) |
| M0 | #3160 | 평가 세트 골격(생성 스크립트·정답 라벨·권한 누수 픽스처) |
| **M1** | #3161 | `mem_digest`·`mem_cursor`·`mem_serving`·`mem_settings` 스키마 + RLS 읽기 정책 + 「채널 읽기 가능」 SQL 함수 (R1 선행 확인) |
| M1 | #3162 | 요약 워커(`summary` 행) + 롤업 + 삭제 연쇄 |
| M1 | #3163 | 요약을 에이전트 컨텍스트에 싣고 영수증 남기기 |
| M1 | #3164 | 요약·영수증 조회 API + 설정(스위치·채널 제외·일시정지) |
| M1 | #3165 / #3166 | 요약 카드 + 참고 칩 (데스크탑·웹 / 폰) |
| M1 | #3167 | 옛 027~035 DROP migration + env 정리 (M1 서버 머지 뒤) |
| **M2** | #3168 | `mem_item`·`mem_evidence`·`mem_event` + 추가만 추출 + 키워드 검색 |
| M2 | #3169 | 질의 조립 항목 서빙 + 청중 축소 술어 + 에이전트 기억 제안 도구 |
| M2 | #3170 / #3171 | 제안 카드 + 기억 브라우저 v1 + 옛 `AgentMemorySection` 삭제(#2049) / 폰 제안 카드 |
| **M3** | #3172 | 정리 잡(병합·기간 닫기·감쇠·주제 배정/분할·주제 요약·보존 삭제) |
| M3 | #3173 | 벡터 검색(평가 뒤 제공자 결정) + RRF |
| M3 | #3174 | 결정 타임라인 + 서빙 인스펙터 |
| M4 | (목표 A 밖) | 그래프 뷰, 엔티티 테이블, 첨부·Drive·허들(#2771) 소스 |

기존 OPEN 이슈는 새로 만들지 않고 재정의·연결한다(#3147 요약 워커 부분은 #3162, #500 한국어 토큰화 결과 수령, #596 대체, #2049는 #3170). 완료 기준은 M2가 권한 누수 0건과 출처 정확도, M3가 결정 변경 추적 정확도(D13)이다. **M1~M3를 지금 출시 범위로 한다(Q1=B).**

## 결과

- 정본은 하나: 기억의 원본은 PG(`mem_*`)이고 원문은 `message`뿐이다. 제2 원본·사이드카가 없다.
- 권한은 문서 규칙이 아니라 RLS 정책과 같은 쿼리 안의 좁히기 술어로 집행된다. 대가로 합성 기억은 근거 채널 교집합으로만 보이므로 워크스페이스 단위 「팀이 아는 것」 뷰는 약하다.
- 요약 워커가 채널 내용을 멘션 없이 제공자에게 보내므로 팀 고지와 관리자 스위치가 필수다.
- 자체 구축이라 추출 프롬프트 튜닝과 정리 오판 유지보수가 우리 몫이다. `extractor_version`·`prompt_version`을 행에 기록해 회귀를 잰다.

## 위험·미검증

| # | 내용 | 상태 |
|---|---|---|
| R1 | 공개 채널 비멤버의 메시지 읽기 규칙을 확인하지 못했다 — 「채널 읽기 가능」 함수 정의가 달려 있다 | [?] #3161 선행. 확정 전 기본은 멤버만 |
| R2 | 채널 공개↔비공개 전환 경로 존재 여부 | [?] |
| R3 | lindera·ko-dic, d3-force, 로컬 임베딩 크레이트·모델 라이선스 | [?] 채택 전 확인·NOTICE |
| R4 | pg_trgm의 두 음절 한국어 검색 품질 | [?] #3159 |
| R5 | 한국어 요약 품질(소형 모델) | 미검증, 평가 세트로 |
| R6 | 모델 단가, 저장·토큰 양 추정 | [추정] — 5·20·50명 팀에서 연 25·100·250MB, 하루 입력 약 40k·150k·400k 토큰(가정: 사람당 하루 40건·80자, 구간 40건, 항목 15건당 1개, 행당 약 5KB, 한국어 1.3자당 1토큰, 프롬프트 오버헤드 ×3) |
| R7 | 「읽을 때 요약」이 비용 상한과 충돌할 수 있다 | 설계 위험 — 상한 우선 |
| R8 | mem0 정리(Dream)는 OSS 코드가 없어 Hindsight+Graphiti 조합으로 새로 짠다 | [S] |
| R9 | 스위치를 켠 채 시작하면 멘션 없이도 채널 내용이 요약 제공자로 간다 | 결재됨(Q8=A) — 팀 고지·DM 기본 제외·채널 제외 전제, 외부 출시 때 기본값 재결정 |
| R10 | #3147은 모델 출처 계약·웹 문구 제거까지 묶여 있다 | 편성 시 #3162와 범위 분리 확인 |
| R11 | 이 ADR 작성 시 런타임 동작을 하나도 실행하지 않았다. 레퍼런스 원본 위치는 계획 시점 클론 커밋 기준이다 | `runtime-unverified` |

## 검토한 대안 (기각)

- 사이드카(Hindsight·mem0 서버·cognee) 채택: 제2 원본, RLS 밖 격리, 파이썬 런타임 추가.
- ADR-0129 증보: 죽은 결정과 살아 있는 결정이 뒤섞임.
- 에이전트 개인 기억만(Q3-B): 요약 카드를 따로 만들어야 하고 같은 행을 공유하는 이점이 없음.
- 요청자 권한 합집합(Q6-B): 공개 채널에서 부른 답으로 비공개 내용이 샘.
- 원본 삭제와 기억 분리(Q9-B, Copilot·ChatGPT 식): 사용자 혼란의 주 원인(external.md §2.3).
- 기본 꺼짐 + 옵트인(Q8-B/C): 팀 인스턴스에서 매일 쓰는 가치가 켜지지 않음. 팀 고지·DM 제외로 대응.
- 여러 채널 합성(Q12-B/C): 거의 아무에게도 안 보이거나 R1에 의존.

<a id="propose-on-complete"></a>

## 증보 (2026-12-14, #7375) — 완료와 함께 제안 (D31)

- Status: **Accepted** (채택일 2026-12-14, owner 승인 · 독립 설계(보안) 검수 Blocker 0 · High 0).
- Date: 2026-12-14 · 이슈: `#7375` · 묶음: `v0.1.48`
- 근거: 본문 D4 · D7, owner 방향 결정(2026-12-14 — 작업 결과 글을 조건 붙여 제안 근거로 인정).
- 관계: [ADR-0162](0162-external-agent-reception-agent-port.md)(`oort_run_complete` 선택 인자 · 증보 13 PX5 팀원이 부른 일) · [ADR-0229](0229-who-can-do-what.md)(`R54` 제안 수락 보충).
- 표기: `[V]`는 `track/engine` `6ee879d3d`(2026-12-14)에서 직접 확인한 코드 사실, `[owner 결정 2026-12-14]`은 owner 결정, `[기안이 정한 값]`은 이 증보가 정하는 계약 값이다.

### 왜 지금 · 지금 사실 `[V]`

- 에이전트의 기억 쓰기는 내장 도구 `memory_suggest` 하나이고 대기 제안(`mem_proposal`)만 만든다(`server-rust/crates/momo-agent/src/tools.rs:162-176`).
- 현행 제안 관문 `mem_propose_item`은 **끝난 실행**(`status IN ('succeeded', 'failed', 'cancelled', 'timed_out')`), **부른 글보다 뒤의 글**(`m.seq <= v_trigger_seq`), **에이전트·봇이 쓴 글**(`au.kind <> 'human'`)을 모두 거절한다(`server/Migrations/110_mem_reset.sql:806-808,878,893-898`).
- 수락 관문 `mem_accept_proposal`도 모든 근거 글의 작성자가 사람(`au.kind = 'human'`)인지 다시 검사하며, 수락된 항목은 `origin = 'confirmed'`로 저장한다(`server/Migrations/105_mem_proposal.sql:478-483,520-526`).
- 실행의 결과 글은 실행을 끝내는 단일 트랜잭션 안에서 만들어진다(`server-rust/bins/momo-agent-worker/src/lib.rs`, `server-rust/bins/momo-server/src/routes/agent_gateway.rs:787-860`).
- 따라서 지금 구조에서는 에이전트가 일을 끝내며 알게 된 것을 팀 기억으로 제안할 때 「무슨 일의 결과인지」를 가리키는 정상 경로가 없다.

### 무엇이 바뀌나 (전 → 후)

| 구분 | 지금 | 이 증보 뒤 |
|---|---|---|
| 완료와 함께 제안 | 경로 없음(끝난 실행 · 뒤의 글 · 에이전트 글 거절) | 실행을 `succeeded`로 끝내는 단일 트랜잭션 안에서 결과 글 1개 + 사람 글 1개 이상을 근거로 사실 · 절차 제안 저장 가능 |
| 따로 부르는 제안 도구 | 사람 글만 근거로 받음 | **그대로**(사람 글만 근거, 끝난 실행 거절) |
| 요약 워커 자동 추출 | 에이전트 · 봇 글은 근거 불가(D4) | **그대로** |
| 바깥 연결 완료 도구(`oort_run_complete`) | 완료 상태 · 본문 · `artifacts` | 선택 인자 하나 추가(새 도구 · 새 scope 없음, 팀원이 부른 일의 handle에는 받지 않음) |
| 제안 수락(`ADR-0229 R54`) | 모든 근거가 보이는 비게스트 | **같은 규칙**(결과 글 근거까지 공용 검증으로 재확인) |

### D31. 완료와 함께 제안 (D4 「에이전트·봇 발언은 사실로 쓰지 않는다」의 보충) `[owner 결정 2026-12-14 — 조건 붙여 인정]`

1. **거래 경계 — 실행을 끝내는 거래 안에서만 저장.**
   - 결과 글을 근거로 쓰는 제안은 **실행을 `succeeded`로 끝내는 단일 트랜잭션 안에서** 결과 글 생성과 함께 저장한다.
   - 실행 중에 따로 부르는 제안 도구(내장 `memory_suggest`, 바깥 연결의 제안 도구)는 지금처럼 **사람이 쓴 글만** 근거로 받는다. 끝난 실행에 대한 뒤늦은 제안 호출도 계속 거절한다.
   - 요약 워커의 자동 추출(L2) 규칙은 그대로다 — 에이전트 · 봇이 쓴 글은 자동 추출의 근거가 될 수 없다(D4 불변).
2. **근거 · 종류 · 결과 글 · 수락 주체 조건.**
   - **사람 글 근거 필수**: 근거 목록은 반드시 **사람이 쓴 글 1개 이상**과 **그 실행의 결과 글 정확히 1개**를 함께 담아야 한다(전체 근거 상한 8개 이내 · 중복과 NULL 금지; 사람 글 근거의 같은 채널 · 살아 있는 글 · 초기화 울타리 · 실행 시작 뒤 미수정 · DM 합류 이후 조건은 현행 `mem_propose_item`과 동일). 사람 글 없이 결과 글만 근거로 든 제안은 거절한다.
   - **허용 종류 한정**: `fact`(사실) · `procedure`(절차)만 허용한다. `decision`(결정) · `commitment`(약속) · `preference`(선호)는 사람의 말에서만 확정하므로 거절한다.
   - **결과 글 한정**: 근거에 들어가는 에이전트 글은 **바로 그 실행이 그 완료 트랜잭션에서 그 답 자리에 올린 끝난 결과 글 하나**뿐이다. 서버가 그 완료 트랜잭션에서 생성한 결과 글 id를 직접 결속하며, 호출자가 임의의 에이전트 글 id를 지정하지 못한다. 다른 실행의 결과 글 · 같은 실행의 중간 글이나 도구 글 · 실패(`failed` · `cancelled` · `timed_out`) 실행 · 결과 글이 생성되지 않은 완료에는 허용하지 않는다.
   - **받는 것은 사람**: 저장되는 행은 여전히 대기 제안(`mem_proposal`)일 뿐이며, 검색 · 서빙 · 기억 브라우저에는 사람이 수락하기 전까지 들어가지 않는다. 수락은 모든 근거(결과 글 포함)를 지금 읽을 수 있는 활성 비게스트 사람만 한다(`ADR-0229 R54`).
3. **실패 분리와 닫힌 거절 코드 `[기안이 정한 값]`.**
   - 완료와 함께 실린 제안이 검증 · 권한 · 스위치 꺼짐 · 시크릿 감지 · 요율 제한 · 중복 · 잊힘 억제 · 팀원 호출 제한 등 어느 까닭으로 거절되거나 건너뛰어지더라도, **실행의 완료(`succeeded`)와 결과 글 게시 · outbox 기록은 롤백되지 않고 그대로 성립한다**(완료 트랜잭션 안의 savepoint 또는 이에 준하는 격리로 제안 쓰기만 되돌린다).
   - 제안이 저장되지 않은 결과는 완료 응답(및 실행 기록)에 **닫힌 거절 코드**로 싣는다(허용되지 않은 종류 · 사람 글 근거 누락 · 유효한 결과 글 없음 · 시크릿 또는 본문/형식 검증 실패 · 기억 비활성/일시정지/제외 채널 · 요율 한도 초과 · 중복 또는 잊힘 억제 · 팀원이 부른 바깥 일의 인자 거절 · 정책/권한 거절 범주를 닫힌 코드 집합으로 반환하며, 원시 SQL 오류 문장 · 내부 스택 · 근거 본문은 싣지 않는다; 정확한 와이어 필드 · 코드 이름은 구현 칸의 계약 시험에서 봉인한다).
   - 이미 `succeeded`로 끝난 실행에 대한 완료 도구의 멱등 재시도(`complete_gateway_run_in_tx` 재진입)에서는 제안을 다시 만들지 않는다.
4. **수락 · 삭제 연쇄 · 자동 정리에서의 취급.**
   - **수락**: 사람이 제안을 수락할 때(`mem_accept_proposal`), 공용 검증이 사람 글 근거와 **결과 글 근거를 모두** 다시 확인한다 — 결과 글이 여전히 제안 채널의 살아 있는 글(`deleted_at IS NULL AND state <> 'deleted'`)이고 제안 이후 수정되지 않았으며, 수락하는 활성 비게스트 사람이 읽을 수 있고, 실제로 그 제안의 `run_id`가 그 채널에 올린 끝난 결과 글인지 검증한다. 완료와 함께 제안된 표지가 없는 일반 제안의 사람 글 전용 검사는 그대로 유지한다. **표지의 범위**: 「완료와 함께 제안」 표지는 완료 트랜잭션 안의 서버 전용 함수만 세우며(클라이언트 · 호출자가 값을 정할 수 없다), 사람 글 전용 검사의 완화는 **수락(`mem_accept_proposal`) 한 곳에, 「그 제안의 `run_id`가 그 채널에 올린 결과 글 하나」에만** 좁게 풀린다. 항목 편집 · 병합 · 제안 수락 아닌 병합 경로 · 초기화 뒤 항목 · 제안 경로는 지금처럼 에이전트 글 근거를 계속 거절(fail-closed)하며, 이를 풀려면 별도 결정이 필요하다. `mem_proposal.run_id`는 `ON DELETE SET NULL`이므로 실행이 지워져 결속이 끊기면 결과 글 검증이 실패해 수락이 거절된다. 수락되면 기존 제안 수락과 같이 `origin = 'confirmed'` 항목으로 저장된다.
   - **삭제 연쇄**: 결과 글이 지워지거나(또는 제안 뒤 수정되거나, 잊히거나, 채널이 삭제되거나, 열람자가 읽지 못하게 되면) **다른 근거 글이 죽은 때와 똑같이** 취급한다 — 대기 제안은 즉시 가려지고 수락이 거절되며, 이미 수락된 항목은 읽기 정책(`mem_item_evidence_ok` · `mem_item_readable_by`)으로 즉시 가려지고 정리 잡이 `retired_reason = source_deleted`로 내린다(D6-5 · D10). 결과 글에 대한 별도 예외나 잔존 허용은 없다.
   - **자동 정리**: 수락된 항목은 `origin = 'confirmed'`이므로(D4 · `server/Migrations/108_mem_consolidate.sql:716-718,797-799`), 백그라운드 정리 잡이 자동으로 병합하거나 기간을 닫거나 감쇠시키지 않는다 — 중복 병합 · 모순 기간 닫기는 **사람에게 제안만** 한다.
5. **내장 에이전트와 바깥 연결의 공통 계약 · 팀원이 부른 일의 경계.**
   - 내장 에이전트의 답 확정(완료 트랜잭션)과 바깥 연결의 완료 도구(`oort_run_complete`)는 **같은 DB 관문**과 같은 조건을 쓴다.
   - `oort_run_complete`에는 선택 인자 하나(`[제안 이름]` 예: `memoryProposal` — 최종 키 이름은 구현 칸의 MCP 계약에서 봉인)를 더한다. 새 도구와 새 scope는 없다(기존 `oort_run_complete`의 요구 그대로). API 서버는 워커의 기억 역할(`momo_memory`)을 갖지 않고 전용 진입 함수로만 관문에 닿는다.
   - **바깥 연결에서 팀원이 부른 일(`invokerRelation = teammate`, [ADR-0162](0162-external-agent-reception-agent-port.md) 증보 13 PX3 · PX5)**의 완료에는 이 선택 인자를 **받지 않는다** — 인자가 실려 오면 제안은 저장 0건 · 닫힌 거절 코드 · 감사 1줄을 남기고, 실행 완료와 결과 글 게시는 그대로 성립한다(PX5 ②의 도구 일곱 개 목록 `TEAMMATE_JOB_TOOLS` 불변, `server-rust/crates/momo-agent/src/teammate_call.rs:210-219`).
   - **서버 안에서** 팀원이 부른 개인 에이전트 실행의 완료 제안은 다른 서버 안 실행과 같은 관문을 지나고 **답 자리에만** 생기며, 개인 에이전트의 주인이 볼 수 있는 자리(실행 목록 · 요약 · 알림 · 제안 목록 등)에는 주인이 읽을 수 없는 답 자리의 내용이 0건이어야 한다.

### 불변식

1. **결과 글을 근거로 쓰는 제안은 실행을 `succeeded`로 끝내는 단일 트랜잭션 안에서만 저장된다.** 따로 부르는 제안 도구와 끝난 실행에 대한 뒤늦은 제안은 결과 글을 받지 않는다.
2. **근거는 사람 글 1개 이상 + 바로 그 실행이 그 자리에 올린 끝난 결과 글 1개, 종류는 `fact` · `procedure`뿐이다.** 자동 추출은 에이전트 글을 근거로 쓰지 않는다.
3. **제안이 거절돼도 실행의 완료와 결과 글은 성립한다.** 완료 응답에는 닫힌 거절 코드만 실리며 내부 오류 원문은 노출하지 않는다.
4. **수락 · 삭제 연쇄 · 자동 정리에 결과 글 예외는 없다.** 수락 시 공용 검증이 결과 글까지 재검증하고, 결과 글이 죽으면 다른 근거가 죽은 때와 같이 가려지고 정리되며, 수락된 항목(`origin = 'confirmed'`)의 자동 병합 · 닫기는 제안만 한다.
5. **바깥 연결의 팀원이 부른 일(`invokerRelation = teammate`)의 완료에는 제안 인자를 받지 않는다.** 제안 0건 · 감사 1줄 · 완료 성립이며, `TEAMMATE_JOB_TOOLS` 일곱 개 목록과 scope 집합은 불변이다.

### 위협과 막는 장치

| 위협 | 막는 장치 |
|---|---|
| 끝난 실행에 대한 뒤늦은 제안으로 실행 · 권한 경계를 사후에 다시 엶 | 완료 트랜잭션 밖 호출 거절, 따로 부르는 제안 도구는 사람 글만 허용(D31 ①) |
| 에이전트가 자기 말만으로 사실 · 결정 · 약속을 팀 기억에 밀어 넣음 | 사람 글 1개 이상 필수, 종류 `fact` · `procedure` 한정, 대기 제안만 저장(사람 수락 필수), 자동 추출 불변(D31 ① · ②) |
| 다른 실행의 글 · 중간 글 · 도구 글을 결과 글로 속여 근거에 포함 | 완료 트랜잭션에서 서버가 생성한 끝난 결과 글 id를 직접 결속, 호출자 임의 지정 불가(D31 ②) |
| 제안 검증 실패로 작업 완료와 답 게시가 함께 롤백됨 | 완료 트랜잭션 내 실패 분리(savepoint 등)로 완료 · 결과 글 유지 + 닫힌 거절 코드 반환(D31 ③) |
| 결과 글 삭제 · 수정 뒤에도 제안이 수락되거나 항목이 남음 | 수락 시 공용 검증으로 결과 글 생존 · 미수정 · 열람 권한 재확인, 삭제 연쇄 동일 적용(D31 ④) |
| 바깥 연결의 팀원이 부른 일에서 완료 선택 인자로 기억 쓰기 경계 우회 | `invokerRelation = teammate` handle은 선택 인자 거절(제안 0건 · 감사 1줄 · 완료 성립), 새 scope 없음(D31 ⑤) |

### 수용 기준 (구현 칸이 숫자로 잴 것)

음성 표본마다 짝이 되는 양성 표본을 두고, 해당 검사를 뺐을 때 음성 표본이 실제로 실패(RED)하는 것을 함께 확인한다.

| 검증 항목 | 음성 대조(막혀야 함) | 양성 대조(열려야 함) |
|---|---|---|
| 거래 경계 | 완료 트랜잭션 밖 호출 · 끝난 실행 호출 · 따로 부르는 제안 도구에 에이전트 글 근거 넣기 모두 거절 | `succeeded` 완료 트랜잭션 안에서 결과 글과 함께 제안 저장 성공; 따로 부르는 제안 도구는 사람 글만으로 성공 |
| 근거 · 종류 | 사람 글 없이 결과 글만 제출 거절; `decision` · `commitment` · `preference` 거절; 다른 실행 글 · 중간 글 · 실패 실행 · 결과 글 없는 완료 거절 | 사람 글 1개 이상 + 바로 그 실행이 그 자리에 올린 끝난 결과 글 1개 + `fact` 또는 `procedure` 성공 |
| 실패 분리 · 코드 | 잘못된 종류 · 사람 글 누락 · 시크릿 · 요율 한도 초과 시 제안 0건이지만 실행은 `succeeded`이고 결과 글은 게시되며 닫힌 거절 코드만 반환(원시 SQL 오류 · 본문 미노출). 멱등 재시도 시 중복 제안 0건 | 유효한 제안일 때 완료 · 결과 글 · 대기 제안 1건이 같은 트랜잭션에 함께 성립 |
| 공통 길 · 팀원 호출 | 바깥 연결 `invokerRelation = teammate` handle의 `oort_run_complete`에 제안 인자 포함 → 제안 0건 · 감사 1줄 · 닫힌 거절 코드 · 완료와 결과 글 성립(`TEAMMATE_JOB_TOOLS` 7개 불변). 서버 안 팀원 호출 완료 제안은 비멤버 주인이 보는 자리에 0건 | 내장 에이전트 완료 길과 바깥 연결 주인/팀 일감의 `oort_run_complete` 선택 인자가 같은 DB 관문으로 대기 제안 저장 |
| 수락 · 권한 (`R54`) | 게스트 · 근거(또는 결과 글) 미열람자 · 결과 글 삭제 또는 제안 뒤 수정 후 수락 거절 | 모든 근거(결과 글 포함)를 읽을 수 있는 활성 비게스트 수락 시 `origin = 'confirmed'` 항목 생성 |
| 표지의 범위 (편집 · 병합 · 초기화 닫힘) | 표지를 클라이언트가 세우려는 시도 · 결과 글 근거를 항목 편집 · 병합 · 초기화 뒤 항목 · 제안 경로에 넣기 · `run_id`가 끊긴(NULL) 제안 수락 · 다른 실행이 올린 글을 결과 글로 수락 모두 거절 | 완료 트랜잭션이 세운 표지의 제안을 수락 한 곳에서 그 `run_id`의 결과 글 하나로만 수락 성공 |
| 삭제 연쇄 · 정리 · 자동 추출 | 결과 글 삭제 직후 대기 제안 가림 · 수락 거절, 수락된 항목 즉시 가림 → 정리 잡 `retired_reason = source_deleted`; 자동 병합 · 기간 닫기 직접 적용 0건; 에이전트 결과 글만 있는 구간의 자동 추출 근거 0건 | 지우지 않은 이웃 항목은 그대로 유지; 중복 · 모순 시 정리 잡이 사람에게 제안만 생성 |

### 권한 표 · Agent Port와의 접점

- **권한 표 ([ADR-0229](0229-who-can-do-what.md) D2 `R54` 보충)**: 새 줄 · 새 칸 없음(98줄 · 686칸 그대로). 기존 `R54`(기억 수락 · 편집 · 잊기)의 허용 조건은 그대로이며, 완료와 함께 제안의 결과 글 근거도 수락 시 모든 근거가 보이는 활성 비게스트 조건과 공용 검증 대상에 포함된다. 권한 표 파일 `docs/api/permission-matrix.golden.json`의 `R54`를 함께 맞춘다.
- **Agent Port ([ADR-0162](0162-external-agent-reception-agent-port.md) 증보 포인터)**: `oort_run_complete`에 선택 인자 하나를 더한다. 기존 완료 도구의 요구(`agent:port:connect` + `agent:runs:callback` + 유효한 임대)를 그대로 쓰며 새 도구 · 새 scope는 없다. `invokerRelation = teammate` handle에서는 이 인자를 받지 않는다(제안 0건 · 감사 1줄 · 완료 성립).

### 기각한 대안

| 대안 | 까닭 |
|---|---|
| 끝난 실행에 대한 뒤늦은 제안 허용 | 이미 종결된 실행의 권한과 대화 경계를 사후에 다시 여는 셈이다. 완료 거래 안에서 한 번만 허용한다. |
| 사람 글 없이 결과 글만으로 제안 허용 | 사람의 말이나 요청 근거가 하나도 없는 에이전트 단독 주장이 팀 기억 후보로 올라간다. |
| 제안이 거절되면 실행 완료 전체를 거절(롤백) | 부가 제안 오류로 이미 끝난 작업의 결과 글과 완료 상태가 사라져 불필요한 재시도와 중복 답을 만든다. |
| 결정 · 약속 · 선호까지 결과 글 근거 제안에 허용 | 결정 · 약속 · 선호는 사람이 직접 말한 내용에서만 확정해야 한다(사실 · 절차로 한정). |

### 하지 않는 것

- DB 함수 · 내장 에이전트 완료 길 · `oort_run_complete` 선택 인자의 구현(후속 구현 칸).
- 에이전트 메모(스스로 적는 기억 — 별도 증보).
- 요약 워커 자동 추출에서 에이전트 글을 근거로 허용하기.
- 바깥 연결의 팀원이 부른 일에 완료 제안 인자 열기 · 새 Agent Port 도구 또는 scope 추가.

### 값의 출처

| 항목 | 출처 |
|---|---|
| 작업 결과 글을 조건 붙여 제안 근거로 인정 · 완료 거래 안 저장 · 사람 글 1개 이상 · `fact`/`procedure` 한정 · 수락/삭제 연쇄/자동 정리 규칙 · 팀원이 부른 바깥 일의 인자 미수신 | `[owner 결정 2026-12-14]` |
| 실패 분리 방식(완료 트랜잭션 내 제안만 되돌림) · 닫힌 거절 코드 범주(내부 오류/본문 미노출) · 완료 멱등 재시도 시 중복 제안 0건 · `oort_run_complete` 선택 인자 가칭(`memoryProposal`, 최종 키/코드는 구현 칸 계약에서 봉인) | `[기안이 정한 값]` |
