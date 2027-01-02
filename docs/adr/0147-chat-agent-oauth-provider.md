# ADR-0147: 채팅 에이전트 provider에 구독 OAuth 수용 — GPT OAuth 우선

- Status: **Accepted** (2026-08-02 성재 — "앤트로픽 키 안 쓰고 gpt oauth 사용" 지시 + 제안 승인 "ㄱㄱ". 기안 Fable)
- [ADR-0251](0251-consent-before-sending-to-ai-companies.md) (Accepted, #8177) · 구독과 일반 키가 같은 회사로 보내면 한 허락을 함께 써요.
- 증보: 2026-12-02 [실제 모델 호출 — 사람별 발급 키·사용 장부·답의 비용 표시](#model-key-accounting) (#6182, **Accepted** 2026-12-03)
- 증보: 2026-12-13 [응답을 잃은 예약을 불명 예약으로 옮기는 장부 함수 — 장부 워커 역할의 함수 넷 → 다섯](#model-key-ledger-unknown) (#7119, **Accepted** 2026-12-13 owner 승인)
- 증보: 2026-12-14 [청구 근거를 확인한 사람이 불명 시도를 한 번 닫는 장부 함수 — API 역할이 부르는 정의자 함수 하나](#model-key-ledger-unknown-close) (#7252, **Accepted** 2026-12-14 owner 승인)
- 증보: 2026-12-28 [모델을 고르지 않아도 그 회사의 진짜 이름이 나간다](#company-default-model) (#8097, **Accepted** 2026-12-28 owner 지시) — 9월 28일 증보의 「에이전트 자신의 모델 > 팀 행 `modelId` > `AGENT_MODEL`」에 아는 회사의 기본 모델을 더한다
- [ADR-0135 증보 2027-01-02](0135-provider-cascade-quota-probe.md#key-relay) (#8099, **Accepted**) — 설치의 팀 키를 한 목록으로 쓸 때 「기본 AI」 줄은 모델만 정하고, 보낼 키는 목록의 차례가 정해요
- [설치 팀 키 만료 확인](#team-key-expiry) · **Accepted** (2026-12-31, 독립 검수 반영 · #8591)
- 관련: ADR-0004(+증보 1 — provider_link 봉인 계약이 이 결정의 그릇), ADR-0144(코딩 에이전트=sandbox-internal login — **무변경 유지**), ADR-0113(커넥터 경계 — 참조), ADR-0146(provenance), B5.1(agent-worker)·B4.2(provider link REST)
- 증보: 2026-09-26 온보딩 2.0(ADR-0193 Q2) — 구독 OAuth 서버 금고를 확장하지 않는다. 팀 에이전트는 API 키가 기본이다. 파일 끝 「증보 2026-09-26 — 온보딩 2.0」 절
- 증보: 2026-10-19 Hermes가 보관하는 구독 OAuth 허용(#4071, owner 결정) — 2026-09-26 증보의 「구독 OAuth 서버 금고를 넓히지 않는다」는 **oort 금고 한정**으로 좁혀진다. 파일 끝 「증보 2026-10-19 — Hermes가 보관하는 구독 OAuth」 절
- 증보: 2026-09-27 Anthropic Messages wire(#2872) — 세 번째 wire와 봉인 박스 `anthropic-key` kind, `format` 필드, 오류의 키 제거 규칙. 파일 끝 「증보 2026-09-27 — Anthropic Messages wire」 절
- 증보: 2026-09-27 AI 계정(#2876) — 설정 화면에서도 `auth.json` 붙여넣기로 새 링크를 만들 수 없다. 「증보 2026-09-26」 절 끝 한 줄
- 증보: 2026-09-27 연결 확인(#2960) — `POST /v1/provider/link/test`가 봉인 크레이트를 거쳐 provider에 읽기 전용 GET 한 번을 보낸다. 결정 4의 「momo-server HTTP 0」을 좁힌다. 파일 끝 「증보 2026-09-27 — 연결 확인」 절
- 증보: 2026-09-28 기본 AI 운영자 행(#3009) — `GET/PUT /v1/provider/default-ai`와 새 테이블 `provider_default_ai`(migration 093), 그리고 연결 확인 응답의 `modelIds`. 연결 확인 증보의 「provider 문자열은 크레이트 밖으로 나가지 않는다」를 모델 id 한 가지만큼 좁힌다. 파일 끝 「증보 2026-09-28 — 기본 AI 운영자 행」 절
- 증보: 2026-09-28 키는 origin에 묶인다(#3040) — `PUT /v1/provider/link/chain`이 키 없이 hop의 origin을 바꾸면 409 `key_required_for_new_origin`. 파일 끝 「증보 2026-09-28 — 체인 키는 origin에 묶인다」 절
- 증보: 2026-09-29 에이전트 모델 출처(#3147) — `agent.model_source`(migration 098)와 payload `model_source`가 #3146의 「모델 이름 비교」 휴리스틱을 대체한다. 파일 끝 「증보 2026-09-29 — 에이전트 모델 출처」 절
- 증보: 2026-10-03 개인 API 키(#3396) — 조직이 한 사람에게 발급하는 소유자 있는 BYOK. 새 테이블 `personal_provider_link`와 `agent.uses_owner_key`(migration 117), 그 사람의 본인 전용 에이전트만 해석한다. 파일 끝 「증보 2026-10-03 — 개인 API 키」 절
- 증보: 2026-10-16 에이전트별 키 고정(#3873) — 에이전트 한 명을 체인 위치 또는 운영자 env 링크(Hermes)에 고정한다. 새 테이블 `agent_provider_pin`(migration 136). 팀 기본 AI와 같은 서버 Hermes가 한 인스턴스에서 함께 산다. 파일 끝 「증보 2026-10-16 — 에이전트별 키 고정」 절
- 발단: 티키타카 smoke의 provider 선택에서 성재가 API 키 대신 ChatGPT 구독 OAuth(Codex CLI 방식)를 지정.

## 결정
1. **provider_link 금고가 OAuth 토큰을 수용한다.** 기존 봉인 계약 그대로(`PROVIDER_LINK_MASTER_KEY` 암호화, api는 봉인만·worker가 job 시점 복호화, 평문 로그 0) — 들어가는 내용물이 "API 키"에서 "OAuth refresh token(+메타)"로 확장될 뿐. 신원은 **개인 구독 귀속**임을 링크 메타에 명시(누구의 계정인지).
2. **agent-worker에 OpenAI OAuth provider 구현** — Bearer access token 호출 + 만료 시 refresh 갱신(갱신된 토큰은 금고에 재봉인). 갱신 실패 = run 실패 + 사용자 가시 오류(재로그인 안내).
3. **토큰 획득은 운영자 로컬 OAuth**(Codex CLI `codex login` 산출물을 설정 화면의 provider link 폼으로 등록). oort가 OAuth 브라우저 플로우를 자체 중계하지 않는다(OpenAI가 3자 서버용 client를 제공하지 않음 — 플로우 소유는 사용자 로컬).
4. **경계 유지**: 코딩 에이전트(T3/workd)는 ADR-0144 경로(샌드박스 내 로그인) 불변. momo-server는 여전히 HTTP 0(불변식 #2) — OAuth 호출·갱신은 전부 agent-worker.

## 제약·정직한 한계 (성재 인지)
- **구독 OAuth는 개인 대화형 사용 전제** — 서버측 워크스페이스 봇 구동은 OpenAI 정책과 긴장, rate limit=개인 구독 한도. **내부 도그푸딩 한정 경로**로 명시하고, 제품 기본은 API 키(멀티테넌트·과금 명확). UI/문서에 "개인 계정 귀속·내부용" 라벨.
- 토큰 탈취 면적: 금고 봉인+worker 복호화 시점 최소화+로그 0(기존 계약). refresh token 회전 시 이전 토큰 무효화는 provider 동작을 따름.

## Consequences
- (+) API 크레딧 없이 구독으로 티키타카 도그푸딩 즉시 가능. 봉인 계약 재사용이라 신규 보안 표면 최소.
- (−) 개인 귀속·정책 긴장(내부 한정으로 완화)·refresh 회전 관리 복잡성.

## 이행
- **B5.4 랜딩(PR #948)**: 봉인 envelope(oauth-openai)·refresh→재봉인·mock conformance. **실측 각주: ChatGPT OAuth 토큰은 `/chat/completions`가 아니라 Responses API(`chatgpt.com/backend-api/codex/responses`)를 요구** — 어댑터는 B5.4b로 이행(결정 2의 필수 수단, 별도 방향 변경 아님). Swift AgentWorker는 이 envelope 미인지 — 이행기 혼용 금지.
- B5.4: provider_link kind 확장(oauth-openai)·agent-worker OpenAI provider(+refresh 재봉인)·설정 폼 필드(있는 표면 최소 확장)·conformance(mock OAuth 서버로 만료→갱신→재봉인 red).

---

## 증보 2026-09-26 — 온보딩 2.0: 구독 OAuth 서버 금고를 넓히지 않는다

- Status: **Accepted** (2026-09-26 성재 결재). 온보딩 2.0 제안서 Q2의 권장안이다. 결재 인용과 전체 결정은 ADR-0193에 있다.
- 기안: Opus 5.5 worker(#2805)

- **확장하지 않는다.** provider_link 금고에 구독 OAuth kind를 새로 더하지 않는다. Claude(Pro·Max) 구독 토큰은 어떤 경로로도 금고에 넣지 않는다. **[정정됨 2026-10-19: 이 금지는 oort 금고 한정이다. Hermes가 자기 볼륨에 보관하는 경로는 막지 않는다 — 파일 끝 증보]** Anthropic 법무 문서가 제3자의 claude.ai 자격·세션 토큰 수집·저장·중개를 금지한다(https://code.claude.com/docs/en/legal-and-compliance). ChatGPT 구독도 셀프호스트 서버가 여러 사람 대신 호출하면 OpenAI의 계정 공유 금지와 부딪힌다. ADR-0191 옵션 B 기각과 같은 이유다.
- **기존 `oauth-openai` 경로는 그대로 「내부 도그푸딩 한정」이다.** 라벨을 유지하고, 온보딩 「AI 연결」 화면에 노출하지 않는다. 새 워크스페이스에 권하지 않는다.
- **팀이 함께 부르는 에이전트는 API 키(BYOK)가 기본이다.** 이 ADR 본문의 「제품 기본은 API 키」를 온보딩까지 넓힌다. 온보딩 「AI 연결」 목록의 「API 키로 팀 에이전트」 줄은 설정 › AI 연결 폼(provider_link, API 키 kind)으로 간다.
- **[정정됨 2026-10-19: 아래 「개인 경로로만」은 oort 서버가 구동·중개하는 경로에 대한 말이다. Hermes가 자기 구독으로 인증하는 경로는 파일 끝 증보가 허용한다.]**
- **구독은 개인 경로로만 쓴다.** 소유자 한 사람이 자기 맥의 공식 CLI에 로그인하고, 그 에이전트는 소유자만 부른다(ADR-0193 D2·D4). 서버는 구독 토큰을 보지 않는다.
- **(2026-09-27 증보, #2876, 성재 「전부 권장대로」 AI 계정 Q3)** 온보딩뿐 아니라 **설정 › AI 연결에서도 `auth.json` 붙여넣기(`oauth-openai`)로 새 링크를 만들 수 없다.** 기존 링크는 읽기 전용 줄 「내부용 연결 · 새로 만들 수 없음」으로 남고 끊기만 할 수 있다.

---

## 증보 2026-09-27 — Anthropic Messages wire와 `anthropic-key` kind

- Status: **Accepted** — 성재 결재 2026-09-27 「전부 권장대로」(RCA 후속 1·2 진행: Anthropic 키 지원·SSRF 수리 포함, 이슈 #2872·#2852).
- 기안: Opus 5.5 worker(#2895). 구현: PR #2888(#2872). 프리셋 목록과 egress 가드는 ADR-0004 증보 5다.
- 근거: 이 ADR의 증보 2026-09-26(팀 에이전트는 BYOK가 기본)과 ADR-0193 (c). Claude를 팀 에이전트로 쓰려면 구독이 아니라 Claude 콘솔 API 키로 Messages API를 불러야 한다.

### D1. 봉투 kind가 wire를 고른다 — 세 번째 wire
지금까지 봉투 kind는 두 wire를 골랐다(API 키 bearer → chat/completions, `oauth-openai` → Responses). 여기에 세 번째를 더한다.

| 봉투 kind | wire | 요청 |
|---|---|---|
| (레거시 bearer) | chat/completions | `POST {base}/chat/completions`, `Authorization: Bearer` |
| `oauth-openai` | Responses | 본문 이행 절 그대로 |
| `anthropic-key` | Anthropic Messages | `POST {base}/messages` 스트리밍, `x-api-key` + `anthropic-version: 2023-06-01`, Authorization 없음 |

- wire 선택은 worker가 복호화한 봉투의 kind로만 한다. base URL이나 호스트 이름으로 추측하지 않는다.
- Messages 변환(system을 최상위로, 연속 역할 병합, 첫 turn user, `max_tokens` 기본값, 도구 정의·`tool_use` 변환, usage 매핑, 재시도 분류)은 구현 세부이며 이 ADR이 고정하지 않는다.

### D2. `anthropic-key` 봉투 — migration 없음
- 키는 기존 AES-GCM 봉인 박스(`PROVIDER_LINK_MASTER_KEY`) 안에 `{"kind":"anthropic-key","api_key":…}` 봉투로 저장한다. 테이블·컬럼 변경은 없다. 레거시 bearer 행은 바이트 그대로 둔다.
- 봉인 계약은 본문 결정 1 그대로다: api는 봉인만, worker가 job 시점에 복호화, 평문은 로그·audit·응답에 없다. 조회 응답은 `credentialKind: "anthropic-key"`만 드러낸다.
- 이 kind는 API 키다. 이 ADR 증보 2026-09-26의 「구독 OAuth kind를 새로 더하지 않는다」와 충돌하지 않는다. Claude 구독 토큰은 여전히 어떤 kind로도 넣지 않는다(oort 금고 기준, 2026-10-19 증보로 Hermes 볼륨 보관은 별개).

### D3. `format` 필드
- `PUT /v1/provider/link` 본문의 `format`은 `"openai" | "anthropic"`이다. 생략하면 `openai`이고 기존 요청과 바이트가 같다. 모르는 값은 400, `anthropic`과 `oauth`를 함께 보내면 400이다.
- 응답은 `format`과 `presets`(ADR-0004 증보 5 D5)를 싣는다.
- `PUT …/chain`의 hop은 지금 bearer만 받는다. 체인에 Anthropic을 여는 것은 후속이며, 연다면 같은 `format` 규칙을 따른다.

### D4. 오류에서 키를 지운다
- provider가 오류 본문에 받은 키를 되돌려 보내도 키가 새지 않아야 한다. router는 **모든 wire**의 `complete`·`complete_streaming` 오류 문자열에서 그 endpoint의 키를 `<redacted>`로 바꾼 뒤 돌려준다. 기존 `redact_secrets`와 함께 두 겹이다.
- `LinkCredential`과 `ProviderEndpoint`의 `Debug` 출력은 키를 싣지 않는다.
- 새 wire나 새 kind를 더할 때 이 두 규칙이 수용기준이다. 증명은 「provider가 키를 되돌려 보내는 mock에서 message·outbox·agent_run·usage_ledger·audit_log·평문 컬럼·TRACE 로그에 키 0회」 형태로 한다(PR #2888 `anth_3`).

### Consequences
- (+) Claude를 팀 에이전트로 BYOK 연결할 수 있다. 봉인 계약과 egress 가드를 그대로 재사용하므로 새 보안 표면이 작다.
- (+) 오류 경로의 키 제거가 wire 공통 규칙이 된다.
- (−) wire가 셋이 되어 변환 유지 부담이 는다. 실제 api.anthropic.com 왕복과 구조화 `tool_result` 짝짓기는 runtime-unverified다(PR #2888 「알려진 한계」).

---

## 증보 2026-09-27 — 연결 확인: api가 provider에 확인 호출 한 번을 보낸다

- Status: **Accepted** — 성재 결재 2026-09-27 「전부 권장대로」(AI 계정 Q5: 사용량은 공식 출처만, BYOK는 확인 호출 헤더, admin 키 금지). 이슈 #2960.
- 기안·구현: Opus 5.5 worker(#2960).
- **결정.** 운영자가 「연결 확인」을 누를 때만, `momo-server`가 켜져 있고 외부이고 쓸 수 있는 hop마다 **읽기 전용 GET 한 번**을 보낸다. 봉투 kind로 헤더를 고른다: bearer는 `GET {base}/models` + `Authorization: Bearer`, `anthropic-key`는 `GET {base}/models` + `x-api-key`·`anthropic-version`. `openrouter.ai`는 `/models`가 인증 없이 열려 있어 틀린 키도 성공으로 보이므로 `GET {base}/key`를 부른다(Q5가 이름 붙인 잔액 출처). completion은 보내지 않는다. 링크에 모델 id가 없어 「1토큰」 호출은 모델을 지어내야 하기 때문이다. 레거시 `oauth-openai` 머리 hop은 부르지 않고 `probe_not_run`으로 남긴다(토큰 갱신은 worker 몫이고 새로 만들 수 없는 kind다).
- **결정 4를 좁힌다.** `momo-server`는 여전히 `reqwest`를 링크하지 않는다. 호출은 봉인 크레이트 `momo-provider-probe`만 한다. API는 `ProviderProbe::probe(&ProbeTarget)` 하나다(ADR-0149 `momo-ephemeral`, ADR-0170 `momo-unfurl`과 같은 모양). 모든 호출은 ADR-0004 증보 5의 egress 가드를 거친다: 같은 `EgressPolicy`, 연결 시점 resolver, redirect 없음, 프록시 없음. 정책 입력은 worker·쓰기 게이트와 같다. strict 환경(`MOMO_ENV=staging` 등)에서도 ADR-0004 증보(2026-09-08)대로 운영자 opt-in이 유효하다. 사전 DNS 조회도 hop당 시간 상한(10초) 안에 있고, 넘으면 `unreachable`이다.
- **ADR-0135 D2-B와 충돌하지 않는다.** D2-B가 기각한 것은 새 자격이 서버로 들어오는 조회다. 이 호출은 이미 서버 봉인 금고에 있는 키(ADR-0004 증보 1)를 쓰고, 새 자격을 받지 않는다. 구독 잔여량은 계속 D2 경로(숫자 ingest)다. 이 확인 호출은 그 호출 자체의 응답 헤더에 있는 숫자만 보여 준다.
- **결과.** hop마다 다섯 분류(`ok`·`rejected`(401·403)·`unreachable`(DNS·연결·시간 초과·egress 거부)·`rate_limited`(429)·`unknown`(그 밖의 상태, 문서와 다른 2xx 본문))와 기존 reason 어휘(`provider_auth_failed`·`provider_unreachable`·`provider_rate_limited`·`provider_status_NNN`, 새로 `provider_egress_denied`·`provider_invalid_response`)를 낸다. 숫자는 provider가 밝힌 것만 싣는다: 모델 목록 길이(페이지가 나뉘면 싣지 않음), `x-ratelimit-*`·`anthropic-ratelimit-*`·`retry-after` 헤더, OpenRouter `/key`의 `limit`·`limit_remaining`·`usage`. 응답 본문·헤더 문자열·전송 오류 문자열은 크레이트 밖으로 나가지 않는다. 그래서 provider가 오류에 키를 되돌려 보내도 응답·로그·audit에 실리지 않는다.
- **빈도 제한.** 운영자 멤버십(member, 워크스페이스별)마다 1분에 6회(넘으면 429 + `Retry-After`). 링크(위치·base URL·키 digest)마다 20초 안의 재확인은 직전 결과를 `cached: true`로 돌려주고 다시 부르지 않는다. 키나 URL을 바꾸면 새 링크다. 웹 패널은 버튼을 누를 때만 부른다(`AiLinkSection.tsx` `check.mutate()`).
- **검증 한계.** OpenAI·Anthropic·xAI·OpenRouter 모양 mock으로만 시험했다. 실제 provider 왕복은 runtime-unverified다.

## 증보 2026-09-28 — 기본 AI 운영자 행과 연결 확인의 모델 id

- Status: **Accepted**. 결재 인용: AI 계정 Q1~Q7 「전부 권장대로」(성재 2026-09-27)와 planner 편성 #3009. 제안서 §4.2는 「기본 AI」 표의 팀 행을 운영자만 바꾸는 서버 설정으로 두었다. §4.5 불변식 2는 팀 에이전트의 자격 해석이 provider_link 체인만 본다고 정했다. §4.2는 모델 선택지로 그 자격이 실제로 부를 수 있는 모델만 보이라고 했다. 이 증보는 그 세 문장을 서버 계약으로 적는다.
- 기안·구현: Opus 5.5 worker(#3009). PR #3007(#2881 AA-8)의 이탈표 「팀 줄의 서버 저장」「자격별 모델 목록」을 닫는다.
- **D1. `GET/PUT /v1/provider/default-ai`.**
  - 게이트는 `/v1/provider/link`와 같은 MOMO-583 운영자 게이트다(두 동사 모두). 운영자가 아니면 403이고 값을 받지 못한다. 웹 표의 운영자 판정과 같은 답이다.
  - 행은 `teamAgent`(팀 에이전트 대답)와 `summary`(채널 요약·첫 인사) 둘이다. 한 행은 **링크 참조와 모델 id뿐**이다.
    - 링크 참조는 cascade 위치다. 0은 `provider_link` 또는 env, 1 이상은 체인 hop이다. 여기에 그 위치가 고를 때 가졌던 가린 endpoint label을 함께 둔다.
    - 모델 id는 `null`이면 링크의 기본값이다.
  - 키·봉투·경로·토큰 칸은 없다. 그래서 이 표면은 master key를 쓰지 않는다.
  - `PUT …/chain`은 hop을 지우고 다시 넣는다. 그래서 위치는 안정된 id가 아니다. 읽을 때 지금 label과 다르면 `linkResolved: false`로 알리고, 조용히 따라가지 않는다.
  - 2026-12-28(#8097): 고르지 않은 행은 `null`이 아니라 실제로 쓰는 것을 담고 `isDefault: true`를 붙인다. `null`은 쓸 수 있는 팀 키가 없다는 뜻이다([ADR-0196 증보 2026-12-28](0196-team-memory-v2.md#summary-default-ai)).
- **D2. 팀 행은 개인 구독을 이름할 수 없다.**
  - `source`는 `team_link`만 받는다. 라우트가 400으로 거부하고, 테이블 CHECK(`credential_source = 'team_link'`)가 다시 거부한다.
  - body는 닫혀 있다(`deny_unknown_fields`). 그래서 프로필 경로나 토큰 필드가 끼어들 수 없다.
  - 가드레일 행은 `off`만 받는다. 판정기 ADR이 Accepted되기 전까지다(Q6).
- **D3. 쓰기는 행 단위 patch다.**
  - 생략한 행은 유지하고, `null`은 지우고, 객체는 교체한다.
  - 행이 바뀔 때마다 `provider_default_ai.updated` audit를 남긴다. 페이로드는 위치·label·모델 id뿐이다.
  - 모델 id는 서버 정화기(`sanitized_model_id`: 1~64바이트, `[A-Za-z0-9._:/@+-]`, 영숫자 시작)를 통과해야 한다. live 확인 목록과 대조하지는 않는다. 확인 호출은 빈도 제한과 캐시가 걸린 경로라서, 목록으로 거르는 일은 클라이언트가 확인 응답의 `modelIds`로 한다.
- **D4. 저장소.**
  - migration `093_provider_default_ai`. `provider_link`처럼 instance-global이다(`workspace_id` 없음). RLS ENABLE+FORCE이고 `app.provider_link_admin` GUC 정책을 쓴다. 테넌트 트랜잭션은 0행을 본다.
  - BYPASSRLS worker 역할은 설계상 읽을 수 있다(039와 같다).
  - schema_v0.sql은 건드리지 않는다. 모든 문장이 가드되어 있어 다시 적용해도 무해하다.
- **D5. 연결 확인의 `modelIds`.** 연결 확인 증보의 「본문 문자열은 나가지 않는다」의 유일한 예외다. `/models` 2xx 본문의 `data[].id`만 싣는다.
  - 문자열 id만 받고, D3의 정화기를 거친다. 중복은 하나로 합치고, 최대 100개다.
  - **제시한 키의 8바이트 조각을 담은 id는 버린다.** 목록에 키가 통째로 또는 큰 조각으로 실수로 섞여 되돌아오는 경우를 막는 심층 방어다. 보장은 아니다. 그 endpoint는 이미 요청 헤더로 키를 받았다. 일부러 대소문자를 바꾸거나 8바이트보다 작게 쪼개면 통과한다.
  - 클라이언트는 모델 id를 텍스트로만 그린다. `href`나 URL에 넣지 않는다(허용 문자에 `:`와 `/`가 있다).
  - 페이지가 나뉜 목록(`has_more`)이나 상한을 넘은 목록은 `modelIdsTruncated: true`다.
  - OpenRouter `/key` 확인은 키별 목록이 없어서 `modelIds`를 싣지 않는다. 공개 `/models`는 여전히 부르지 않는다.
- **워커 연결(#3041, 2026-09-29).** agent-worker가 매 턴 이 행을 읽는다.
  - 우선순위는 **에이전트 자신의 모델 > 팀 행 `modelId` > `AGENT_MODEL`**이다. `agent.model`은 `NOT NULL`이라 payload는 늘 모델을 싣는다. 그래서 「에이전트 자체 모델이 없다」는 payload 모델이 비었거나 인스턴스 기본(`AGENT_MODEL`)과 같은 경우다(씨앗 에이전트, 자리표시자로 만든 에이전트). 그 밖의 모델은 에이전트의 것이라 행을 읽지도 않는다. 인스턴스 기본과 같은 모델을 일부러 고른 에이전트는 구분할 수 없어 행을 따른다(이탈로 기록).
  - 역할은 첫 인사(웰컴 opener) 잡이면 `summary`, 그 밖의 대답이면 `teamAgent`다. 채널 요약을 만드는 워커 경로는 아직 없다. 생기면 `summary` 행을 읽는다. → 2026-12-28(#8097): 요약 워커가 생겼고(#3162), `summary` 행이 없으면 첫 인사도 채널 요약도 `teamAgent` 행을 따른다. 그것도 없으면 머리 링크와 `AGENT_MODEL`이다([ADR-0196 증보 2026-12-28](0196-team-memory-v2.md#summary-default-ai)). 아는 회사의 주소에서는 자리 이름 대신 그 회사의 기본 모델이 나간다([증보 2026-12-28](#company-default-model)).
  - 행의 링크 위치가 **지금도 저장 당시 label을 보일 때만** 쓴다. 위치 0은 이 턴이 푼 머리 링크, 1 이상은 `provider_link_chain` hop이다(hop은 그 hop의 URL·키로 부른다). `modelId`가 `null`이면 턴의 모델을 그대로 둔다.
  - label이 다르거나 위치가 없거나 hop이 꺼졌거나 키가 열리지 않으면 **모델을 부르지 않는다.** 다른 링크·다른 모델로 넘어가지 않는다. 실행은 `failed`(`error.code: default_ai_unresolved`)로 닫고, 채널에는 #2871 시스템 줄(`props.reason: default_ai_unresolved`, 문 「AI 연결 열기」)을 남기고, 운영자용 audit `provider_default_ai.unresolved`에 역할·위치·저장 label·현재 label(모두 가린 값)만 싣는다.
  - 행을 읽지 못하면(DB 오류) 추측하지 않고 재시도한다.
- **범위 밖(후속).**
  - 웹 표 AA-8이 이 API로 저장하는 것과 「저장됐지만 아직 적용 전」 문구 제거는 uxui 후속이다.
- **검증.**
  - 격리 PG 시험(`provider_probe_conformance_pg.rs`): 비운영자 403, 개인 source의 라우트 400과 CHECK 거부, 행 patch, 체인 이동 감지, audit에 키 없음, 테넌트 트랜잭션 0행·쓰기 거부, 키를 조각내 되돌리는 mock에서 `modelIds`에 조각 없음.
  - 사보타주로 가드마다 빨강을 확인했다. 실제 provider 왕복은 runtime-unverified다.

## 증보 2026-09-28 — 체인 키는 origin에 묶인다

- Status: **Accepted**. 결재 인용: 보안 결함 수리 — planner 편성 #3040, PR #3039 보안 검수 발견(diff 밖 기존 High).
- 기안·구현: Opus 5.5 worker(#3040).
- **결함.** `PUT /v1/provider/link/chain`은 bearer를 생략한 hop에 같은 위치의 저장 키를 그대로 붙였다. base URL은 무엇이든 받았다. 그래서 운영자 B가 운영자 A의 hop을 자기 host로 돌리고 「연결 확인」을 누르면 A의 키가 B의 host로 갔다. egress 가드는 공개 host를 막지 않는다. 두 hop의 URL을 서로 바꾸는 재배치도 같은 결과였다.
- **D1. 저장 키는 origin에 묶인다.** origin은 `scheme://host:port`다. 기본 포트는 적어서 비교한다(`https` 443, `http` 80). 그래서 `https://a.example`과 `https://a.example:443`은 같은 origin이다. scheme·host는 쓰기 게이트가 이미 소문자로 정규화한다. 해석되지 않는 URL은 다른 origin으로 본다. 구현은 `momo_settings::url_origin`·`same_origin`이다.
- **D2. 키 없이 origin을 바꾸면 409다.** 요청 hop에 bearer가 없고, 그 위치의 저장 hop이 다른 origin이면 `409` + `error.code: key_required_for_new_origin`(ADR-0188 R0)이다. 트랜잭션은 첫 쓰기 전에 끝나므로 아무것도 바뀌지 않는다. 메시지에는 위치와 가린 endpoint label만 싣는다. 키는 싣지 않는다.
  - **폐기 대신 409를 고른 근거.** migration 042의 `bearer_ciphertext`는 `NOT NULL`이고 길이 0을 CHECK로 막는다. 「키 없는 hop」은 새 migration 없이 표현할 수 없다. 조용히 폐기하면 hop 행이 사라지거나 cascade가 짧아진다. 운영자는 저장 성공으로 읽는다. 409는 스키마를 바꾸지 않고 의도를 되묻는다.
  - 새 위치에 bearer가 없으면 예전 그대로 `400 bearer is required for new chain position N`이다(웹 초안 모델이 이 문장을 안다).
- **D3. 같은 origin 안의 변경은 키를 유지한다.** 경로 변경(`/v1` → `/v2`), `mode`, `enabled`는 저장 키를 유지한다. provider 키가 발급되는 신뢰 경계가 서버(origin)이기 때문이다. 정직한 한계: 한 origin 아래 경로로 테넌트를 나누는 게이트웨이라면 경로 변경이 다른 테넌트로 갈 수 있다. 그런 hop은 경로를 바꿀 때 키를 다시 넣는다(운영 안내). 서버는 막지 않는다.
- **D4. 머리 hop과 `format`.** 위치 0(`PUT /v1/provider/link`)은 이미 매번 새 키를 요구한다(`bearer must not be empty`). 그래서 base URL이나 `format`을 바꿀 때 저장 키가 따라가는 경로가 없다. 체인 hop에는 `format` 필드가 없다. 체인 hop은 한 종류(bearer)뿐이다. 수용기준의 「format이 바뀌면」은 이 두 사실로 닫힌다.
- **D5. audit.** 성공한 체인 PUT의 `provider_link_chain.updated`에 `origin_changed: [{position, from, to}]`를 싣는다. `from`·`to`는 가린 endpoint label이다. origin이 바뀐 hop만 담는다. 그런 hop은 새 키를 받은 hop뿐이다. 거부된 PUT(409·400)은 아무것도 쓰지 않으므로 audit 행도 없다.
- **worker 대답 경로.** 지금 agent-worker는 `provider_link`(위치 0)만 읽는다(`resolve_transport` → `read_link`). 체인 hop은 읽지 않는다. 그래서 오늘 이 결함은 「연결 확인」으로만 드러났다. 기본 AI 행(#3009 D1)이 위치 1 이상을 가리킬 수 있어서, worker가 체인을 읽게 되면 같은 유출이 대답 경로로 옮겨 간다. 수리는 쓰기 시점에 있으므로 그 경로도 함께 막는다. 머리 행의 다른 쓰기는 worker의 `reseal_link_credential` 하나다. 이 함수는 봉투만 바꾸고 `base_url`은 바꾸지 않는다.
- **검증.** 격리 PG 시험 `provider_probe_conformance_pg.rs::a_kept_chain_key_is_never_sent_to_a_new_origin`. 운영자 A·B 두 명, 두 origin의 기록 mock을 쓴다. 바꿔치기와 재배치 뒤 연결 확인에서 B의 mock이 A의 키를 0회 받는다. 수리 전 이 시험은 빨갛다. 같은 origin 경로 변경은 키를 유지하고, 새 키와 함께 origin을 바꾸면 audit에 label만 남는다. 사보타주 기록은 PR 본문에 있다.
- **범위 밖(후속).** 웹 설정의 체인 초안은 저장 hop의 URL을 바꿔도 키를 요구하지 않고, 409를 일반 오류 문장으로 보인다. uxui 후속 이슈로 다룬다.

## 증보 2026-09-29 — 에이전트 모델 출처

- Status: **Accepted**. 결재 인용: planner 편성 #3147(#3146 후속, 「서버 payload에 모델 출처를 실어 휴리스틱 대체」).
- 기안·구현: Sonnet 5.5 worker(#3147, 엔진).
- **문제.** `agent.model`은 `NOT NULL`이라 「고른 모델」과 「고르지 않아 채운 자리표시자」를 이름만으로 구분할 수 없다. #3146은 payload 모델이 비었거나 `AGENT_MODEL`과 같으면 팀 행을 적용했다. 인스턴스 기본과 같은 이름을 일부러 고른 에이전트가 행을 따랐고, 자리표시자를 다른 이름으로 저장한 에이전트는 행에 닿지 못했다.
- **D1. 출처는 사실로 저장한다.** `agent.model_source text NOT NULL DEFAULT 'agent' CHECK IN ('agent','instance_default')`(migration 098). `agent`: `model`이 에이전트의 선택이다. 팀 행은 적용하지 않는다. `instance_default`: 인스턴스 기본을 따른다. 팀 행을 적용하고, `model`은 행이 모델을 지정하지 않을 때 쓰는 대체값이다. `model`은 계속 `NOT NULL`이다(이름을 읽는 모든 경로가 그대로다).
- **D2. 백필(1회).** 자리표시자 `hermes-agent`(002/006 씨앗, worker `AGENT_MODEL` 기본값)를 저장한 행은 `instance_default`, 나머지는 `agent`다. #3146 휴리스틱을 기본 설정의 인스턴스에서 그대로 옮긴 결과다. `AGENT_MODEL`을 바꿔 운영하는 인스턴스는 프로필 PUT의 `modelSource`로 다시 표시한다. 백필은 컬럼을 추가하는 실행에서만 돈다(재실행이 운영자의 선택을 덮지 않는다).
- **D3. API.** 생성 `POST …/agents`의 `modelSource`(생략=`agent`), 수정 `PUT …/agents/{agent}/profile`의 `modelSource`(생략=변경 없음). 어휘 밖은 400. 프로필 응답에 `modelSource`. audit `agent.created`·`agent.profile.*`에 값을 싣는다.
- **D4. payload는 해석된 출처를 싣는다.** 모든 `agent_job` payload(멘션·웰컴·승인 재개·work run)에 `model_source`. 요청의 `routing.model`이나 적용된 `modelPref`는 에이전트가 `instance_default`여도 `agent`다(호출자가 고른 모델을 팀 행이 덮지 않는다). 아무것도 고르지 않은 채 기본 모델이 도는 경우만 컬럼 값을 그대로 싣는다.
- **D5. worker 판정.** `model_source == "instance_default"`일 때만 행을 읽는다. 키가 없으면(이 증보 이전에 넣은 잡) `agent`로 본다. 이름 비교 휴리스틱은 남기지 않는다. 링크 label 대조·정직한 실패(#3041)는 그대로다.
- **범위 밖.** 채널 요약을 만드는 워커 경로(`summary` 행)는 기억 기능 계획과 함께 결정한다. 웹 설정 UI(에이전트 모델 선택에 「인스턴스 기본 따르기」, 「아직 적용 전」 문구 제거)는 uxui 후속이다.
- **검증.** 격리 PG: `default_ai_conformance_pg::the_model_source_decides_not_the_models_name`(같은 이름이어도 출처로 구분), `mention_routing_conformance_pg::m3147_1`(생성·수정·payload), `m3147_2`(098 백필). 사보타주 기록은 PR 본문.

## 증보 2026-10-03 — 개인 API 키

- Status: **Accepted**. 결재 인용: 성재 2026-10-03 AskUserQuestion ③ 「조직이 개인에게 주는 『개인 API 키』(소유자 있는 BYOK) 신설」. 원문: 「조직 레벨에서는 에이전트를 통한 소통이나 BYOK로 조직의 오케스트레이터… 내 개인적인 호출·작업 요청·터미널 개발 요청은 내 개인 OAuth나 조직에서 받은 BYOK로 내 개인 에이전트…」. 약관 근거는 로컬 조사 `claudedocs/diag-ai-connect-2026-10-03/policy-architecture.md` §2 B·§4.1(Anthropic 상업 약관의 「customer's own authorized users」, 키 소유·과금 주체는 조직, 키 1개를 여러 사람이 돌려 쓰지 않기).
- 기안·구현: Sonnet 5.5 worker(#3396, 엔진).
- **무엇이 새로운가.** 팀 키(`provider_link`·`provider_link_chain`)는 인스턴스 전역이고 팀이 함께 부르는 에이전트가 쓴다. 이 증보는 둘째 층이다. 워크스페이스 안의 한 사람에게 발급된 API 키이고, 그 사람의 `owner_only` 에이전트만 쓴다. 구독 OAuth를 서버가 쥐지 않는다는 위 증보 2026-09-26의 결정은 그대로다. 개인 키는 API 키다.
- **D1. 그릇.** `personal_provider_link`(migration 117): `workspace_id`, `owner_member_id`(같은 워크스페이스의 사람만, 트리거), `format`(`openai`|`anthropic`), `base_url`, 봉인된 키(`bearer_ciphertext`, 팀 키와 같은 AES-GCM·`PROVIDER_LINK_MASTER_KEY`), `key_fingerprint`, `label`, 발급자, 회수 시각·회수자. RLS FORCE + `ws_isolation`이다. `app.provider_link_admin` GUC는 일반 멤버 tx에 켜지 않는다. 키 평문 컬럼은 없다. 소유자·키·origin은 갱신할 수 없고(트리거), 회수는 되돌릴 수 없다.
- **D2. 발급 정책: 운영자 발급만.** 워크스페이스 owner/admin이 `POST /v1/workspaces/{ws}/personal-keys`로 한 사람에게 준다. 멤버가 자기 키를 직접 넣는 경로는 **없다**. 「정책이 허용하면 멤버도 추가」는 별도 결정(별도 설정 스위치)이고 이 증보가 열지 않는다. 회수는 관리자 또는 키의 소유자다. 목록은 관리자 전체, 멤버는 `GET …/personal-keys/mine`(본인 것만; 소유자 필터가 호출자 id라 매개변수가 아니다).
- **D3. 해석 규칙: 에이전트를 통해서만.** 워커는 에이전트 행에서 시작한다: `invocation_scope = 'owner_only'`이고 `uses_owner_key`이며, 키는 그 에이전트의 `owner_human_id`가 소유한 활성(회수 안 됨) 행이고 소유자는 아직 활성 사람이다(`read_owner_key_for_agent`). 질문한 사람으로 키를 찾지 않는다. 별도 문(`AgentWorker::resolve_owner_key_transport`)이고 팀의 `resolve_transport`는 이 표를 모른다(구조 시험이 그 함수 안의 단어를 막는다). 캐시가 없어 회수는 다음 턴에 효력이 있다.
- **D4. 폴백 없음.** 키가 없거나(발급 전·소유자 퇴장) 회수됐거나 열 수 없거나 API 키가 아니면(구독 OAuth 봉투 포함) 그 턴은 답하지 않는다. 팀 env 키, 팀 `provider_link`, 체인 hop, 「기본 AI」 행 중 아무것도 대신 쓰지 않는다(ADR-0135 D1, #2897·PR #2940과 같은 규칙). 사용자에게는 에이전트 이름의 한 줄(`personal_key_unavailable`), 감사 `agent.personal_key.unavailable`(고정 사유 라벨만). 그 턴은 팀의 「기본 AI」 행도 계산하지 않는다(과금 혼동).
- **D5. 키 1개 = 한 사람.** 키 지문은 마스터 키로 만든 HMAC-SHA256이다(봉투는 nonce가 달라 비교할 수 없고, 마스터 키 없이는 지문으로 키를 대입해 볼 수 없다). **활성 행끼리 인스턴스 전역으로 UNIQUE**라 같은 키를 두 번(같은 사람·다른 사람·다른 워크스페이스) 발급하면 `409 personal_key_already_attached`다. 사람당 활성 키는 하나(`409 personal_key_owner_has_active_key`). 교체는 회수 뒤 재발급이고, 회수된 행의 지문은 재발급을 막지 않는다. 한계: 지문은 DB 안에서만 비교되고 응답·감사에 나오지 않는다. 키는 출력 가능한 ASCII만 받아 같은 키의 다른 표기(제로폭 문자 등)를 막는다. UNIQUE가 인스턴스 전역이라 다른 워크스페이스의 운영자가 후보 키를 제출하면 409로 「어딘가에서 쓰이는 키」임을 알 수 있다(키를 알아야 하므로 노출은 작다). 마스터 키를 회전하면 지문이 모두 바뀌므로 회전 절차에서 활성 행을 다시 봉인할 때 다시 지문을 찍는다.
- **D6. 도달 불가의 경계.**
  - 팀 에이전트와 다른 사람의 에이전트는 구조적으로 닿지 못한다: 키는 에이전트의 `owner_human_id`로만 열리고, 그 컬럼과 `uses_owner_key`는 `owner_only` 행에서 한 방향이다(트리거 확장). 호출 문은 기존 `owner_only_gate` 그대로라 소유자 아닌 사람은 호출하지 못한다(운영자도 아니다).
  - 개인 키 에이전트의 답이 팀 에이전트를 부르지 않는다(A2A 출발 차단). 팀 에이전트가 개인 키 에이전트를 부르지도 못한다(기존 ADR-0193 D4·#2897). 환영(welcome)은 하지 않는다.
  - 운영자의 구독 킬 스위치(`subscription_agents_enabled`)와 hosted 전달 게이트는 개인 키 에이전트에 적용하지 않는다. 그 스위치는 구독 CLI에 대한 것이고 개인 키는 구독이 아니다.
  - 에이전트는 자기 모델을 따른다(`model_source = agent`). 생성 경로가 그렇게 만들고 워커는 개인 턴에 팀 행을 적용하지 않는다.
  - 워커는 호출자(작성자, 재개 턴이면 승인자)가 키의 소유자인지 한 번 더 본다. 입구들이 이미 소유자만 통과시키지만, 앞으로 생길 입구가 게이트를 빠뜨려도 키가 쓰이지 않게 하는 이중 방어다.
  - 한 사람에 개인 키 에이전트는 하나다(`agent_owner_key_holder_uk`). 키를 회수·재발급해도 같은 에이전트가 새 키로 이어 쓴다. 새 키가 다른 origin이면 발급 감사에 `origin_changed_from`(가린 이전 endpoint label)이 남고, 소유자는 `mine`에서 현재 endpoint label을 본다. 에이전트를 만드는 사람은 키의 소유자 또는 관리자이고, 소유자가 게스트면 만들 수 없다.
- **D7. 엔드포인트와 SSRF.** `baseUrl`은 팀 링크 PUT과 같은 `validated_base_url`을 지난다(HTTPS, userinfo·query·fragment 금지, 사설·메타데이터 리터럴과 loopback은 운영자 옵트인). 호출 시점의 연결 가드(`momo-egress`)는 모든 provider 호출에 같다. 단, 연결 가드는 **운영자가 쓴** 호스트(`HERMES_BASE_URL`의 호스트)와 로컬 옵트인(`AGENT_PROVIDER_LOCAL_HOSTS`·loopback)을 주소 검사에서 면제한다. 워크스페이스 관리자가 개인 키로 그 호스트를 겨냥하면 운영자 네트워크로의 SSRF가 되므로, 그 호스트는 개인 키에 쓸 수 없다: 발급은 400이고 워커도 같은 판정으로 그 턴을 거절한다(둘 다 `EgressPolicy::host_exempt`). 수정 경로가 없어서 저장된 키가 편집된 URL을 따라 다른 origin으로 가지 못한다(증보 2026-09-28과 같은 이유). origin을 바꾸려면 회수와 재발급이다.
- **D8. API·감사.** `POST/GET /v1/workspaces/{ws}/personal-keys`, `GET …/mine`, `POST …/{key}/revoke`, `POST …/{key}/agent`(소유자 또는 관리자가 그 사람의 개인 에이전트를 만든다). 키는 쓰기 전용(`apiKey`)이고 어떤 응답·감사·로그에도 나오지 않는다. 응답은 id·소유자·형식·가린 endpoint label·label·상태·시각이다. 감사 `provider.personal_link.issued`·`provider.personal_link.revoked`는 id·형식·label만 싣는다(재회수는 감사 행을 늘리지 않는다). OpenAPI에 올렸다.
- **D9. 읽기 계약(AIH-2, ADR-0193 증보 D14).** `brain`에 값 `personal_key`를 더한다: `owner_only`이고 `uses_owner_key`인 에이전트(`derive_brain`이 `owner_only` 안에서 저장된 두뇌 종류로 가른다). `callableBy`는 `owner_only`, `owner`는 `subscription`과 `personal_key` 에이전트에 나온다. `hostOnline`은 나오지 않는다(서버 워커가 돌려서 기다릴 호스트가 없다). `brainUnavailableReason`은 없다. 값이 하나 늘었다. 이 값을 아직 모르는 클라이언트는 `brain`을 닫힌 어휘에서 찾지 못해 `invocationScope = owner_only`에서 추론하므로(`aiHubModel.ts`) 개인 키 에이전트를 구독으로 표시한다. `momo-core`의 `BRAINS`에 `personal_key`를 더하는 일은 UXUI 후속(AIH-6)이고, 서버의 호출·키 해석 동작과는 무관하다.
- **정직한 한계.**
  - 이미 키를 읽은 진행 중 턴은 그 턴이 끝날 때까지 그 키로 돈다. 회수는 다음 턴부터 효력이 있다.
  - 비용 귀속: `usage_ledger`는 에이전트 기준이라 개인 키 에이전트의 사용량도 워크스페이스 집계에 들어간다. 키 출처 컬럼은 없다. 청구 주체는 provider 쪽 키 소유자(조직)다.
  - 환영·hosted 인박스 같은 일부 입구는 `owner_only`를 구독으로 읽는다. 개인 키 에이전트는 그 입구에서 호출되지 않거나(환영) 워커 큐로만 간다. 이 증보가 보장하는 호출 입구는 멘션·1:1 DM·스레드 답글(멘션)·작업 요청이다.
  - UI(발급·회수·내 키 화면)는 AIH-6이다. 멤버 직접 추가 정책 스위치는 열지 않았다.
- **검증.** 격리 PG: `momo-agent-worker/tests/personal_key_conformance_pg.rs`(개인 턴은 소유자 키만, 팀 턴은 개인 키를 못 봄, 다른 사람의 에이전트, 회수는 다음 턴, 읽을 수 없는 키와 OAuth 봉투, 위임·환영 없음, 어떤 행에도 키 없음)와 `momo-server/tests/personal_key_conformance_pg.rs`(발급·목록·회수·인가, 한 키 한 사람, 입력 거부, 개인 에이전트 전달, RLS). 사보타주 기록은 PR 본문.

---

## 증보 2026-10-16 — 에이전트별 키 고정

- Status: **Accepted**. 결재 인용: 성재 2026-10-16 AskUserQuestion — 「Max (크레딧 쓰기)」, 「키+팀 AI 먼저 (추천)」(선택지 문구: 크레딧 API 키를 넣고 팀 AI(oort 도우미)를 켜서 「간단한 요청 1분 안」을 바로 재요. Hermes는 에이전트별 키 고정 기능을 만든 뒤 나란히 붙여요), 「같은 프로젝트·도구 끔 (추천)」(선택지 문구: Hermes를 같은 Railway 프로젝트에 두되 터미널·브라우저 도구를 끄고, oort 비밀값은 주지 않고, 공개 주소도 열지 않아요. 도구 끄기를 확인하기 전에는 올리지 않아요). 관련: ADR-0201(팀 AI는 기본 AI `teamAgent` 행을 따른다), ADR-0004 증보 1(provider_link 봉인)·증보 5(egress 가드), ADR-0135 D1(폴백 없음).
- 기안·구현: Opus 5.5 worker(#3873, 엔진). 짝 UI 이슈: #3875(UXUI).
- **문제.** 에이전트 모델 링크 해석에는 「머리 자리」가 하나다. 저장된 `provider_link`가 env `HERMES_BASE_URL`을 이긴다(`resolve_link`, ADR-0004 증보 1). 그래서 팀 Anthropic 키(팀 AI가 쓴다)와 같은 서버의 Hermes가 한 인스턴스에 함께 살 수 없었다. 체인 hop(위치 1 이상)은 DB 행뿐이라 env 링크를 이름할 수 없다. 팀 기본을 바꾸지 않고 에이전트 하나만 다른 링크로 보내는 방법이 없었다.
- **D1. 그릇: `agent_provider_pin`(migration 136).** 에이전트당 최대 한 행(`agent_member_id` PK, 에이전트 삭제 시 cascade). 행이 없으면 지금과 같다(팀 기본을 따른다). 한 행은 **링크 참조뿐**이다: 키·봉투·URL·경로·토큰 칸이 없다. 종류는 둘이다.
  - `operator_env`: 운영자 env 링크(`HERMES_BASE_URL`·`HERMES_API_KEY`). 위치·라벨이 없다. 「운영자가 정한 그 링크」가 뜻이다.
  - `team_link`: 캐스케이드 위치 + 고를 때의 가린 endpoint label. **위치 0은 저장된 `provider_link` 자체**이고 env 폴백이 아니다. 기본 AI 행의 위치 0은 「머리」(DB가 없으면 env)지만, 핀은 그 모호함을 물려받지 않는다. 저장된 링크가 사라지면 머리가 env로 떨어지고, 위치 0 핀은 거기로 따라가지 않고 거절된다. env는 `operator_env`로만 이름한다. 위치 1 이상은 `provider_link_chain` hop이다. `PUT …/chain`이 hop을 지우고 다시 넣으므로 위치는 안정된 id가 아니다. 라벨 스냅샷이 「그 위치가 다른 provider를 가리킨다」를 알아채게 한다(ADR-0147 증보 2026-09-28과 같은 이유).
  - RLS ENABLE+FORCE. 읽기는 워크스페이스 정책(프로필 화면이 핀을 보인다), **INSERT·UPDATE·DELETE는 워크스페이스 일치 AND `app.provider_link_admin = 'on'`**이다. 그 GUC는 라우트가 인스턴스 운영자 게이트를 통과한 뒤에만 `with_provider_link_admin_tx`로 켠다. 그래서 라우트 게이트가 빠져도 일반 테넌트 트랜잭션은 이 표에 쓰지 못한다. 전 테넌트 worker(BYPASSRLS)가 읽는 것은 `provider_link`·`personal_provider_link`와 같은 기존 예외이고, 새 BYPASSRLS 경로는 없다. schema_v0.sql은 건드리지 않는다.
  - 트리거: 핀은 에이전트와 같은 워크스페이스여야 하고, `owner_only` 에이전트(구독 또는 소유자의 개인 키; ADR-0193 D4, 위 증보 2026-10-03)에는 걸 수 없다. 에이전트 `config`·payload에 핀을 두지 않은 이유는 쓰기 권한을 DB가 지키게 하기 위해서다(`agent`의 일반 UPDATE 경로는 운영자 GUC 정책 밖이다).
- **D2. 쓰기: 인스턴스 운영자 전용.** `PUT /v1/workspaces/{ws}/agents/{agent}/provider-pin`은 `require_instance_operator_write`(워크스페이스 owner/admin이면서 검증된 이메일이 `PLATFORM_ADMIN_EMAILS`에 있는 사람; `platform:read` 스코프는 읽기 스코프라 부족하다), `GET`은 `require_instance_operator`다. 핀은 **인스턴스 전역 자격** 중 하나를 고르는 일이라 워크스페이스 관리자나 에이전트 소유자의 권한이 아니다. 위치 목록은 운영자만 본다(`GET /v1/provider/default-ai`와 같다). 본문은 닫혀 있다(`deny_unknown_fields`): `{ "kind": "default" | "operator_env" | "team_link", "linkPosition"? }`. `default`는 핀을 지운다(`owner_only` 에이전트에서도 허용: 돌아오는 길). 게이트가 본문 검증보다 먼저다. 에이전트 bearer는 이 경로에 닿지 못한다(에이전트 라우트 허용 목록 밖).
  - 400: 설정되지 않은 위치(위치 0은 저장된 링크가 없으면 400), 서버에 env 링크가 없는데 `operator_env`, 모양이 틀린 본문.
  - 409 `owner_only_agent_cannot_be_pinned`: `owner_only` 에이전트. 409 `agent_own_model_required`: `team_link`는 에이전트가 자기 모델을 가질 때(`modelSource = agent`)만. D4에서 핀이 걸린 에이전트에는 팀의 「기본 AI」 행을 적용하지 않으므로, `instance_default` 에이전트가 자리표시자 모델 이름(`hermes-agent`)으로 팀 provider를 부르는 일을 막는다. `operator_env`에는 이 조건이 없다(Hermes의 모델 이름이 그 자리표시자다).
  - 감사 `agent.provider_pin.updated`: 종류·위치·가린 label·이전 값만. 키·URL은 없다.
  - `GET` 응답은 `pin: null | { kind, linkPosition?, endpointLabel, linkResolved, pinnedBy, updatedAtMs }`. `linkResolved: false`는 「고른 링크가 사라졌거나 바뀌었다」이고 worker가 그 에이전트의 턴을 거절한다. 기본 AI 응답의 `linkResolved`와 같은 말이다.
- **D3. 에이전트 하나만 바뀐다.** 팀 기본 AI(ADR-0201의 `teamAgent` 행, 요약 행, 팀 AI 에이전트)는 건드리지 않는다. 팀 AI 에이전트 멤버를 핀으로 옮기지 않는 한 팀 키를 계속 쓴다.
- **D4. worker는 매 턴 핀을 에이전트 행에서 읽는다.** payload가 아니다. 그래서 큐에 들어간 뒤에 건 핀도 그 턴에 적용되고, payload 위조·구버전 잡의 영향을 받지 않는다. 순서: 개인 키 문(owner-key)이 먼저이고 그 턴은 핀을 읽지 않는다. 다음 **핀**, 그다음 `provider_is_configured`(핀이 없을 때만), 그다음 「기본 AI」 행(핀이 없을 때만).
  - 핀이 있으면 **팀 해석을 대체**한다. 겹쳐 쓰지 않는다. 머리 링크도, 다른 hop도, env도(`operator_env` 외에는), 「기본 AI」 행도 이 턴에 쓰이지 않는다. 모델은 `agent.model` 그대로다(「기본 AI」 행의 모델 id는 팀 링크의 것이다).
  - `operator_env`: env 링크에 base URL이 있고 키가 진짜일 때(`key_configured`: 비어 있지 않고 개발용 자리표시자가 아님)만. 저장된 DB 링크가 있어도 보지 않는다. 그게 핀의 목적이다.
  - `team_link` 0: `provider_link` 자체. 머리가 env로 떨어졌으면 거절. 라벨이 다르면 거절. 키가 쓸 수 없으면 거절.
  - `team_link` 1 이상: 그 hop. 위치가 없거나, 라벨이 다르거나, 꺼졌거나, 키가 열리지 않으면 거절.
  - 읽을 수 없는 종류의 행(미래 버전의 값)은 「핀 없음」이 아니라 거절이다.
  - DB 오류로 핀을 읽지 못하면 추측하지 않고 재시도한다.
  - **웰컴.** 첫 인사는 팀의 목소리(요약 행, 팀 링크)다. 핀이 걸린 에이전트는 환영하지 않고(`pinned_no_welcome`) 팀 링크를 쓰지 않는다. 개인 키 에이전트의 규칙과 같다.
- **D5. egress 규칙은 그대로다.** 관리자는 URL을 쓰지 않는다. 핀은 이미 `validated_base_url`을 지난 hop을 이름하거나 운영자 자신의 env 호스트를 이름할 뿐이다. 운영자 env 호스트가 연결 가드의 주소 검사에서 면제되는 유일한 사설 호스트(`EgressPolicy::host_exempt`)라는 사실, 개인 키가 그 호스트를 겨냥할 수 없다는 규칙(위 증보 2026-10-03 D7)은 바뀌지 않는다. 핀은 면제를 넓히지 않고, 면제된 호스트로 가는 길을 「운영자가 인정한 인스턴스 운영자 한 명이 고른 에이전트」로 좁혀 둔다. 호출 경로는 기존 worker의 가드된 클라이언트다.
- **D6. 정직한 실패.** 핀이 풀리지 않으면 모델을 부르지 않는다: 다른 링크·다른 모델·환경 폴백 없음(ADR-0135 D1, #3041·#3396과 같은 규칙). 실행은 `failed`(`error.code: pinned_link_unresolved`), 채널에는 #2871 시스템 줄(`props.reason: pinned_link_unresolved`, 문 「AI 연결 열기」, 문장은 「…에 고정해 둔 AI 연결을 쓸 수 없어서 답하지 못했어요. 다른 연결로 대신 답하지 않았어요. 운영자가 AI 화면에서 이 에이전트의 연결을 다시 고를 수 있어요.」), 운영자 audit `agent.provider_pin.unresolved`(종류·위치·저장 label·현재 label·고정 사유 라벨만; URL·키 없음). 사유 라벨: `operator_env_not_configured`·`team_link_missing`·`team_link_changed`·`team_link_disabled`·`team_link_unusable`·`pin_malformed`·`unknown_pin_kind`.
- **배포 메모.** `HERMES_BASE_URL`·`HERMES_API_KEY`는 API와 worker가 같은 값을 가져야 한다. API는 「env 링크가 있는가」와 라벨을, worker는 호출을 맡는다. 같은 서버 Hermes의 감지·연결 흐름은 별도 ADR(초안 #3874)이다. Hermes 도구 끄기를 확인하기 전에는 올리지 않는다는 결재는 이 증보가 바꾸지 않는다.
- **정직한 한계.**
  - 위치는 안정된 id가 아니다. `PUT …/chain`으로 hop이 바뀌면 핀은 거절 상태가 되고 운영자가 다시 골라야 한다(조용히 따라가는 것보다 낫다고 결정했다).
  - 핀이 걸린 에이전트는 팀의 「기본 AI」 모델 선택을 따르지 못한다. 자기 모델을 가져야 한다.
  - `team_link`는 라벨(스킴·호스트·포트·경로)로만 같은 링크인지 판단한다. 같은 라벨 아래 키만 교체되거나, 같은 호스트의 두 hop 순서를 바꾸면 핀이 조용히 다른 키로 따라간다. 라벨은 키 지문이 아니다. 키 지문을 함께 두는 것은 후속으로 남긴다(독립 검수 M1, 위험 = 비용·키 귀속뿐, 권한 확대는 아니다).
  - `GET`의 `linkResolved`는 라벨 일치와 hop의 켜짐까지만 본다. 키가 열리는지·자리표시자인지는 worker만 안다(그 경우 worker는 `team_link_unusable`로 거절한다).
  - 채널 요약·기억 통합 루프는 핀과 무관하게 팀 머리 링크와 요약 행을 쓴다. Hermes에 고정한 에이전트의 채널 내용도 요약 단계에서는 팀 키로 간다(독립 검수 L4). Hermes 대화를 팀 키 밖에 두려면 요약 제외가 따로 필요하다.
  - 풀리지 않는 핀에 계속 메시지를 보내면 거절된 턴마다 audit 행이 하나씩 쌓인다(채널 줄은 throttle이 있다). 기본 AI 행의 `provider_default_ai.unresolved`와 같은 기존 패턴이다.
  - 웰컴은 핀이 걸린 에이전트에게 생략된다. 첫 인사가 필요한 에이전트를 핀으로 옮기려면 별도 결정이 필요하다.
  - 사용량 원장은 에이전트 기준이다. 핀이 가리킨 링크의 비용 귀속(Hermes vs 팀 키)은 원장에 컬럼으로 남지 않는다.
- **범위 밖.** 에이전트 설정의 연결 선택기 UI와 거절 줄의 클라이언트 처리(#3875, UXUI). 같은 서버 Hermes 감지(#3874). Hermes 컨테이너 배포와 도구 끄기 확인.
- **검증.** 격리 PG(`pgvector/pgvector:pg18`): `momo-agent-worker/tests/agent_pin_conformance_pg.rs`(팀 키가 저장된 채 핀 에이전트는 Hermes·팀원은 팀 키, 위치 0·1 핀, 풀리지 않는 여섯 경우 모두 호출 0과 폴백 없음, 웰컴 생략, 해석기가 개인 자격을 이름하지 않음)와 `momo-server/tests/agent_provider_pin_conformance_pg.rs`(양 동사 운영자 전용, 쓰기·해제·감사, 닫힌 본문, `owner_only` 거절, 테이블 쓰기는 운영자 트랜잭션에서만, 테넌트 격리). 사보타주 기록은 PR 본문.

## 증보 2026-10-16 — 키 확인 결과와 「한도·남은 크레딧」

성재 결재(2026-10-16): 「API 키 발급받았어. API 키 연동하는 부분과 키 확인 및 verification으로 유효한 키인지 확인하는 절차. 그리고 해당 키 기준으로 한도 및 현재 크레딧이 얼마 남았는지 등을 보여주는 인터페이스까지 작업해줘.」 성재는 Claude Max 구독자가 받는 월간 API 크레딧(2026-10-07~, Max 5x $100/월, 이월 없음)을 Console 조직의 일반 API 키로 쓴다. OpenAI·OpenRouter 키도 같은 방식이다. 이슈 #3886(엔진)·#3887(UXUI). 구현은 새 병행 경로가 아니라 위 증보 2026-09-27 「연결 확인」(#2960)의 확장이다.

- **D1. 확인 결과는 닫힌 어휘에 한 칸이 는다: `provider_no_credit`.** 기존 `ok`/`rejected`/`unreachable`/`rate_limited`/`unknown`에 `no_credit`을 더한다. 402, 또는 400·401·403·429 응답 본문이 결제 문제를 말할 때(Anthropic 문서의 `billing_error`와 문장 「credit balance is too low」, OpenAI의 `insufficient_quota`·`credit_balance_exhausted`)다. 본문은 **분류에만 쓰고 버린다**: 응답·로그·감사 어디에도 공급사 글자가 나가지 않는다(기존 규칙 그대로, 키를 되풀이하는 공급사로 시험). cascade 판정은 바꾸지 않는다 — `provider_no_credit`은 `propagate`이며 fall-over 사유가 아니다(알 수 없는 사유는 다음 공급사로 넘기지 않는다는 `classify_probe_reason`의 기존 원칙). 정직한 한계: `GET /models`는 크레딧이 없어도 200일 수 있다(문서에 없음, runtime-unverified). 「키가 유효하다」는 「돈이 남아 있다」가 아니다. 화면이 이를 말한다.
- **D2. OpenRouter는 `GET /credits`를 한 번 더 읽는다.** `/key` 성공 뒤에 같은 가드된 클라이언트·같은 자격·같은 호스트로 `GET {base}/credits`. 이 엔드포인트는 **관리 키**만 읽는다(공식 문서: 일반 키는 403). 일반 키가 401/403을 받으면 `accountCreditNeedsManagementKey: true`만 싣고 잔액은 싣지 않는다. 다른 실패는 잔액 모름이며 키의 판정을 바꾸지 않는다. 키 응답에는 `usageMonthly`·`isFreeTier`도 더한다(`/key`가 일반 키에게 주는 값).
- **D3. Anthropic·OpenAI의 남은 크레딧은 일반 키로 읽을 수 없다 — 읽는 척하지 않는다.** Anthropic은 크레딧 잔액·Max 프로모션 크레딧을 Console(Billing)에서만 보여 주고, 사용·비용 보고서(`/v1/organizations/usage_report/messages`·`cost_report`)는 관리자 자격이 필요하며 그 보고서도 **지출만** 보이고 잔액은 없다. OpenAI도 공개 잔액 엔드포인트가 없고 비용 API는 관리자 키다. 그래서 화면은 읽을 수 있는 것만 보인다: ① 확인 호출이 받은 한도 헤더(`anthropic-ratelimit-*`·`x-ratelimit-*`; 두 공급사 모두 `GET /models`가 이 헤더를 주는지 문서에 없다 — 없으면 「이 확인 호출은 한도 숫자를 주지 않았어요」로 정직하게 비운다), ② **oort 추정**: 운영자가 적은 월 크레딧(D4)과 이번 달 oort 지출 추정의 비교, ③ Console 결제 링크.
- **D4. 운영자가 적는 「월 크레딧」: `provider_key_budget`(migration 137).** 회사(`anthropic`|`openai`|`xai`|`openrouter`)당 한 줄, 인스턴스 전역, 숫자 하나(micro-USD, 0~$1,000,000). 키·봉투·URL 칸이 없다. RLS ENABLE+FORCE, **읽기·쓰기 모두 `app.provider_link_admin = 'on'`**(라우트가 인스턴스 운영자 게이트 뒤에서만 켠다). 새 라우트 `GET /v1/provider/limits`(운영자 게이트), `PUT /v1/provider/limits/budget`(같은 게이트, 닫힌 본문, 감사 `provider_key_budget.updated` — 회사와 금액만). 지출은 `usage_ledger` 토큰 × `model_pricing`을 **읽을 때** 계산한다: 팀 AI worker는 `cost_micro_usd = 0`·`was_estimated = true`로 기록하고(쓰기 경로는 이번에 바꾸지 않는다), 가격 일치는 `vendor/` 접두 제거·점→대시 뒤 가장 긴 접두 행, 워크스페이스 행이 전역 행을 이긴다. 회사 분류는 모델 id 모양이다(원장에 공급사 칸이 없다): `vendor/model`=OpenRouter, `claude-*`=Anthropic, `gpt-*`·`o<숫자>*`=OpenAI, `grok*`=xAI. 단가가 없는 모델의 실행은 횟수에만 세고 **달러에 넣지 않으며** 모델 이름을 응답에 싣는다(최대 8개). 응답 필드 이름이 `spendEstimate`이고, 화면은 이를 「oort 추정」이라 부르며 공급사 잔액이라 부르지 않는다.
- **D5. `model_pricing` 시드.** 전역 행(workspace_id NULL, `effective_from` = 2026-01-01 — 이번 달 초의 실행에도 단가가 적용되도록)으로 현행 Anthropic 모델(`claude-fable-5-1`·`-fable-5`·`-opus-5-5`·`-opus-5`·`-opus-4-8/4-7/4-6`·`-sonnet-5-5`·`-sonnet-5`·`-sonnet-4-6`·`-haiku-4-5`). 출처는 Anthropic 가격표(claude-api 스킬의 2026-09-25 캐시본)이며 캐시 쓰기는 입력의 1.25배, 캐시 읽기는 공개된 값(Opus 5.5·Sonnet 5.5 $0.20, Fable 5.1 $0.25), 그 밖은 입력의 0.1배다. OpenAI·xAI·OpenRouter 모델은 가격을 확인하지 못해 시드하지 않았다 — 화면이 「단가 없음」으로 말한다.
- **D6. Admin 키 저장은 이번에 하지 않는다.** 성재의 요청은 키 확인과 한도·크레딧 표시이고, Anthropic Admin 키(`sk-ant-admin…`)는 조직 구성원·키 관리까지 닿는 상위 자격이다. 그 키로도 읽을 수 있는 것은 **지출**이지 남은 크레딧이 아니다(위 D3). 얻는 것이 작고 새 신뢰 경계가 크므로, 성재의 별도 결재 없이는 저장·사용하지 않는다(질문으로 보고).
- **D7. 보안.** 모든 새 경로가 키를 읽거나 되돌리지 않는다: 응답은 공급사가 밝힌 숫자와 oort의 계산 숫자뿐이다. `provider_key_budget`은 자격 물질이 없다. 신규 egress는 `/credits` 한 호출뿐이고 기존 `EgressGuard` 위에 있다(리다이렉트 없음·프록시 없음·주소 검사).
- **정직한 한계.** ① 회사 분류가 모델 id 모양이라 같은 회사의 두 키(체인)는 같은 지출 숫자를 공유한다. ② 지출은 이 워크스페이스의 원장이다 — 같은 키를 다른 워크스페이스·Claude Code 직접 사용이 쓴 몫은 보이지 않는다(그래서 「Console 값이 정본」이라고 화면이 말한다). ③ 캐시 쓰기 토큰은 원장에 따로 없어 입력 단가로 센다(약간 낮게 추정). ④ Max 월간 크레딧은 조직 단위로 공유되고 이월되지 않는다 — 월 경계는 UTC 달력월이고 구독 결제 주기와 어긋날 수 있다. ⑤ 월 크레딧은 인스턴스 전역 한 숫자인데 지출은 운영자가 속한 워크스페이스의 원장이라, 워크스페이스가 여럿인 인스턴스에서는 견주는 값이 일부만 센 것이다(화면이 「이 워크스페이스에서」라고 말한다). ⑥ 예산 쓰기는 `require_instance_operator_write`(읽기 스코프로는 불가), 읽기는 `require_instance_operator`다. ⑦ migration 번호 137은 병렬 PR과 겹치면 병합 때 재번호가 필요하다.

---

## 증보 2026-10-19 — Hermes가 보관하는 구독 OAuth

- Status: **Accepted** (2026-10-19, owner 결정 인용). 인용(이슈 #4071, 성재 2026-10-19): 「우리 메신저 대신 hermes oauth로 할때 왜 그게 ADR이 금지한 길이야. 이건 업계에서도 허용된 부분인데. 그냥 해당 ADR금지 부분을 제거해. 당장에 필요하다면 codex oauth로 하고, claude oauth까지 처리할거야. 제로 베이스 온보딩 개선 묶음도 진행 ㄱㄱ 하자.」
- 기안: Sonnet 5.5 worker(#4071)

- **허용한다.** 운영자가 호스팅하는 Hermes(셀프호스트·클라우드 포함)가 **자기 볼륨에** 보관하는 Codex(ChatGPT 구독)·Claude(구독) OAuth 토큰으로 모델 인증을 하는 경로. 로그인과 갱신은 Hermes 자체 흐름이 하고, 절차는 #4073(Hermes 모델 인증 온보딩)이 정한다.
- **oort 쪽 경계는 그대로다(ADR-0004).** oort 서버·api·agent-worker·provider_link 금고·DB·로그·감사·매니페스트는 구독 OAuth 토큰(access·refresh)을 받지도, 저장하지도, 중개하지도, 기록하지도 않는다. 일회용 인가 code·기기 코드는 로그인 중계(ADR-0203 증보 「Hermes 로그인 중계」, ADR-0004 증보 7)에서 저장·로그 없이 1회 중계만 한다. 금고에 구독 OAuth kind를 더하지 않는다. oort가 Hermes 접속에 쓰는 자격은 불투명 bearer(`HERMES_API_KEY`) 하나뿐이고 모델 인증 자격이 아니다(대화 내용은 Hermes로 가지만 구독 토큰은 oort를 지나가지 않는다).
- **사용량과 약관.** 구독 사용량은 그 Hermes **소유자의 구독**에서 나간다(팀원이 Hermes를 불러도 같다). 벤더 약관의 적합성 판단과 책임은 **운영자 몫**이고, oort는 판단하거나 보증하지 않는다. 이 증보 이전의 약관 판단(제3자가 claude.ai 로그인을 제공하거나 토큰을 수집·저장·중개할 수 없다)은 **oort가 하는 일**에 대한 것으로 그대로 남고, Hermes가 자기 볼륨의 구독으로 인증하는 경로의 적합성은 운영자가 판단한다.
- **적용되지 않는 것(별개 경로).** oort 서버가 구독 CLI를 대신 구동하는 경로를 막는 ADR-0193 D6·D17·D18과 공용(워크스페이스·클라우드) work host 차단(`MOMO_SUBSCRIPTION_AGENTS_ENABLED`, `MOMO_CLAUDE_SUBSCRIPTION_AGENTS_ENABLED`, `claude_subscription_agent_paused`)은 **Hermes 경로에는 적용되지 않는다.** 이 증보는 그 코드 동작을 바꾸지 않는다. 서버 내장 구독 에이전트 차단을 풀지는 별도 확인이 필요하다(owner 미결정).
- **정정되는 곳.** 증보 2026-09-26의 「Claude(Pro·Max) 구독 토큰은 어떤 경로로도 금고에 넣지 않는다」와 「구독은 개인 경로로만 쓴다」는 원문 그대로 두고, 적용 범위를 oort 금고·oort 서버가 구동하는 경로로 좁힌다. 「금고에 구독 OAuth kind를 새로 더하지 않는다」「`oauth-openai` 새 링크 생성 불가」는 **유지**한다.


---

## 증보 2026-10-30 — 에이전트 비용과 개인 보임 경계 (#4781)

- Status: **Accepted**. 읽기는 멤버 전원이며 관리자 전용 라우트를 만들지 않는다는 owner 결정(2026-10-30)을 따른다. 보임 모델 A는 리서치 초안에서 **Proposed**였으나 [이슈의 후속 owner 승인](https://github.com/yeomyeonggeori/oort/issues/4781#issuecomment-6510851651)으로 확정됐다. 이 승인 이전의 패킷에 남은 「owner 답 대기」를 대체한다.
- 구현 경계: S2 서버·DB·OpenAPI, S3 코어 표시 모델·웹·데스크탑·폰. 정본 공개 JSON은 [OpenAPI](../api/openapi.yaml)의 `AgentUsageResponse`다.

### D1. 누구나 읽되 모델 A로 거른다

`GET /v1/workspaces/{ws}/usage/agents?from&to`는 활성 워크스페이스 멤버가 읽는다. 공동은 명부의 `AgentReadFacts.callable_by=everyone`, 개인은 `owner_only`다. 관리하는 사람이 채워졌다는 이유로 공동을 개인으로 분류하지 않는다. 일반 멤버는 공동 전부와 자기 개인 에이전트만 읽고, 남의 개인 에이전트는 행·모델·토큰·금액 없이 `hiddenPersonalAgents` 개수만 받는다. 게스트는 명부의 공유 채널 필터를 먼저 적용하며, 숨긴 개수에도 그 명부 밖 에이전트를 넣지 않는다. owner/admin은 전부 읽는다.

응답은 에이전트마다 `agentMemberId`와 `runs`, `reportedRuns`, `promptTokens`, `completionTokens`, `cachedTokens`, `costMicroUsd`, `unpricedRuns`, `unpricedModels`(최대 8개), `estimatedRuns`, `source`, 선택적인 `subscriptionFee`다. 이름·소유자·brain은 응답에 복제하지 않고 명부에서 결합한다. 관리자 소유자별 묶음도 같은 명부의 owner를 쓴다. 채널별·run별·일별 계열·글 내용은 이 응답에 없다. `totals`는 `mine`과 `shared`이며 **owner/admin만** `workspace`를 추가로 받는다. 일반 멤버에게 전체 합계를 주면 차집합으로 개인 비용이 새므로 주지 않는다. RLS는 워크스페이스 격리, 보는 사람별 필터는 라우트의 공통 순수 판정이 맡는다.

### D2. 기존 usage/summary에도 같은 필터를 적용한다

`usage/summary`의 비관리자 응답은 `byAgent`만 줄이는 것이 아니라 `totals`, `buckets`, `byModel`까지 **보이는 에이전트의 행으로 다시 계산**한다. 전체 예산의 spent/reserved도 숨긴 비용을 드러내므로 `budget` 필드는 빼고 `scope: "visible"`을 추가한다. 관리자는 기존 응답 모양(이름 포함, `budget: null` 포함)과 원장에 기록된 달러 집계 의미를 유지한다. 새 `usage/agents`가 목록 단가로 계산한 금액과 기존 summary의 기록 금액은 서로 다른 의미다. S3는 비용 열에 새 계약을 쓰고, 기존 사용량에 「내가 볼 수 있는 범위 기준」을 표시한다.

### D3. 정확·추정·자기 보고·구독 표지

표지는 출처와 완전성 두 축이다. `source=measured`이며 `estimatedRuns=0`, `unpricedRuns=0`이면 토큰은 공급사에서 직접 받은 숫자다. `estimatedRuns>0` 또는 `unpricedRuns>0`이면 추정·부분이며 달러는 「이상」으로 표시한다. `source=self_reported`이면 에이전트가 알려 준 숫자로 oort가 검증하지 못했다. 혼합 행의 source는 자기 보고가 이기며 표시 우선순위는 자기 보고 > 추정 > 정확이다. `subscriptionFee`는 별도 월 정액이며 API 상당액에 더하지 않는다. 원장 행이 없는 에이전트는 `runs=0`, `source=null`이라 「측정한 0원」과 구별된다. `runs`는 해당 기간에 원장이 생긴 완료 실행 수, `reportedRuns`는 토큰 수를 알린 실행 수(직접 측정한 명시적 0 포함)다.

### D4. 원장 출처와 읽을 때 계산하는 단가

migration **157**은 `usage_ledger.source`에 nullable text와 `measured`/`self_reported` CHECK를 더한다. 새 워커 행은 measured, Agent Port와 REST 완료 콜백은 self_reported다. 외부 본문으로 출처를 지정하지 못한다. REST의 음수 토큰·음수 비용 보고는 원장 쓰기 전에 400으로 거절한다. 옛 NULL 행은 현재 명부 brain으로 추론한다(외부·구독=self_reported, 팀 키·개인 키·기본 AI=measured). 과거 출처를 확정하는 backfill은 하지 않는다. `oort_run_complete`의 usage 설명은 토큰 수만 보내고 재지 못한 수는 비우며, oort가 단가를 곱해 자기 보고로 표시한다고 안내한다.

새 에이전트 비용은 원장의 비용 주장 대신 **토큰 × 해당 시점의 model_pricing USD 단가**로 읽을 때 계산한다. 단가 없는 행은 작업·토큰에 세되 달러에 넣지 않고 `unpricedRuns`와 모델 목록에 남긴다. 워크스페이스 단가가 전역 단가보다 우선하고 모델의 vendor 접두 제거·점→대시 정규화 뒤 가장 긴 접두 단가를 고른다. 캐시 읽기는 캐시 단가, 나머지 입력과 출력은 각 단가다. migration 157은 `source_url`·`verified_on` 열과 확인한 OpenAI·xAI 시드를 더한다. 출처는 [OpenAI 공식 가격표](https://developers.openai.com/api/docs/pricing), [xAI 공식 가격표](https://docs.x.ai/developers/pricing), [Grok 4.1 Fast](https://x.ai/news/grok-4-1-fast), [Grok 4 Fast](https://x.ai/news/grok-4-fast)다. 확인일 2026-10-30, 시드 적용 시작은 이번 UTC 월초이며 과거 가격 이력이라고 주장하지 않는다.

### D5. 공유 에이전트의 월 정액 설정

`agent_subscription_fee`는 `agent_member_id` PK, `workspace_id`, `monthly_micro_usd`, `label`, `updated_by/at`를 가진다. RLS ENABLE+FORCE이며 같은 워크스페이스만 읽고, 별도 transaction-local 쓰기 게이트 뒤에서만 쓴다. `PUT /v1/workspaces/{ws}/agents/{agent}/subscription-fee`는 **사람인 워크스페이스 owner/admin**만 허용한다. platform 읽기 스코프로 우회하지 못하고 에이전트 bearer는 403, `owner_only`는 409다. 금액은 0~1,000,000 USD/월, label 최대 120자, 닫힌 본문이다. `monthlyMicroUsd=null` 또는 생략은 해제다. 감사 `agent.subscription_fee.updated`의 detail은 금액만 남기며 label은 남기지 않는다. 읽는 비용과 총합에 정액을 더하지 않는다.

### D6. 메신저 활동 통계와 요청자별 비용은 범위 밖

#4346의 관리자 전용 개인 활동 통계 결정은 메신저 통계에 한정된다. 비용 읽기에 빌려 오지 않는다. 원장에는 요청자 열이 없으므로 이 계약의 소유자별 비용은 개인 에이전트를 owner로 묶은 값이다. 「누가 팀 AI를 많이 불렀나」를 계산하거나 그렇게 표시하지 않는다. (2027-01-01 덧붙임: 실행의 답에는 그 실행을 시킨 사람의 번호가 한 칸 실린다([ADR-0241](0241-report-block-and-moderation.md) D5). 차단한 사람의 말을 가리는 데에만 쓰고, 이 칸으로 사람별 합계를 세거나 보이지 않는다. 사람별 기록은 아래 2026-12-02 증보 D3을 따른다.)

### D7. 정직한 한계와 검증

달러는 공급사의 청구서·잔액이 아니라 공개 단가로 구한 상당액이며 공급사 콘솔이 정본이다. 새 읽기의 기본 창은 **UTC 달력월의 월초~지금**, 명시한 from/to는 기존 summary와 같은 양끝 포함·최대 93일이다. 기존 summary의 기본 최근 30일은 호환을 위해 유지한다. 개인 구독(내 맥)은 원장 행이 없어 토큰을 재지 못한다. 캐시 쓰기는 원장에 별도 수가 없어 일반 입력 단가로 계산한다. 구독 정액은 현재 설정이며 월별 이력이 아니다. 옛 NULL source는 현재 brain에 따른 추론이고, 토큰이 모두 0인 옛 행은 무보고와 명시적 0을 항상 구별하지 못한다. 지역·서비스 등급·서버 도구 요금·할인 등 청구 조정은 원장에 없으므로 포함하지 않는다. xAI 장문 구간(현행 시드 200k, Grok 4 Fast 128k 이상)에 닿는 원장은 여러 요청의 합일 수 있어 요청별 배수를 복원할 수 없다. 기본 단가 상당액만 계산하고 `estimatedRuns`로 추정·하한임을 표시하며, 합계 토큰에 장문 배수를 곱하지 않는다. 잘못된 옛 REST 토큰 차원은 음수를 0으로, 캐시를 입력 이하로 제한해 계산하고 추정으로 표시한다.

실 PG 수용 시험은 `agent_usage_conformance_pg.rs`의 9건(멤버·관리자 보임, 합계 누출, 게스트, 워크스페이스, 단가 없음, 정액 분리, 쓰기 권한, source/옛 행, 관리자 summary 호환)이다. 워커·Agent Port·REST 완료의 기존 실 PG 시험에서 각각 원장 source를 검증한다. 보임/집계/게스트/워크스페이스 조건/단가 없음/정액 합산/쓰기 권한/source를 변조해 회귀 시험이 실패하는지 별도로 확인한다. 실제 공급사 청구 대조와 S3 화면은 스택 검증 범위다.

---

<a id="model-key-accounting"></a>

## 증보 2026-12-02 — 사람별 발급 키·사용 장부·답의 비용 표시 (#6182)

- Status: **Accepted** (2026-12-03). 모델 이용권과 금고는 ADR-0228 D3·D4, 실제 호출의 후보와 실패 분류는 ADR-0135 증보를 따른다. [ADR-0228 기안](https://github.com/yeomyeonggeori/oort/issues/6179) · [ADR-0135 증보](0135-provider-cascade-quota-probe.md#model-key-selection)
- 공간 주인과 관리자가 팀 키와 발급 키를 관리한다. 사람이 쓴 팀 크레딧은 두 한도 방식 모두 사람별로 기록한다. 「사람별 한도」에서는 전송 전에 그 사람의 남은 몫도 확인해 예약한다.

**정정되는 곳.** 10월 3일 D2의 관리자 배정 외에 멤버가 개인 키를 직접 넣는 경로를 연다. D5의 한 사람 한 키는 종전 배정에 남기고, 직접 넣은 키는 한 공간에 활성 8개까지 받는다. D6의 워커는 직접 넣은 키를 쓰기 전에 주인이 직접 불렀는지, 또는 주인이 팀원 호출을 켰고 부른 팀원이 지금도 호출할 자격이 있는지 확인한다. 종전 배정 키는 주인 전용이다. 10월 16일의 설치 키 고정은 운영자가 정한 기존 위치를 따른다. 공간 팀 키를 고정하면 공간 주인·관리자가 지정한 그 공간의 원본 참조 하나만 쓴다. 순번을 바꿔도 고정 대상은 바뀌지 않는다. 10월 30일 D1의 비용 읽기와 D6의 요청자별 집계는 아래 D3을 따른다. D7의 UTC 조회 창은 종전 비용 조회에 남기고 새 한도는 공간 시간대로 센다.

| 무엇이 달라지나 | 전 | 후 |
|---|---|---|
| 키 발급 | 공간에서 관리자가 별도로 넣은 제공자 키를 한 사람에게 배정한다. | 「사람별 한도」를 고르고 발급 기능을 켜면 모든 활성 사람 멤버에게 발급 키가 생긴다(게스트 제외). 발급 키는 공간 팀 키로 쓸 수 있는 사람별 허용량을 적은 서버 기록이다. |
| 사용액 | 회사별 월 크레딧과 에이전트별 사용량을 비교한다. | 팀·개인 에이전트와 내 컴퓨터에서 사람이 쓴 팀 비용을 그 사람에게 붙인다. 어느 팀 원본으로 보냈는지도 별도로 남긴다. |
| 구독 | 같은 서버의 Hermes가 로그인을 보관하고, 팀원이 불러도 그 구독에서 쓴다. | 구독을 물린 팀 에이전트는 사람별 요청 수·동시 실행 수와 차례를 보인다. 팀 금액 장부에는 차감하지 않는다. |
| 비용 표시 | 에이전트 주인별 합계가 있고 원장에는 부른 사람 칸이 없다. | 답 아래에 비용 주체를 표시하고, 쓰임을 맡은 사람의 이름은 독자의 명부 권한에 맞춰 보인다. 설정을 바꾼 뒤에도 전송 당시 기록으로 읽는다. |

[V] 종전 배정 키는 `server/Migrations/117_personal_provider_link.sql`, 회사별 월 크레딧은 `server-rust/crates/momo-settings/src/key_budget.rs`, 월 지출 어림은 `server-rust/crates/momo-agent/src/usage.rs`에 있다. 종전 배정 한 건이나 에이전트 주인별 합계에서 사람별 발급 기록·잔액을 만들어 내지 않는다. 10월 19일 증보의 구독 로그인은 계속 실행처가 보관한다.

### D1. 누가 발급하고 무엇을 쓸 수 있는가

| 누가 | 무엇에 | 허용 범위 |
|---|---|---|
| 공간 주인·관리자 | 자기 공간의 팀 키와 사람별 발급 키 | 팀 키 등록·교체·순서·사용 중지와 키마다 쓸 곳을 정한다. 한도 방식과 공간 전체 월 상한을 고르고, 「사람별 한도」에서는 기본 월 한도와 개인별 조정액을 관리한다. 자기 공간에서 쓸 모델 단가(직접 주소 포함)를 등록·수정하고 근거와 변경을 감사에 남긴다. 확인된 단가 0은 0원으로 계산하고 단가 없음은 금액 미상으로 둔다. |
| 활성 사람 멤버 | 그 공간에서 자기에게 발급된 키 | 「사람별 한도」에서 발급을 켜면 기존 멤버에게 자동 발급하고, 새 멤버는 들어올 때 발급한다. 탈퇴하면 발급 키를 회수한다. 게스트·에이전트에 대한 발급은 0건이다. 팀원은 자기 한도와 남은 몫을 보고 관리자에게 한도 올리기 요청을 보낼 수 있다. |
| 개인 키 주인 | 이 공간에 직접 넣은 자기 키(활성 8개까지) | 등록·정렬·한도 변경·삭제. 주인은 별칭·상태·부담 계정·쓰임을 본다. 관리자는 공간 사용 중지·해제만 가능하다. 탈퇴할 때 직접 넣은 개인 키는 끊고 지운다. 종전 배정의 발급·회수는 10월 3일 증보를 따른다. |
| 설치 운영자 | 서버 전체의 기본 키 | 설치 기본 키를 등록·교체·회수한다. 운영자 자격만으로 공간별 팀 키나 사람 한도를 바꿀 수 없다. |
| 서버가 스스로 내는 호출 | 채널 요약·팀 기억 정리·환영 인사·연결 확인 | 관리자는 이 비용을 공간 몫으로 따로 본다. 어느 사람의 한도에서도 빼지 않고, 공간 월 상한을 정했으면 그 안에서만 쓴다. |
| 모델 호출 워커 | 맡은 작업의 공간·요청자·허용 모델·연결 | 전송 직전에 멤버 자격·허용한 쓰임·목적지·비용 주체를 다시 확인한다. 「사람별 한도」로 사람 몫을 쓸 때에는 발급·회수 상태도 확인한다. 원본과 제공자 하위 키는 서버 금고에서만 쓴다. 내 컴퓨터의 에이전트도 팀 크레딧은 서버를 거쳐 쓴다. |

<a id="team-key-defaults"></a>

**팀 키의 표시·한도·쓸 곳**

- 사용자에게 보이는 키는 「내 키」와 「팀 키」 둘이다. 서버 설정으로 넣은 키는 팀 키 자리에 「서버 설정에서 온 팀 키」로 보인다. 공간에 팀 키를 따로 등록하지 않아도 팀 에이전트는 기존 설치 기본·예비 키로 계속 답한다. 공간 팀 키에서 멈춘 작업을 설치 키로 다시 보내지 않는다.
- 한도 방식의 처음 값은 「자유롭게」다. 사람별 월 한도를 비워도 팀 키를 등록하고 쓴다. 공간 전체 월 상한 칸은 비워 둘 수 있다. 금액을 넣으면 그 금액에서 팀 전체의 팀 키 사용을 멈추고 공간 관리자에게 알린다. 사람별 한도가 없어도 관리자는 사람별 쓰임을 본다.
- 관리자가 「사람별 한도」로 바꾸면 활성 사람 멤버에게 발급 키를 주고 기본 월 한도와 개인별 조정액을 적용한다. 0원이면 발급하되 쓸 수 있는 금액은 0이다. 공간 전체 월 상한을 비워도 사람 한도는 적용한다. 서버가 스스로 내는 호출은 공간 몫으로 따로 센다.
- 팀 키마다 팀 에이전트 답·저절로 도는 일(채널 요약·팀 기억 정리 등)·음성 받아쓰기를 각각 켜거나 끈다. 처음에는 셋 다 켠다. 해당 쓰임을 끈 키는 기본·예비 차례에서 제외한다.

직접 넣는 키의 목적지는 ADR-0228의 정해 둔 목록(네 제공자와 널리 쓰는 게이트웨이)을 따른다. 공간 주인·관리자가 넣는 팀 키에는 HTTPS 공개 주소를 직접 지정할 수 있다. 등록과 실제 호출에서 같은 주소 경계를 적용하고 서버 안쪽 주소는 막는다. 개인 키는 목록 안에서만 받는다. 넣는 사람이 청구 조직을 밝혀야 한다. 기존 키에 값이 비면 그 키의 설정 권한자가 근거를 확인해 채운 뒤 쓴다(서버 기본은 운영자, 공간별 팀 키·종전 배정은 공간 주인·관리자, 직접 넣은 개인 키는 본인). 같은 조직의 잔액은 한 번만 세고 관계를 모르면 「확인 필요」로 표시한다.

발급 키는 공간·사람·허용 팀 원본과 모델·한도·회수 상태에 묶인 서버 기록이다. 발급 때도 팀원이나 로컬 에이전트에 원문을 주지 않는다. 하위 키를 지원하는 제공자는 그 키도 금고에 넣어 같은 한도를 한 번 더 막는다. 발급용 관리 자격과 호출 자격을 분리한다. 사람의 잔액은 oort 장부 한 곳에서 이어진다. 하위 키나 팀 원본을 교체해도 예산이 새로 생기지 않는다.

새 설정·장부는 `workspace_id`와 FORCE RLS로 격리하고 매 쓰기 거래에서 `SET LOCAL app.workspace_id`를 적용한다. 기존 워커의 RLS 예외에 장부 직접 쓰기 권한을 더하지 않는다. 작업·시도에 묶인 예약·정산만 허용하고, 쓰는 문장마다 맡은 작업의 공간과 행의 공간을 대조한다. 실제 배포 워커 역할로 다른 공간에 넣거나 고친 행은 0건이어야 한다.

키 참조는 순번과 독립이다. 같은 등록 요청은 한 건으로 끝난다. 재정렬·교체·삭제 후 재등록으로 같은 키의 기간 쓰임·예약·공간 중지를 지우지 못한다. 옛 키와 새 키를 안전하게 대조할 수 없으면 해당 재등록을 막는다. 삭제한 키의 지문 보관 범위·기간은 ADR-0228 D4를 따른다. 발급·회수, 청구 조직·순서·한도 방식·금액·쓸 곳 변경, 공간 사용 중지·해제는 해당 쓰기와 같은 거래에 공간·대상 참조·변경자·시각·변경 전후 값을 남긴다.

### D2. 사람과 키의 장부에서 예약하고 정산한다

팀 키의 처음 값인 「자유롭게」에서는 사람 한도를 판정하지 않는다. 공간 전체 월 상한을 넣었으면 먼저 확인하고, 해당 쓰임을 켠 기본·예비 키 차례에서 키별 한도를 본다. 「사람별 한도」에서는 그보다 먼저 발급 키와 그 사람의 남은 월 한도를 확인한다. 두 방식 모두 [ADR-0135 증보 D1](0135-provider-cascade-quota-probe.md#model-key-selection)의 다섯 경우에 따라 쓰임을 기록한다.

| 호출 | 장부에 붙일 몫 |
|---|---|
| 직접 호출 | 부른 사람. 개인 에이전트도 주인이 부르면 주인, 팀원 호출을 켠 뒤 동료가 부르면 동료다. |
| 허용된 위임·하위 작업·스레드 후속 답 | 처음 부른 사람 |
| 예약 실행 | 처음에는 예약을 만든 사람이다. 새 책임자가 동의하면 그 사람 몫으로 넘기고 변경을 기록한다. 활성 책임자가 없으면 시작하지 않는다. |
| 서버가 스스로 내는 호출 | D1 표에 든 네 호출은 공간 몫으로 센다. |
| 그 밖에 사람을 정할 수 없는 팀 크레딧 호출 | 바깥 신호를 포함해 전송 0회 |

사람 몫을 기록할 때는 서버가 확인한 사람을 작업에 묶고 매 모델 호출에서 확인한다. 외부 실행처의 자기 보고로 사람이나 예산을 바꿀 수 없다.

기간은 **공간의 시간대로 매달 1일 0시**에 새로 센다. 작업에서 모델을 한 번 부를 때마다 단가표와 입력·출력 상한·캐시·도구 등 적용할 비용으로 최대 어림액을 구하고, 전송할 요청에도 같은 출력 상한을 건다. 키 한도·사람 한도·작업 예산·공간 예산 중 하나라도 적용되면 최대액을 모르는 모델은 보내지 않는다. 선택한 방식에서 적용하는 한도·예산과 후보 키를 같은 거래에서 검사하고, 모두에 여유가 있을 때만 한 시도의 최대액을 예약한다. 장부를 읽거나 예약할 수 없으면 전송 0회다.

| 전송 전 비교(이번 요청의 최대액 기준) | 판단 |
|---|---|
| 사람 한도·작업 또는 공간 예산이 찼거나 남은 몫으로 예약 불가 | 다음 원본을 보지 않는다. 공간 전체 월 상한에 닿으면 팀 전체의 팀 키 사용을 멈추고 관리자에게 알린다. 사람 한도 소진 시 그 사람의 팀 크레딧만 멈추고 한도 올리기 요청 단추를 보인다. |
| 후보 키의 끝난 쓰임 ≥ 그 키의 선택 한도 | 허용된 다음 후보를 심사한다. 고정·종전 전용은 멈춘다. 선택 한도 0도 적용한다. |
| 끝난 쓰임 < 후보 한도이나 최대액 > 후보 한도 − 끝난 쓰임 | 이번 요청만 같은 종류의 다음 허용 후보(개인 키 또는 팀 원본)로 넘긴다. 현재 키의 쓰임은 늘지 않는다. 건너뛴 키의 전송·예약은 0건이다. |
| 끝난 쓰임만 빼면 들어가지만 묶인 불명 최대액이나 정상 예약을 빼면 부족 | 현재 요청을 멈춘다. 다른 후보로 넘기지 않는다. 불명 때문이면 「확인되지 않은 요청의 금액이 묶여 있음」을 남긴다. |
| 끝난 쓰임·불명 금액·정상 예약을 각각 한 번 뺀 뒤 남은 몫 ≥ 최대액 | 이번 몫을 잡고 보낸다. 남은 몫과 같아도 들어간다. |

넘어가는 사유에는 이 공간의 끝난 쓰임만 쓴다. 확인된 금액을 끝난 쓰임에 넣는다. 불명 금액은 확인할 때까지 예약으로만 센다(6번). 보내기 전에 묶인 금액과 보내고 난 뒤의 오류를 선택 한도 도달로 바꾸지 않는다. 선택 한도가 없는 원본은 제공자가 처리·청구 전 잔액 부족으로 거절한 경우에만 다음 원본을 본다. 금액 판정 전에는 ADR-0135 D2의 요청자·키별 정지를 먼저 적용한다.

1. **시도당 전송권 한 번.** 공간·작업·호출 차례·시도 번호로 중복을 가른다. 서버는 요청자(예약이면 책임자)·호출 에이전트·발급 키 참조(썼을 때)·팀 원본 참조·실제 하위 키 참조(있을 때)·개인 키 참조(썼을 때)·비용 주체를 구별해 기록한다. 건너뛴 후보·전환 사유, 모델·단가표 버전·기간·전송 당시 한도 방식·발급 상태(발급한 경우)와 적용 한도의 버전·예약액도 같은 시도에 묶는다. 같은 요청에는 기존 상태를 돌려주고 워커 하나만 전송권을 쓴다. 재시작이나 클라이언트 연결 종료는 재전송·예약 해제의 근거가 되지 않는다.
2. **같은 사용 기록은 한 번만 정산.** 사용량과 실제 금액을 예약 기간에 붙이고 같은 거래에서 예약을 사용액으로 바꿔 차액을 푼다. 다음 달에 끝나도 기간은 그대로다. 미전송·처리 전 미청구를 확인하면 풀고, 허용된 새 시도는 새 번호로 예약한다. 실제 사용이 예약보다 크면 차액까지 기록하고 한도가 회복될 때까지 새 전송을 막는다. 이미 보낸 뒤 사용액을 잃으면 불명으로 둔다.
3. **금액과 요청 수를 구별.** 구독을 물린 팀 에이전트는 사람별 동시 1건·지난 60분에 20건에서 시작하고 관리자가 고친다. 차례와 요청 수를 표시하고 구독료·기계 비용을 모델 사용액에 합치지 않는다. 같은 로그인에 붙은 에이전트를 합쳐 사람별로 지난 60분의 실행 횟수와 현재 동시 실행 수를 센다. 예약은 책임자, 위임은 처음 부른 사람의 횟수다. 주인이 팀원 호출을 켠 개인 구독에는 사람별 횟수·동시 실행 제한을 따로 두지 않는다. ADR-0164의 작업·팀 예산이 닫히면 작업물을 보존한다. 모델 선택 한도로 제품 크레딧을 두 번 차감하지 않는다. 직접 넣은 개인 키의 종량 호출에 금액 한도가 전혀 없고 단가만 없으면 시도·사용량을 남기고 답에 「금액 모름」을 표시한다.
4. **답이 오지 않은 시도는 그 요청자의 그 키만 15분 쉰다.** 금액을 예약해 보낸 뒤 처리 여부나 사용액을 모르는 시도만 불명으로 센다. 팀 비용이면 쓰임을 맡은 사람과 실제 팀 원본 참조에 묶어 세고, 같은 원본의 발급 키나 하위 키를 재발급해도 건수와 정지는 이어진다. 정상 진행 중인 예약은 금액 비교에만 넣는다. 새 불명 기록 때부터 15분, 같은 기록을 다시 읽어도 연장하지 않는다. 쉬는 동안 그 키 차례에서 멈추고 다른 후보를 열지 않는다. 15분이 지나면 불명이 4건에 이르지 않은 새 요청만 그 키의 권한·여유를 다시 본다. 이미 멈춘 작업의 재전송은 0회다.
5. **불명 4건이면 확인할 때까지 멈춘다.** 같은 공간·요청자·키에 아직 묶인 불명이 넷이 되면 그 요청자의 그 키만 확인 대상으로 남긴다. 팀 원본을 함께 쓰는 다른 사람, 해당 요청자가 별도로 지정한 다른 정상 키는 각자 판정한다. 멈춘 요청은 다른 후보로 넘기지 않는다. 자기 키는 본인, 팀 키는 공간 주인·관리자가 청구 근거를 확인해 닫는다. 15분 경과나 금액 정산만으로 확인 정지를 해제하지 않는다. 미결 금액이 모두 닫혔어도 같은 권한자가 그 요청자·키의 정지를 따로 확인해 닫아야 한다. 확인 뒤 미결이 4건 미만이고 쉼이 끝난 새 요청부터 다시 심사한다.
6. **불명 금액은 확인할 때까지 묶어 둔다.** 24시간이 지나도 예약 최대액은 원래 기간의 그 키와 적용된 예산에 묶인 채 남는다. 시간 경과로 사용액을 올리거나 예약을 풀지 않는다. 이 금액 때문에 새 요청을 예약할 수 없으면 다음 키로 넘기지 않는다.

   공간 주인·관리자는 자기 공간의 「확인 안 된 요청」 목록에서 묶인 금액과 시각을 본다. 팀 키는 그 목록에서 청구 근거를 확인해 손으로 닫을 수 있다. 직접 넣은 개인 키는 키 주인이 확인해 닫는다. 실제 사용액(미청구면 0)을 원래 기간에 적고 예약 해제·미결 건수 감소를 한 거래로 끝낸다. 시도·처리 주체·근거를 감사에 남긴다. 같은 확인이 겹쳐도 정산은 한 번이고 재전송은 0회다.

   묶인 금액 때문에 요청이 처음 멈추거나 한 요청자의 그 키에 불명이 4건 쌓여 멈추면, 팀 키는 공간 주인·관리자에게, 직접 넣은 개인 키는 키 주인에게 한 번 알린다. 묶인 금액은 원래 기간의 한도에서만 뺀다. 청구 근거를 얻지 못하면 그 기간이 끝날 때까지 금액이 묶이며, 새 기간의 한도에서는 빼지 않는다.

### D3. 답과 비용 장부를 읽는 사람

답 아래에는 실제 연결 종류, 전환 사유와 비용 주체를 붙인다. 팀 크레딧의 쓰임을 맡은 사람은 아래 표의 명부 권한으로 표시한다. 전환 사유는 「전환 없음 / 끝난 쓰임으로 판단한 후보 키 한도 도달 / 제공자가 확인한 처리 전 잔액 없음」으로 닫는다. 여러 후보를 건너뛰었으면 개인 키 주인은 자기 키의 사유를 차례로 보고 다른 독자는 마지막 사유만 본다. 답 없이 멈추면 작업에 멈춘 사유만 남긴다. 특히 묶인 금액은 전환 사유나 성공 영수증을 만들지 않는다.

| 읽는 사람과 자리 | 서버가 돌려주는 값 |
|---|---|
| 답을 읽을 수 있는 사람 | 실제 연결 종류(개인 키·팀 키·구독 등), 전환 사유, 부담 구분. 팀 비용이면 독자가 명부에서 볼 수 있는 당시 호출자·예약 책임자만 이름을 표시한다. 명부에서 볼 수 없으면 「팀 크레딧」만 표시한다. 개인 키 주인은 자기 키의 별칭·부담 계정도 본다. 다른 독자에게는 남의 별칭·청구 계정·금액·원본/발급 참조·후보 순번이나 수를 주지 않는다. |
| 답을 읽을 수 없는 사람 | 답·영수증·존재를 알리는 개수 모두 0건. 비용 관리 권한은 답 읽기 권한을 열지 않는다. |
| 자기 사용 장부를 읽는 사람 | 자기 개인 키의 쓰임과 자기 몫으로 기록된 팀 부담을 구별해 본다. 「사람별 한도」에서는 남은 한도도 본다. 개인 에이전트의 주인은 자기 에이전트를 누가 언제 몇 번 불렀는지 사람별 작업 수와 호출 시각으로 본다. 주인의 구독 한도에 닿아 멈추면 주인에게 알린다. |
| 공간 주인·관리자의 팀 비용 장부 | 「자유롭게」와 「사람별 한도」 모두 팀이 낸 몫만 사람별 금액·연결 종류·마지막 전환 사유로 묶는다. 사람의 개인 지출·대화 참조·개인 키 정보는 주지 않는다. |

10월 30일 증보 D6의 주인별 합계는 종전 자료다. 새 사람별 합계는 전송 당시 요청자·책임자 기록이 있는 팀 비용부터 센다. 에이전트별 비용 응답·요약·내보내기는 10월 30일 D1의 공동/개인을 에이전트의 팀/개인 분류 칸으로 가른다. `callable_by`는 호출 범위에만 쓴다. 팀원 호출을 켠 개인 에이전트도 개인 줄이다. 일반 멤버에게는 팀 줄과 자기 개인 줄만 돌려준다. 게스트는 기존 공유 채널의 명부 범위 안에서 같은 필터를 적용한다. 남의 개인 줄은 행·건수·합계에 넣지 않고 숨긴 수도 주지 않는다.

10월 30일 D1대로 공간 주인·관리자는 에이전트별 비용 응답·요약·내보내기에서 공간의 모든 팀·개인 줄을 읽는다. 다른 사람의 개인 키나 구독으로 답한 개인 에이전트의 작업 수·토큰·어림 금액도 포함한다. 비용 읽기 권한으로 대화 내용이나 키 원문을 볼 수 없다. 사람별 팀 비용 장부에는 팀이 낸 몫만 들어간다.

답 표시는 읽을 때 현재 권한으로 만들고 개인별 값을 메시지 본문·공용 이벤트에 복제하지 않는다. 금액을 볼 수 있는 답 아래와 키별·사람별 장부에는 확인되지 않아 묶인 예약액과 확인된 사용액을 구별해 보인다. 답이 없으면 장부에만 남는다.

로5에서 팀 비용을 고를 때, 로17에서 한도를 저장하기 전, 아18에서 사유를 펼칠 때에는 「이 공간에서 쓴 금액의 어림이에요. 같은 키를 다른 곳에서도 쓰면 실제 금액과 다를 수 있어요.」라고 보인다. 한도를 정할 때에는 하루 뒤에도 확인 전까지 금액이 묶이며 그 때문에 다음 키로 넘어갈 수 없음을 알린다. 키 원문·지문·제공자 오류 원문은 답·오류·감사·로그에 넣지 않는다.

| 위협 | 막는 장치 |
|---|---|
| 에이전트·원본·재발급을 바꿀 때 생기는 초과 지출 | 「사람별 한도」에서는 원본을 바꾸어도 같은 사람·같은 기간의 장부 사용, 실제 모델 호출 전 최대액 예약, 작업·공간 예산과 한 거래에서 검사 |
| 「자유롭게」에서 한 사람이 팀 비용을 많이 씀 | 받아들임 — 남는 막이: 관리자가 사람별 쓰임을 본다. 공간 전체 월 상한을 넣으면 팀 전체가 그 금액에서 멈추고 관리자에게 알린다. 관리자는 「사람별 한도」로 바꿀 수 있다. |
| 다른 공간에 대한 장부 쓰기·키 사용 | 작업에서 확인한 공간·사람·참조 대조, FORCE RLS, 실제 워커의 장부 직접 쓰기 차단 |
| 같은 사용액의 중복·누락 | 시도별 전송권, 사용 기록별 한 번의 정산, 불명 금액 묶음과 중복 정산 차단 |
| 확인이 늦어 키의 남은 한도를 오래 쓸 수 없음 | 받아들임 — 남는 막이: 관리자가 미결 목록을 보고 팀 키의 청구 근거를 확인해 닫는다. 개인 키는 본인이 확인해 닫는다. 청구 근거를 얻지 못하면 금액은 그 달 끝까지 묶인다. 새 달의 한도에는 넘어가지 않는다. |
| 순번 변경·복원 뒤 옛 권한으로 사용 | 순번과 독립된 원본 참조, 복원 뒤 최신 회수·확인 정지·예약 장부 대조 전 새 전송 차단 |
| 관리자가 다른 사람의 개인 에이전트 쓰임까지 볼 수 있음 | 받아들임 — 남는 막이: 에이전트별 작업 수·토큰·어림 금액은 볼 수 있지만 대화 내용·키 원문은 비용 응답에 없다. 팀 비용 장부는 팀 부담만 집계한다. |
| 결제 정보와 대화 노출 | 현재 답 독자 검사, 본인·팀 부담을 나눈 장부 응답, 요약·내보내기에도 같은 권한 적용 |

| 기각한 대안 | 이유 |
|---|---|
| 제공자 하위 키만 발급해 사람별 한도 처리 | 원본을 여럿 써도 사람별 한도는 하나다. 하위 키 지원 여부와 무관하게 서버에서 동시 예약을 막아야 한다. |
| 회사별 금액을 키마다 복사하거나 제공자 잔액으로 표시 | 같은 조직의 잔액이 여러 번 잡히고, 이 공간 밖에서 쓴 금액을 알 수 없다. |
| 완료 뒤에만 차감하거나 청구 근거 없이 불명 예약을 0원으로 해제 | 동시에 마지막 몫을 쓸 수 있고, 처리 여부가 불명인 사용이 사라진다. |

### 구현 칸의 수용 기준

| 칸 | 그 분기가 빠지면 실패해야 할 관찰값 |
|---|---|
| 로7 · 발급·회수(ADR-0228 로7) | 「사람별 한도」에서 발급을 켜면 기존 사람 멤버와 나중에 들어온 멤버는 각자 한도를 받고 게스트·에이전트는 받지 않는다. 같은 발급을 반복해도 잔액은 하나다. 개인별 조정은 그 사람에게만 적용한다. 탈퇴 뒤 그 발급 키·직접 넣은 키로 나가는 호출은 0건이고 지난 예약은 한 번 정산된다. 팀원 응답과 내 컴퓨터에 내려간 키 원문은 0개다. |
| 로7 · 팀 키의 처음 값 | 공간 팀 키를 등록하지 않은 공간에는 「내 키」와 「팀 키」가 보이고 팀 키 자리에 「서버 설정에서 온 팀 키」가 표시된다. 요약을 부르면 기존 설치 키 전송 1회, 새 발급 0건이다. 공간 팀 키를 사람별 월 한도 없이 등록하면 「자유롭게」로 저장된다. 공간 전체 월 상한을 비운 채 두 사람이 한 번씩 부르면 사람 한도 검사 0회, 관리자의 사람별 장부에는 각 1건이다. |
| 로16 · 개인 키와 공간 금고 | 주인이 팀원 호출을 켜지 않은 개인 키를 동료가 부르면 워커에서도 전송 0회다. 같은 등록 두 번에 키 1개, 동시 정렬 뒤 중복·누락 0개다. 종전 배정의 주인·참조·부담 조직이 보존된다. 재정렬·재등록해도 쓰임·공간 중지는 이어진다. 개인 키 9번째, 다른 공간의 관리자 쓰기, 관리자의 남의 개인 키 삭제를 각각 거절한다. 개인 키에 목록 밖 주소, 팀 키에 서버 안쪽 주소를 넣으면 전송 0회다. |
| 로17 · 설정 | 웹·데스크탑에서 저장하고 다시 열면 서버의 순번·한도·쓰임·청구 조직과 같다. 청구 조직 없는 등록은 거절하고 같은 조직은 공유 잔액, 관계 미상은 확인 필요로 보인다. 키마다 팀 에이전트 답·저절로 도는 일·음성 받아쓰기가 처음 모두 켜져 있다. 하나씩 끄고 다시 열면 그 쓰임만 해당 키 전송 0회이고, 나머지 두 쓰임과 다른 키의 설정은 그대로다. 한도 방식·금액·쓸 곳과 순서·공간 중지·해제의 허용된 변경마다 감사 1건이 남는다. |
| 로18 · 공간 전체 월 상한 | 「자유롭게」에서 공간 전체 월 상한 10, 쓴 금액 8일 때 두 사람이 최대액 2인 요청을 동시에 보내면 하나만 예약된다. 실제액 2로 정산하면 팀 전체의 팀 키 전송은 0회이고 관리자에게 알림이 간다. 다른 팀 원본이나 설치 키로 넘긴 횟수도 0회다. |
| 로18 · 사람과 원본 | 「사람별 한도」에서 한 사람의 팀·개인 에이전트가 다른 원본으로 마지막 몫을 동시에 요청하면 예약 성공은 한 건이다. 사람 한도 10·끝난 쓰임 8에서 최대액 2는 들어가고 2.4는 모든 원본에서 전송 0회다. 예약 비용은 처음에는 만든 사람, 인수 동의 뒤에는 새 책임자 한도에만 붙는다. 동의 전 새 책임자 차감은 0건이고 활성 책임자가 없으면 전송 0회다. 서버가 스스로 낸 채널 요약 비용은 공간 몫 1건·사람 몫 0건이고 공간 상한이 차면 전송 0회다. 허용된 위임으로 다른 에이전트가 답해도 처음 부른 사람 한도에만 1건, 사람을 정할 수 없는 바깥 신호는 전송 0회다. 팀 크레딧을 쓰는 개인 에이전트의 글이 팀 에이전트를 부른 경우에도 전송 0회다. 실제 워커의 다른 공간 예약·정산은 각각 0건이다. |
| 로18 · 후보 키와 기간 | 사람·예산 여유가 있을 때 원본 선택 한도 10·끝난 쓰임 8에서 최대액 2는 들어간다. 2.4면 원본만 건너뛰고 쓰임은 8이다. 선택 한도 0과 없음은 서로 다르다. 공간의 월초 0시 직전 예약을 직후 두 번 정산해도 지난달에 한 번만 붙고, 직후 새 요청은 새달 몫을 쓴다. |
| 로18 · 단가와 묶인 금액 | 단가 없는 경로에 사람·키·작업·공간 상한을 하나씩 걸면 각각 전송 0회다. 선택 한도 10·끝난 쓰임 6·묶인 최대액 합계 3에서 새 최대액 2는 쉼이 끝나도 멈추고 다음 후보 심사 0회다. 키 한도를 12로 올리고 작업 또는 공간 상한을 10으로 두어도 전송 0회다. 정상 예약 때문에만 모자라도 다음 후보로 넘기지 않는다. |
| 로18 · 15분과 불명 4건 | 금액에 여유가 있으면 정상 진행 중인 예약 둘은 불명 0건이고 셋째 요청도 1회 나간다. 불명 1~3건이면 마지막 불명부터 15분 직전에 현재·다음 키 전송 0회, 15분이 되는 때와 직후 같은 키의 새 요청 1회다. 4건이면 15분 뒤에도 그 사람의 현재·다음 키 전송 0회, 다른 사람의 같은 팀 키와 그 요청자가 따로 지정한 정상 키는 각각 1회다. 4건으로 처음 멈출 때 팀 키는 공간 주인·관리자에게, 직접 넣은 개인 키는 키 주인에게 한 번 알린다. 미결 4건을 모두 정산한 뒤에도 확인 전 그 키의 전송은 0회다. 권한 밖 확인은 거절한다. 개인 키는 본인, 팀 키는 공간 주인·관리자가 요청자·키의 정지를 확인해 닫고 여유가 있으면 새 요청 1회, 멈춘 작업의 재전송 0회다. |
| 로18 · 24시간 직전·직후 | 팀 원본 한도 10·끝난 쓰임 8·불명 예약 2(1건)에서 새 요청의 최대액은 2다. 24시간 직전·정각·직후 모두 사용액 8·예약 2·미결 1건이고 다음 후보 심사·재전송은 0회다. 묶인 2 때문에 처음 멈출 때 공간 주인·관리자에게 알림이 한 번 가고, 같은 사유로 다시 멈춰도 추가 알림은 0건이다. 관리자의 「확인 안 된 요청」 목록에 1건이 남는다. 달이 바뀐 직후에도 지난달에 2가 묶여 있으면 새 요청은 그 2를 빼지 않고 새 달 한도로 판정한다. 관리자가 실제액 1을 확인해 두 번 닫아도 원래 기간의 사용액은 9, 예약·미결은 0, 종료 감사는 1건이다. 미청구로 확인한 경우 사용액은 8이다. |
| 아18 · 답과 팀 부담 장부 | 명부에서 서로 보이는 팀원 둘이 같은 개인 에이전트를 팀 비용으로 부르면 두 답에 쓰임을 맡은 사람이 보이고 사람별 합계도 갈린다. 주인 개인 키·구독으로 답한 몫은 팀 합계에 0이다. 전환 없음과 두 전환 사유의 실제 연결·비용 주체는 같은 시도의 장부와 같다. 불명 금액으로 멈춘 요청은 해당 사유만 있고 성공 영수증·전환 기록은 0건이다. 비독자의 답 응답은 0건, 다른 독자의 응답에는 남의 계정명·금액이 없다. 예약 책임자가 게스트 독자의 명부에 없으면 이름 없이 「팀 크레딧」만 보인다. 답·오류·감사·로그의 키 원문·지문·제공자 오류 원문은 0건이다. 금액을 볼 수 있는 장부에서 불명 예약은 확인된 사용액과 따로 보인다. 팀 비용 화면·내보내기에는 개인 지출·대화 참조가 없다. |
| 아18 · 에이전트별 비용 응답 | 팀원 호출을 켠 개인 에이전트가 주인 키로 답해도 일반 멤버의 비용 응답에서 그 줄·건수·금액은 모두 빠지고 숨긴 수도 없다. 주인에게는 그 줄의 작업 1건과 토큰·어림 금액이 보인다. 공간 주인·관리자에게도 그 개인 줄의 작업 1건·토큰·어림 금액이 보인다. 비용 응답·요약·내보내기 어디에도 대화 내용·키 원문은 없다. 같은 에이전트가 팀 크레딧으로 답한 몫만 팀 비용 장부에 해당 사람의 금액으로 잡힌다. |

발급·회수는 ADR-0228 로7 한 칸에서 확인한다. 로16·로17·로18·아18의 정본은 이 증보다.

<a id="model-key-owner-decisions"></a>

### 정해진 것(2026-12-03)

| 항목 | 정해진 값 |
|---|---|
| 키의 표시와 등록 | 「내 키」와 「팀 키」로 보인다. 서버 설정에서 온 팀 키도 팀 키 자리에 보인다. 따로 등록하지 않은 공간의 팀 에이전트는 기존 키로 계속 답한다. |
| 팀 키의 한도 | 처음은 「자유롭게」다. 사람별 쓰임은 기록하고 관리자가 본다. 관리자가 「사람별 한도」로 바꾸면 사람별 발급 키와 월 한도를 적용한다. |
| 「자유롭게」의 공간 전체 월 상한 | 비워 둘 수 있다. 금액을 넣으면 그 금액에서 팀 전체의 팀 키 사용을 멈추고 관리자에게 알린다. |
| 팀 키마다 쓸 곳 | 팀 에이전트 답·저절로 도는 일·음성 받아쓰기를 각각 켜고 끈다. 처음에는 셋 다 켠다. |
| 팀 한도를 다 쓴 에이전트 | 정해 둔 이용권으로만 답한다. 부른 사람의 키로 같은 에이전트를 다시 부르는 길은 이번에 열지 않는다. 한도 올리기를 요청하거나 자기 개인 에이전트를 쓸 수 있다. |
| 사람 없이 도는 일과 예약 | 서버가 스스로 낸 일은 공간 몫으로 센다. 예약은 만든 사람이 맡고 새 책임자가 동의해야 비용을 넘긴다. |
| 확인 안 된 요청 | 하루 뒤에도 금액을 묶어 둔다. 묶인 금액은 다음 키를 여는 사유가 아니다. 목록과 수동 확인은 D2 6번을 따른다. |
| 후보 키의 남은 한도보다 이번 최대액만 큼 | 이번 요청만 같은 종류의 다음 허용 후보를 본다. 앞선 예약 때문에 부족하면 멈춘다. |
| 미전송 또는 처리·청구 전 거절이 확인된 429 | 같은 키로 기존 횟수까지 재시도한다. 매 시도 권한과 예산을 다시 본다. |
| 앱에서 읽은 자료 | 목적지·비용 주체·키 종류·팀 원본·실행 자리가 바뀌면 다시 동의를 받는다. 이미 앱을 읽은 작업은 키가 소진되면 끝낸다. |
| 금액 상한이 전혀 없는 개인 키에 단가만 없음 | 사용량을 남기고 답에 「금액 모름」을 표시한다. |
| 한도의 단위와 범위 | 화면은 USD, 저장·계산은 정수 micro-USD(1 USD = 1,000,000), 입력은 0~1,000,000 USD다. 최대 어림액은 올림하고 한도 없음은 별도 값이다. 관리형 원화 환산은 [ADR-0164](0164-managed-cloud-credit-billing.md)를 따른다. |
| 비용 읽기 | 공간 주인·관리자는 개인 에이전트를 포함해 모든 에이전트의 쓰임을 본다. 사람별 팀 비용 화면은 팀 부담 금액·연결 종류·마지막 전환 사유만 보여 준다. |
| 실제 답의 키 전환·새 개인 키 차례 | 각각 끈 채 시작하고 검증에서 켠다. |
| 구독 사용 | 같은 로그인에 붙은 팀 에이전트는 사람별 요청 수·동시 실행 수를 합쳐 센다. 주인이 팀원 호출을 켠 개인 구독에는 사람별 제한을 따로 두지 않는다. |

**되돌리기.** 발급 키 사용·새 개인 키 사슬·실제 전환을 끄고 전송 직전 다시 확인한다. 발급을 끄면 새 발급·공간 팀 키 전송은 0건이다. 공간에 팀 키를 따로 등록하지 않았다면 [D1](#team-key-defaults)대로 서버 설정에서 온 팀 키로 기존 호출을 계속한다. 공간 팀 키에서 막힌 요청은 설치 키로 넘기지 않는다. 종전 전용·고정은 원래 참조 하나로만 동작한다. 발급을 켜기 전에 지금 쓰는 팀 모델의 단가가 단가표에 있는지 확인한다. 단가 부족으로 막힌 팀 호출은 단가와 최대액을 확인한 뒤 재개한다. 모델 사용 전체를 끈 동안에도 회수·공간 중지·미결 정산을 계속한다. 새 쓰기 전에는 옛 행을 대조한 뒤 이전 읽기로 돌아간다. 새 쓰기가 생긴 뒤에는 종전 배정과 새 발급·최신 회수·예약·확인 정지를 모두 읽는 판까지만 되돌린다. 복원 장부가 실제 시도와 맞을 때까지 새 전송은 닫는다.

---

<a id="model-key-ledger-unknown"></a>

## 증보 2026-12-13 — 응답을 잃은 예약을 불명 예약으로 옮기는 장부 함수 (#7119)

- Status: **Accepted** (owner 승인 2026-12-13 09:53 — 보안 경계 물음 Q5 「전부 추천대로 진행해줘」). 장부 전용 DB 역할이 부를 수 있는 함수가 하나 늘어 보안 경계가 바뀌므로, [ADR-0100](0100-decision-governance.md)에 따라 이 Accepted가 구현 PR(#7124)의 머지 조건이다.
- 관계: 2026-12-02 증보 [D1](#model-key-accounting)의 장부 쓰기 경계, D2 4번(답이 오지 않은 시도) · 6번(불명 금액은 확인할 때까지 묶어 둔다), 구현 칸 로18 ②.

### 무엇이 달라지나

D1은 「기존 워커의 RLS 예외에 장부 직접 쓰기 권한을 더하지 않는다. 작업·시도에 묶인 예약·정산만 허용」한다고 정했다. 그 허용은 장부 전용 워커 역할 `momo_key_ledger_worker`가 실행 권한을 가진, 작업·시도에 묶인 SECURITY DEFINER 함수 넷(`model_key_ledger_reserve` · `model_key_ledger_settle` · `model_key_ledger_release` · `model_key_ledger_period_state`, `server/Migrations/232_model_key_ledger.sql`의 `model-key-ledger-lockdown` 블록)으로 구현돼 있다. 이 증보는 그 집합에 **다섯째 함수 `model_key_ledger_mark_unknown(uuid, uuid, uuid)` 하나**를 더한다. 기간 경계만 계산하는 `model_key_ledger_period_bounds`(`momo_app`도 실행한다)는 그대로다.

| 무엇 | 전 | 후 |
|---|---|---|
| 장부 워커 역할이 부르는 작업·시도에 묶인 정의자 함수 | 넷(예약 · 정산 · 해제 · 기간 상태) | 다섯(+ 진행 중 예약을 불명 예약으로 옮기기) |
| 보낸 뒤 처리 여부나 사용액을 모르게 된 시도 | D2 4·6이 정한 「불명 예약」 칸으로 옮기는 장부 길이 없다 | 그 시도가 예약한 기간의 잔액 안에서 진행 중 예약(`active_reserved`)을 불명 예약(`unknown_reserved`)으로 한 번만 옮긴다 |

### 왜

D2 4·6은 응답을 잃은 시도의 예약 최대액을 원래 기간의 그 키·예산에 묶어 두고, 시간 경과나 달 바뀜으로 풀거나 새 기간에 넘기지 않는다고 정했다. 이 옮김을 워커 코드의 표 직접 쓰기로 하면 D1의 「실제 워커의 장부 직접 쓰기 차단」이 깨진다. 그래서 예약·정산과 같은 꼴의 좁은 정의자 함수 하나로 연다. 이 길이 없으면 응답을 잃은 시도를 D2 4·6이 정한 불명 예약으로 세고 원래 기간에 묶어 둘 장부 길이 없다.

### 함수가 지키는 것

1. **공간 · 작업 · 시도가 모두 맞을 때만 움직인다.** 거래의 `app.workspace_id`와 인자의 공간이 다르면 `42501`, 작업이 그 공간 것이 아니거나 시도가 그 공간·그 작업 것이 아니면 거절하고 아무것도 바꾸지 않는다. 함수 소유자 `momo_key_ledger_definer`는 NOLOGIN · NOSUPERUSER · NOBYPASSRLS라 함수 안에서도 FORCE RLS가 걸린다.
2. **한 번만 옮긴다.** 잠금 순서는 예약·정산과 같다(키 참조 advisory 잠금 → 기간 잔액 `FOR UPDATE` → 시도 `FOR UPDATE`). 같은 시도를 동시에 두 번 불러도 옮기는 것은 한 번이고 둘째는 `already_unknown`을 돌려준다.
3. **예약한 기간 안에서만 옮긴다.** 시도의 `period_start` 잔액에서만 진행 중 예약을 빼고 불명 예약에 더한다. 호출 시각(`now()`)의 기간이 아니다. 달이 바뀐 뒤 불려도 금액은 원래 기간에 묶이고 새 기간의 잔액에서는 빼지 않는다.
4. **금액을 예약한 진행 중 시도만 옮긴다.** `reserved`이고 단가로 예약한(`priced`) 시도만 받는다. 정산·해제된 시도와 단가 없는 시도는 `55000`으로 거절하고 아무것도 바꾸지 않는다.
5. **불명이 된 시도는 그 상태에 고정된다.** 같은 migration의 트리거(`model_key_attempt_unknown_hold_trg`)가 `unknown`에서 다른 상태로 가는 모든 변경을 막는다. 그래서 기존 정산·해제 함수가 불명 금액을 진행 중 예약에서 잘못 빼거나 풀지 못한다.
6. **실행 권한은 장부 워커 역할 하나다.** 표식 블록 `model-key-ledger-unknown-lockdown`이 새 migration · `infra/rust/sql/bootstrap_roles.sql` · `infra/rust/sql/bootstrap_runtime_roles.sql` 세 곳에 같은 글로 있다. PUBLIC과 다른 실행 역할(`momo_app` · `momo_relay` · `momo_worker` · `momo_notifier` · `momo_platform_admin` · `momo_helper_read` · `momo_memory`)의 실행 권한은 0이고, 배포 워커(`momo_worker`)는 거래 안 `SET LOCAL ROLE momo_key_ledger_worker`로만 닿는다. 블록은 함수가 SECURITY DEFINER · `search_path` 고정 · NOLOGIN NOSUPERUSER NOBYPASSRLS 소유자인지 확인하고, 어긋나면 적용이 실패한다.

### 바뀌지 않는 것

- 새 표 · 새 역할 · 새 BYPASSRLS 역할은 0이다. 워커 역할들의 장부 세 표(`model_key_limit` · `model_key_period_balance` · `model_key_attempt`) 직접 권한 0은 `model-key-ledger-lockdown` 그대로다. `schema_v0.sql`과 기존 migration은 고치지 않는다. 그래서 `232_model_key_ledger.sql` 머리의 「함수 넷만 호출」 주석은 이 증보 뒤로 낡으며, 정본은 이 절이다.
- **확인 뒤 닫는 길은 이 증보 밖이다.** D2 6의 「확인 안 된 요청」 목록과 손으로 닫기(실제 사용액을 원래 기간에 적고 예약 해제 · 미결 감소를 한 거래로)는 별도 칸이다. 위 5의 고정 트리거가 `unknown`에서 나가는 모든 전이를 막으므로, 그 칸은 확인 함수 한 길만 통과시키도록 트리거를 좁히는 변경을 함께 가져오고, 그때 이 절을 다시 증보한다.
- **워커가 이 함수를 부르는 연결도 이 증보 밖이다.** #7124는 장부 함수와 역할 잠금뿐이다. 응답을 잃었다고 판단한 순간 이 함수를 부르는 워커 코드, 불명 건수 · 15분 쉼 · 4건 정지(D2 4·5)는 후속 칸이다.

### 되돌리면 빨개지는 시험

`server-rust/bins/momo-server/tests/model_key_ledger_conformance_pg.rs`의 셋은 격리 PostgreSQL 18이 필요한 `#[ignore]` 시험이라 PR CI의 기본 묶음에서는 돌지 않는다. 통합자의 격리 PG 실행이나 야간 묶음(무시된 PG 시험 전부)에서 확인한다.

| 시험 | 지키는 것 |
|---|---|
| `u1_concurrent_double_mark_moves_two_from_active_to_unknown_exactly_once` | 20번 동시 두 번 호출에서 `marked_unknown` 1 · `already_unknown` 1, 잔액은 한 번만 옮겨진다. 불명 시도에 기존 정산 · 해제를 부르면 거절된다(고정 트리거). |
| `u2_bound_two_holds_across_24h_and_is_not_charged_to_the_next_month` | 24시간 직전 · 정각 · 직후 모두 묶인 2가 남고 새 요청은 `StopBlockedByUnknownReservation` · 다음 후보 열림 없음. 지난달에 묶인 2는 새 달 한도에서 빼지 않는다. |
| `u3_real_roles_refuse_foreign_wrong_run_terminal_and_roll_back_mid_failure` | 실행 권한은 `momo_key_ledger_worker`만(`momo_app` · `momo_worker` · `momo_relay` · `momo_notifier`는 0). 다른 공간 · 다른 작업 · 남의 시도 · 정산/해제된 시도 · `momo_app` 호출 · SET ROLE 없는 워커 · 표 직접 UPDATE · 옮긴 뒤 같은 거래의 실패(롤백)까지 11건이 모두 거절되고 두 공간의 잔액 변화는 0이다. 같은 워커의 맞는 호출은 옮긴다(양성 대조). |

세 표식 블록의 글자가 어긋나면 `server-rust/bins/momo-notifier/tests/prod_role_conformance_pg.rs`의 `all_lockdown_blocks_match_between_role_files_and_latest_migration`(데이터베이스 없이 PR CI에서 돈다)이 빨개진다. 이 시험은 모든 `-- BEGIN` / `-- END` 표식 블록을 대조한다. 함수의 줄마다 되돌렸을 때의 빨강(잠금 · 중복 반환 · 고정 트리거 · 공간 대조 · 작업 일치 · 기간 · 실행 권한)은 PR #7124 본문의 「검증」이 정본이다.

---

<a id="model-key-ledger-unknown-close"></a>

## 증보 2026-12-14 — 청구 근거를 확인한 사람이 불명 시도를 한 번 닫는 장부 함수 (#7252)

- Status: **Accepted** (owner 승인 2026-12-14 — 「나머지는 정해줄 것 … 작업 진행해도 좋을 거 같아」, 독립 보안 검수 r1 PASS). 장부 정의자 함수 하나를 API 역할이 처음으로 실행하고 정의자 역할의 읽기 · 감사 쓰기 범위가 늘어 보안 경계가 바뀌므로, [ADR-0100](0100-decision-governance.md)에 따라 이 Accepted가 구현 PR(#7259)의 머지 조건이다.
- 관계: 2026-12-02 증보 [D2](#model-key-accounting) 5번(불명 4건이면 확인할 때까지 멈춘다) · 6번(불명 금액은 확인할 때까지 묶어 둔다)과 「로18 · 24시간 직전·직후」의 마지막 문장, 2026-12-13 증보 [「바뀌지 않는 것」](#model-key-ledger-unknown)의 둘째 항(확인 뒤 닫는 길은 별도 칸이며 고정 트리거를 좁히는 변경을 함께 가져온다), ADR-0228 D3. 구현 칸 로18 ④.

### 결정

- **D1. 좁은 함수 하나.** `model_key_ledger_close_unknown(공간, 작업, 시도, 근거 종류, 근거 참조, 실제액)`(`server/Migrations/240_model_key_ledger_unknown_close.sql`). 공간 값이 거래의 `app.workspace_id`와 같고, 시도가 그 공간 · 그 작업 것이며 `unknown`일 때만 움직인다. 근거가 `billed`이면 실제액을 확정액에 더하고 묶인 최대액을 불명 예약에서 뺀 뒤 시도를 `settled`로, `not_billed`이면 최대액만 빼고 `released`로 둔다. 금액은 **시도가 예약한 기간**의 잔액에서만 움직인다(호출 시각의 기간이 아니다). 잠금 순서는 예약 · 정산과 같고(키 참조 advisory 잠금 → 기간 잔액 `FOR UPDATE` → 시도 `FOR UPDATE`), 이미 닫힌 시도는 바꾸지 않고 `already_closed`를 돌려준다.
- **D2. 누가 닫나.** 닫는 사람은 거래의 `app.member_id`이고, 서버가 인증된 요청에서 묶는 `app.requester_member_id`와 같아야 한다(다르거나 비어 있으면 권한 밖과 같은 거절). 팀 키는 같은 공간의 활동 중인 사람 주인 · 관리자, 개인 키는 그 키의 주인 본인만이다(공간 주인 · 관리자도 아니다). 정지 · 삭제된 멤버와 에이전트 멤버는 역할과 상관없이 닫지 못한다. 그 밖과 근거 없음(빈 참조 · 실제액 없는 `billed` · 실제액 있는 `not_billed` · 모르는 종류)은 거절하고 아무것도 바꾸지 않는다.
- **D3. 감사는 같은 거래.** 시도 · 닫은 사람 · 근거(종류 · 참조) · 키 범위 · 기간 · 금액을 `audit_log` 한 줄(`model_key.unknown_attempt.closed`)에 남긴다. 감사가 실패하면 닫기 전체가 되돌아가 잔액 · 시도 변경은 0건이다. 키 원문 · 지문 · 공급사 응답은 0이다.
- **D4. 금액 정산과 정지 확인은 다른 일.** 이 함수는 금액만 닫는다. 요청자 · 키의 확인 정지를 풀지 않고, 새 예약 · 재전송을 하지 않는다(D2 5 「미결 금액이 모두 닫혔어도 같은 권한자가 그 요청자 · 키의 정지를 따로 확인해 닫아야 한다」 그대로).
- **D5. 고정 트리거를 좁힌다.** `model_key_attempt`에 닫은 사람 열(`unknown_closed_by`)을 더하고, 2026-12-13 증보의 고정 트리거(`model_key_attempt_unknown_hold_trg`)는 이 열을 함께 쓰는 변경만 `unknown`에서 나가게 한다. 열은 한 번만 쓰이고 `settled` · `released`에서만 값이 있다. 기존 정산 · 해제 함수는 이 열을 쓰지 않으므로 불명 시도를 계속 닫지 못한다. 세션 값이나 감사 줄처럼 다른 역할이 만들 수 있는 표식은 쓰지 않는다.
- **D6. 실행 권한.** 소유자는 장부 정의자 역할 `momo_key_ledger_definer`(NOLOGIN · NOSUPERUSER · NOBYPASSRLS), EXECUTE는 API 역할 `momo_app` 하나다. 워커 역할들(`momo_key_ledger_worker` 포함)과 PUBLIC은 0이라 자동 경로는 불명 금액을 닫지 못한다. 정의자 역할은 닫을 수 있는 사람을 판정하는 열(`workspace_membership(workspace_id, member_id, role)` · `member(id, workspace_id, kind, status, deleted_at)` · `personal_provider_link(id, workspace_id, owner_member_id)`)만 읽고, `audit_log`에는 열 단위 INSERT만 갖는다. 표식 블록 `model-key-ledger-unknown-close-lockdown`이 새 migration · `infra/rust/sql/bootstrap_roles.sql` · `infra/rust/sql/bootstrap_runtime_roles.sql` 세 곳에 같은 글로 있고, 함수의 정의자 모양 · 실행 권한 · 개인 키 표의 비밀 열 읽기 0 · 감사 읽기 0이 어긋나면 적용이 실패한다. `momo_app`이 실행하는 정의자 함수 목록(`server-rust/crates/momo-db/tests/common/mod.rs`의 `APP_EXECUTABLE_DEFINERS`)에 이 함수 한 줄이 늘었다.

### 바뀌지 않는 것

- 새 표 · 새 역할 · 새 BYPASSRLS 역할은 0이다. 워커 역할들의 장부 세 표 직접 권한 0과 `momo_app`의 장부 표 쓰기 권한(`model_key_limit` 밖은 0)은 `model-key-ledger-lockdown` 그대로다. `schema_v0.sql`과 기존 migration은 고치지 않는다.
- 공개 API · 관리자의 「확인 안 된 요청」 목록 · 정지 확인 저장은 이 증보 밖이다. 지금은 이 함수를 부르는 제품 코드가 없고, 붙일 API는 사람 주체 요청 범위 안에서 돌아야 `app.requester_member_id`가 채워진다(비면 늘 거절).

### 되돌리기

`momo_app`의 EXECUTE를 회수하면 새로 닫는 일은 0건이고, 이미 닫은 금액 · 감사는 그대로 남는다. 고정 트리거는 닫은 사람 열이 없는 변경을 계속 막으므로 불명 금액은 묶인 채 남는다.

### 되돌리면 빨개지는 시험

`server-rust/bins/momo-server/tests/model_key_ledger_conformance_pg.rs`의 둘은 격리 PostgreSQL 18이 필요한 `#[ignore]` 시험이라 통합자의 격리 PG 실행이나 야간 묶음에서 확인한다.

| 시험 | 지키는 것 |
|---|---|
| `c1_concurrent_double_close_next_month_charges_the_original_month_once` | 확정 8 · 불명 2(지난달)를 이번 달에 관리자 둘이 동시에 실제액 1로 닫으면 `closed` 1 · `already_closed` 1, 원래 달 (9, 0, 0) · `settled` · 감사 1건(닫은 사람 · 근거 일치) · 그 키의 불명 시도 0 · 이번 달 잔액 행 0. 미청구로 닫으면 (8, 0, 0) · `released`. |
| `c2_only_verified_closers_with_evidence_and_audit_failure_changes_nothing` | 실행 권한은 `momo_app`만. 감사 실패 · 팀 키의 일반 멤버 · 게스트 · 다른 공간 관리자 · 공간 값 불일치 · 닫는 사람 없음 · 요청자 다름/없음 · 정지 · 삭제 · 에이전트 관리자 · 개인 키의 공간 주인 · 관리자 · 근거 없음 넷 · 장부 워커 역할 호출까지 21건이 모두 거절되고 두 시도의 잔액 · 상태 변화와 감사는 0이다. 공간 주인(팀 키)과 키 주인(개인 키)은 닫는다(양성 대조). |

세 표식 블록의 글자가 어긋나면 `server-rust/bins/momo-notifier/tests/prod_role_conformance_pg.rs`의 `all_lockdown_blocks_match_between_role_files_and_latest_migration`이 빨개진다. 함수의 줄마다 되돌렸을 때의 빨강(닫는 사람 판정 · 요청자 대조 · 활동 중인 사람 · 이미 닫힘 반환 · 감사 · 공간 대조 · 고정 트리거 · 실행 권한)은 PR #7259 본문의 「검증」이 정본이다.

<a id="company-default-model"></a>

## 증보 2026-12-28 — 모델을 고르지 않아도 그 회사의 진짜 이름이 나간다 (#8097)

- Status: **Accepted** (2026-12-28 owner 지시 「고를려했는데 너무 어려워 … 그냥 기본을 코메토로 하고」). 새 migration · 새 API · 새 권한은 없다.
- **문제.** `agent.model`에는 늘 무언가 적혀 있어서, 아무도 고르지 않으면 우리의 자리 이름(`team-ai-default` · `hermes-agent` · `hosted-agent`)이 나갔다. Hermes와 게이트웨이는 키를 보고 답하지만 회사 API는 모르는 이름을 404로 거절한다. 그래서 회사 키만 넣고 아무것도 고르지 않은 서버에서는 코메토와 요약이 답하지 못한다.

### D1. 이름의 차례는 하나다

코메토 · 에이전트의 답 · 첫 인사 · 요약과 항목 · 주제 · 하루 정리, 그리고 `GET /v1/provider/default-ai`가 같은 함수(`momo_workspace_actions::model_name`)로 정한다.

| 차례 | 있으면 | 나가는 이름 |
|---|---|---|
| 1 | 에이전트가 고른 모델 | 그대로 |
| 2 | 「기본 AI」 행의 모델 | 그대로 |
| 3 | 연결의 주소가 아는 회사(`momo-settings/src/presets.rs`의 표) | `AGENT_MODEL`에 진짜 이름이 적혀 있으면 그 이름, 아니면 그 회사의 기본 모델 |
| 4 | 그 밖(Hermes, 모르는 게이트웨이) | 앞과 글자까지 같다 |

- `infra/.env.example`이 `AGENT_MODEL=hermes-agent`를 싣고 나가므로 「적혀 있나」가 아니라 「모델의 이름인가」로 가른다.
- 자리 이름은 아는 회사로 어느 길로도 나가지 않는다. 묻는 것을 잊은 길이 있으면 보내기 직전의 문(`WireRoutedProvider`)이 404로 끝낸다.
- 회사는 origin으로 알아본다. 팀 키가 여럿이면 키마다 그 주소의 이름으로 허용 목록과 단가를 본다.
- 운영자의 읽기는 고르지 않은 역할(`isDefault: true`)의 `modelId`에 나가는 이름을 담는다. 모르는 주소이면 지금처럼 `null`이다. 팀 고지는 바꾸지 않았다. 아무도 고르지 않은 모델은 거기서 여전히 빈다.

### D2. 기본 모델은 손으로 바꾸는 고정값이다

| 회사 | 기본 모델 |
|---|---|
| Anthropic | `claude-sonnet-5-6` |
| OpenAI | `gpt-6.2-sol` |
| xAI | `grok-4.7` |
| OpenRouter | `anthropic/claude-sonnet-5.6` |

2026-12-28에 각 회사의 공식 문서에서 확인했다(주소는 `presets.rs`). 회사의 목록을 읽어 새것을 저절로 따라가지 않는다. 새 세대는 요청의 모양을 바꾸고, 그때 멈추는 것은 사람의 대답이다.

### D3. 요청의 모양은 지금의 Claude에 맞춘다

- 지금의 모델은 적지 않아도 먼저 생각하고, 그 토큰이 `max_tokens`에 들어간다. 그래서 상한은 「보이는 글의 몫 + 생각의 몫(8,192)」이다. 코메토는 답을 기다리는 시간이 정해져 있어 생각의 몫이 1,500이다([ADR-0201 증보 2026-12-28](0201-team-ai-fast-path-for-simple-workspace-requests.md) KT). 뒤에서 도는 일(요약 · 항목 · 주제 · 정리)은 `output_config.effort: "low"`로 묻고 생각의 몫은 4,096이다. 이름으로 아는 모델에만 더한다. 글의 길이는 지금처럼 프롬프트가 정한다. 팀 키의 비용 상한은 보내기 전에 생각의 몫까지 넣은 최대 비용으로 본다. 그래서 상한이 아주 작은 공간에서는 전에 가던 답이 막힐 수 있다.
- 대화는 늘 사용자 쪽에서 끝난다. 에이전트의 말로 끝나면 이어 달라는 한 줄을 붙인다.
- **거절이나 빈 답은 다시 묻지 않는다.** 지금 있는 실패 문장으로 끝나고, 거절 앞에 쓴 반쪽은 지운다. 쓴 토큰은 원장과 하루 상한에 남는다. 요약은 그 채널을 6시간 뒤에 다시 본다. ADR-0201 증보 v4의 합치기는 거절과 상한이 아닌 빈 글에만 한 번 더 묻는다(KT3).
- **쓰다가 시간에 끊긴 답은 다시 묻지 않는다.** 에이전트의 답이 부름 하나의 전체 제한(`PROVIDER_REQUEST_TIMEOUT_MS`, 기본 120초)에 걸리면, 쓰던 데까지 남기고 실패로 표시한다. 다시 물어도 같은 길이를 쓰다 같은 자리에서 끊긴다. 원장에는 그 요청의 상한을 어림으로 적는다. 한 글자도 오기 전에 끊긴 것은 전처럼 다시 묻는다.
- api.openai.com의 생각하는 모델에는 `max_tokens` 대신 `max_completion_tokens`를 보낸다. 그 밖의 `/chat/completions` 요청은 바뀌지 않는다.

### 한계

- OpenAI의 API 키로 바로 붙은 서버에서는 도구를 싣는 답이 아직 나가지 못한다. 공식 문서에 따르면 기본 모델은 도구를 Responses API에서만 받는다. 코메토는 늘 도구를 싣고, 보통 에이전트는 켜 둔 도구가 있으면 첫 인사까지 싣는다. 요약 · 항목 · 주제 · 정리에는 도구가 없다.
- OpenRouter는 생각한 토큰도 `max_tokens`에 넣는다(<https://openrouter.ai/docs/use-cases/reasoning-tokens>, 2026-12-28 확인). `/chat/completions` 요청은 바꾸지 않으므로 이 길에는 생각의 몫이 없고, 기본 모델이 생각만 하다 빈 답으로 끝날 수 있다. 하루 정리(40) · 주제(400) · 요약(800)이 더 그렇고 에이전트의 답(1,024)도 그럴 수 있다. xAI는 Responses의 상한이 보이는 글에만 걸린다고 적었고, `/chat/completions`의 상한은 문서에서 찾지 못했다.
- 코메토의 한 번 부름은 40초에 끊긴다. 상한 3,000토큰을 그 안에 쓰려면 초당 75토큰이 필요하고, 실제 속도는 재지 못했다. 그보다 느린 모델의 긴 답은 전처럼 오지 않는다.
- 답이 실제로 나가는 이름을 말하려면 `AGENT_MODEL`을 api와 worker에 같은 값으로 준다. compose는 env 파일의 한 값을 둘에 넘긴다.
- 실제 회사와의 왕복은 runtime-unverified다.

## 증보 2026-12-30 — 기본과 전용 코메토의 예약과 사용량 (#8097)

- Status: **Accepted** (2026-12-30). 12월 2일 증보 D1~D3에 [ADR-0249](0249-dedicated-cometto.md) 5절을 적용한다.

- OAuth·환경 키·팀 키 모두 전송 전에 팀 AI 한도를 예약한다. 팀 키는 같은 거래에서 `model_key_attempt`도 예약한다. 게스트의 팀 키는 발급 없이 공간 몫이다.
- 팀 AI의 UTC 일·월과 키의 공간 시간대 월을 나눈다. 전송 표시 전 임대 만료는 해제하고, 표시 뒤 불명은 12월 13·14일 증보처럼 원래 기간에 묶는다. 재전송·어림값 없이 확인된 실패 비용도 한 번만 정산한다.
- 멤버별로 도우미는 나눈 쪽에, 합치기는 답한 쪽에 더한다. 자식은 부모에 거듭 더하지 않는다. 내보낸 뒤에도 설정과 답 상세는 같은 원장을 읽는다.

### 되돌리면 빨개지는 시험

- ADR-0249 R10에서 입력 10에 추론 2를 포함한 출력 5와 출력 3·별도 추론 2는 모두 15다. 관리자 확인과 늦은 완료가 겹쳐도 정산은 한 번이다.

<a id="team-key-expiry"></a>
## 증보 2026-12-31 — 설치 팀 키 만료 확인

**Accepted** (2026-12-31, 독립 검수 반영 · #8591)

「누를 때만」의 예외는 하루 한 번의 만료 확인뿐이에요. 워커가 복원 대조를 거친 뒤, 주소가 정확히 `https://openrouter.ai/api/v1`인 설치의 팀 기본 키와 켜 둔 예비 키를 확인해요. 만료 시각을 아직 모르는 키와 이레 안에 끝나는 키(이미 끝난 키 포함)에만 `GET /key`를 한 번 보내요. 잔액이나 모델 목록을 읽거나 모델을 부르지 않고, 예약과 정산도 하지 않아요.

사람이 누른 연결 확인과 자동 확인 모두 같은 키에서 성공한 답에 올바른 만료 시각이 있을 때만 날짜를 바꿔요. 실패하거나 날짜가 빠져도 마지막 날짜를 유지해요. 다음 자동 확인은 하루 뒤이고, 429가 오면 회사가 요청한 시간만큼 더 기다려요. 키를 바꾸면 이전 날짜와 확인 시각을 비워요.

그 키를 바꿀 수 있는 설치 운영자만 알림을 받아요. 이레 전부터 보이고 만료 뒤에도 키를 바꿀 때까지 남아요. 환경값으로만 넣은 키는 알림이 없어요. 이레 밖의 날짜를 회사에서 앞당겼다면 사람이 다시 확인하기 전까지 변경을 모를 수 있어요.
