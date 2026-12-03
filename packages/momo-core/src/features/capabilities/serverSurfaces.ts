import { buildMode } from "../../runtime/host";
// =============================================================================
// 이 서버가 아직 싣지 않은 표면 (goal B12 / QA H1).
//
// 이 클라이언트는 Swift 서버의 계약을 보고 자랐고, 지금 이야기하는 상대는 그
// 계약의 일부만 이식한 Rust 서버다. 그래서 화면 여럿이 **없는 경로를 부르고 그
// 404를 장애로 그렸다**. 사용자 자리에서 그것은 "이 앱은 고장났다"로 읽힌다.
// 없는 기능을 장애라고 말하는 것은 있는 기능을 없다고 말하는 것과 같은 크기의
// 거짓말이라, 고칠 것은 배너의 문구가 아니라 판정이다.
//
// 여기는 **그 판정이 사는 한 곳**이다. 표면별 제공 여부가 코드 여기저기 흩어지면
// 다음 배치가 라우트를 이식하고도 화면은 계속 "준비 중"이라고 말한다. 이식하는
// 사람이 고쳐야 할 것은 아래 표의 `provided: false` 한 줄이어야 한다.
// 예외는 `HOST_GATED_SURFACE_IDS`의 셋이다(#2780): 서버는 이미 싣고 있고, 펼칠지는
// 그 워크스페이스에 온라인 호스트가 있는가라는 런타임 사실이 정한다.
//
// ## 두 겹으로 막는다
//
//   (a) **정적 판정** — 아래 표. 진입점을 세울지 말지를 정한다. 요청을 한 번도
//       보내지 않고 답하므로, 없는 표면은 404를 만들지조차 않는다.
//   (b) **런타임 접기** — `serverSaysAbsent`. 표가 틀렸거나(서버가 우리보다
//       앞서 갔거나 뒤처졌거나) 표에 없는 경로가 404를 받으면, 그것을 오류가
//       아니라 "미제공"으로 접는다.
//
// (a)만 있으면 표가 곧 거짓말이 되고, (b)만 있으면 모든 화면이 일단 실패한 뒤에야
// 정직해진다. 둘 다 필요하다.
//
// ## 미제공과 장애는 다른 문장이다
//
// 사용자는 "내 인터넷 문제"와 "아직 없는 기능"을 구분할 수 있어야 한다. 전자는
// 다시 시도할 일이고 후자는 기다릴 일이다. 그래서 `serverSaysAbsent`가 참인
// 것만 미제공 문구를 받고, 네트워크 장애·5xx·401/403은 기존 오류/오프라인
// 문구를 그대로 쓴다. 이 규칙은 이 파일이 발명한 것이 아니라 이미 이 코드베이스가
// 쓰던 것이다(features/routing/capability.ts, features/huddles/huddleModel.ts).
//
// ## 실측 방법과 시점
//
// 2026-08-02, `server-rust/bins/momo-server/src/lib.rs`의 등록된 라우트 55개를
// 클라이언트가 부르는 모든 `/v1/` 경로와 **메서드까지 맞춰** 대조했다. 경로만
// 비교하면 그때의 `agentRunHistory`를 놓쳤다: 그 경로는 POST로만 등록돼 있어서
// GET은 404가 아니라 **405**로 돌아왔다(#1223이 GET을 같은 `.route()`에 얹어
// 그 405를 없앴다). 메서드까지 맞춰 대조하는 규율은 그래서 남는다 — 다음에
// 어떤 표면이 같은 모양으로 반쪽만 서 있어도 이 표가 그것을 본다.
// =============================================================================

import { ApiError } from "../../lib/api";

/**
 * 서버가 "그런 경로 없다"고 **직접 답한** 상태 코드.
 *
 * 이 셋만 "없다"로 읽는다. 401/403은 권한 이야기이고, 5xx는 서버가 아팠다는
 * 뜻이며, 네트워크 실패는 아무도 답하지 않은 것이라 셋 다 기능 유무에 대한
 * 진술이 아니다. 그것들을 "미제공"으로 접으면 이 파일은 반대 방향의 거짓말을
 * 하게 된다: 잠깐 아픈 서버를 영영 없는 기능으로 만든다.
 *
 * 405가 들어 있는 이유는 취향이 아니라 실측이다. `GET …/channels/{ch}/agent-runs`
 * 는 경로가 POST 전용으로 등록돼 있어 405로 돌아왔다. 404만 보는 판정은 그 표면을
 * 장애로 그렸다. #1223이 그 GET을 올려 이 예시 자체는 과거가 됐지만 405는 남는다:
 * 반쪽만 선 경로는 이 서버에서 실제로 일어나는 일이고, 그날 405를 빼면 판정은 또
 * 같은 자리에서 "고장"이라고 말한다.
 */
export const ABSENT_STATUSES: readonly number[] = [404, 405, 501];

/**
 * 이 오류가 "이 서버에는 그 기능이 없다"는 서버의 답인가.
 *
 * 참이면 미제공 상태로 접고, 거짓이면 기존 오류 처리를 그대로 태운다.
 */
export function serverSaysAbsent(error: unknown): boolean {
  return error instanceof ApiError && ABSENT_STATUSES.includes(error.status);
}

// -----------------------------------------------------------------------------
// 쓰기 표면의 탐지: 「앱 설치」 (ADR-0113 증보 2026-10-15 P3, #3860)
//
// 읽기 표면은 위 두 겹이면 된다: 목록을 읽다가 404가 오면 그것은 「경로가 없다」이고
// 접으면 끝이다. **쓰기는 그렇지 않다.** 설치·권한 요청의 404는 「그 앱이 없다」나
// 「그 권한이 없다」일 수도 있어서(`pluginActionErrorMessage`가 404를 그렇게 읽는다),
// 눌러 본 뒤의 404로 경로의 유무를 판정하면 없는 경로를 없는 앱이라고 말하게 된다.
// 게다가 눌러 본 뒤라는 시점 자체가 문제다: 버튼은 이미 사용자 앞에 서 있었다.
//
// 그래서 **누르기 전에, 아무것도 바꾸지 않는 요청으로** 묻는다. 설치·권한 경로는
// POST와 DELETE로만 등록되고, Axum은 등록된 경로에 등록되지 않은 동사가 오면
// 핸들러를 부르기도 전에 405를 돌려준다. 이 서버는 이미 그렇게 답한다
// (`agent_port_transport.rs`의 GET·DELETE 405, #1223 전의 agent-runs 목록).
// 경로가 아예 없으면 404다. 그래서 같은 GET 하나가 둘을 가른다:
//
//   405            경로가 서 있다.   → "present"
//   404 · 501      경로가 없다.       → "absent"
//   그 밖의 모두    답이 경로에 대한 진술이 아니다(2xx·401·403·429·5xx·네트워크) → "unknown"
//
// 2xx를 「있다」로 세지 않는 이유: 이 경로에 GET이 생겼거나 앞단이 대신 답한 것이고,
// 어느 쪽이든 설치 경로가 서 있다는 증거가 아니다. 모든 경로에 200을 돌려주는 가짜
// 서버(게이트·캡처 하네스)가 설치를 연 것으로 오판하는 길도 이렇게 막는다.
//
// **405를 `serverSaysAbsent`와 반대로 읽는다.** 거기서 405는 「그 동사로는 없다」이고,
// 여기서는 일부러 그 동사를 틀려서 보낸 것이라 405가 「경로는 있다」다. 그 함수를
// 여기 쓰면 답이 뒤집힌다. 이 쪽은 반대 방향의 거짓말도 막는다: 모르면(`unknown`)
// 닫힌 채로 둔다. 눌렀더니 404인 버튼이 이 판정이 막으려는 바로 그 화면이다.
//
// 경로 둘(설치, 권한)이 **모두** 서 있을 때만 present다. 하나만 서 있으면 한쪽 버튼은
// 눌러도 404이므로 absent로 접는다(「앱 설치」는 설치와 권한 변경을 함께 말한다).
//
// ---- 엔진 랜딩 시 재확인: 2026-10-17에 쟀다 (설치·권한 네 경로가 라우터에 들어온 날) ----
// 엔진 #3965·#3967이 네 경로를 올렸고 동기화 PR #3998(edc0949a2)에서 처음 한 트리에 만났다.
// 그날 살아 있는 서버(격리 PG18, `momo_app` 역할로 띄운 `momo-server`)에 아래 셋을 쟀다.
// 상태·헤더 원문과 행 수 변화, 사보타주 결과는 docs/planning/ENGINE_HANDOFF.md의 X-P3에 있다.
//   ① GET …/install, …/grants, …/grants/{scope}가 모두 405다(Allow: POST,DELETE / POST /
//      DELETE). 핸들러가 불리기 전이라 감사·설치·권한·투영 행이 하나도 생기지 않았다(행 수와
//      튜플 카운터 모두 0 변화). 라우터에도 이 경로들에 GET이 얹혀 있지 않다.
//   ② 405는 인증 뒤, 역할 검사 앞에서 난다. 로그인 없음은 401이다(405가 아니다). 그 401에도
//      Allow 헤더가 실려 있어서, 인증 층이 405 대체 응답을 감싸고 있다는 뜻이다. 로그인한
//      소유자·관리자·일반 멤버는 모두 405이고, 역할 검사(`require_admin`)는 핸들러 안이라
//      GET에서는 서지 않는다. 같은 경로에 POST를 보내면 일반 멤버가 403(`workspace admin
//      required`)을 받는다. 그래서 열려야 하는 사람이 닫히는 일은 없고, 세션이 끝난 사람만
//      401로 닫힌다(안전한 쪽). 프로브의 모양은 바뀌지 않았다.
//   ③ CORS를 켠 서버에서 허용 출처(`tauri://localhost`, `http://tauri.localhost`)의 405에
//      `access-control-allow-origin`과 `vary: origin`이 달린다. 웹뷰가 보내는 사전 요청
//      (authorization, content-type)도 204로 통과한다. 허용 목록 밖의 출처는 405여도 헤더가
//      없어 웹뷰가 상태를 읽지 못하고, 프로브는 unknown으로 닫힌다(안전한 쪽).
// 어긋나면 고칠 것은 프로브의 모양이다. 화면 문구가 아니다. 이 서버의 층이 바뀌는 날(axum
// 업그레이드, 인증·CORS 층의 위치 변경, 경로 앞에 새 층)은 같은 셋을 다시 잰다.
// -----------------------------------------------------------------------------

export type PluginInstallVerdict = "present" | "absent" | "unknown";

/**
 * 설치·권한 경로에 GET을 보낸 상태 코드들로 「앱 설치」의 유무를 판정한다.
 *
 * 코드는 경로마다 하나다(설치, 권한). 아직 답이 없으면(`undefined`) 모르는 것이다.
 */
export function pluginInstallVerdict(
  statuses: readonly number[] | undefined
): PluginInstallVerdict {
  if (statuses === undefined || statuses.length === 0) return "unknown";
  // 하나라도 없다고 하면 반쪽이다. 반쪽은 열지 않는다.
  if (statuses.some((status) => status === 404 || status === 501)) return "absent";
  return statuses.every((status) => status === 405) ? "present" : "unknown";
}

export type SurfaceId =
  | "workstreams"
  | "workConsole"
  | "work"
  | "ade"
  | "approvals"
  | "huddles"
  | "agentRunHistory"
  | "plugins"
  | "pluginInstall"
  | "pluginDriveTeam"
  | "teamMemory"
  | "messageSearch"
  | "hostedAgentPairing"
  | "settingsOpenCard"
  | "appsUsedTail"
  | "githubNotifications"
  | "dmClosure";

/**
 * 관제(ADE) 표면의 id (#5193). 이 표면을 직접 묻는 코드가 낱말을 글자로 적지 않게 한다: 웹의 직접 문구 장부는 따옴표 안의 낱말을
 * 사용자 문구 후보로 세므로, 문구가 아닌 id를 글자로 적을 때마다 장부가 늘어난다. 표의 `id` 와 같은 글자다(시험이 잡는다).
 */
export const ADE_SURFACE_ID: SurfaceId = "ade";

/** Workd/T3 데몬을 전제하는 표면. 셀프호스트 기본은 모두 숨긴다 (ADR-0183 D4-② · #2166). */
export const WORK_SURFACE_IDS: readonly SurfaceId[] = [
  "workstreams",
  "workConsole",
  "work",
  "ade",
];

/**
 * 정적 표가 아니라 **런타임 사실**로 펼치는 작업 표면 (#2780, 작업 공간 M2).
 *
 * 이 셋은 서버 라우트가 이미 서 있다. 모자란 것은 서버가 아니라 그 워크스페이스에
 * 붙은 코드 실행 호스트다. 그래서 「이 서버가 싣는가」라는 표의 질문으로는 답이
 * 안 나오고, 표를 손으로 뒤집으면 호스트가 없는 셀프호스트에서 막다른 길이 선다.
 * 판정은 「이 워크스페이스에 온라인 호스트가 있는가」로 한다(`hasOnlineWorkHost`).
 * 셋 다 관전·관제 표면이라 남의 개인 호스트도 센다(#2854 planner 결정 (a)).
 *
 * `workstreams`는 여기 없다: 그 라우트는 아직 서버에 없다(404). 호스트가 있어도
 * 열 곳이 없다.
 *
 * 로컬 터미널 레인(데스크탑 ⌃`, ADR-0190 D1)은 이 판정 밖이다. 호스트 없이도
 * 데스크탑이면 선다.
 */
export const HOST_GATED_SURFACE_IDS: readonly SurfaceId[] = [
  "workConsole",
  "work",
  "ade",
];

/** 호스트 목록에서 표면 판정이 읽는 두 칸. */
export interface WorkHostPresenceFact {
  online: boolean;
  revokedAtMs?: number | null;
}

/**
 * 이 호스트로 **일을 시킬 수 있는가**(시작·조작 표면 전용, #2893·#2854 planner 결정 (a)).
 *
 * 개인 호스트(`scope=member`)는 주인만 일을 시킨다(ADR-0188 D4, ADR-0192). 팀 공용
 * 호스트(`scope=workspace`)는 누구나. 세션 이어받기 대상(`workSessionResumeTargets`)이
 * 이 판정을 쓴다.
 *
 * **관전·관제 표면에는 쓰지 않는다.** 서버는 채널 멤버에게 남의 개인 호스트 세션의
 * 목록과 관전을 허락한다(`momo-t3` lifecycle·terminal_attach). 그래서 작업 콘솔·관제
 * 줄·관제 서랍·관전 도크는 `hasOnlineWorkHost`(누구의 호스트든 온라인이면)로 선다.
 */
export function isWorkHostUsableBy(
  host: { scope: "member" | "workspace"; ownerMemberId: string },
  selfMemberId: string
): boolean {
  if (host.scope === "workspace") return true;
  return host.ownerMemberId.toLowerCase() === selfMemberId.toLowerCase();
}

/**
 * 이 워크스페이스에 지금 온라인인 호스트가 하나라도 있는가(관전·관제 표면의 판정).
 *
 * `online`은 서버의 90초 heartbeat 창이다(`work_host_store.rs`). 해지된 호스트는
 * heartbeat가 남아 있어도 세지 않는다. 목록을 아직 받지 못했으면(`undefined`)
 * 거짓이다: 모르는 것을 있다고 그리면 누른 뒤에야 빈 화면을 만난다. 주인은 따지지
 * 않는다: 남의 개인 호스트 세션도 채널 멤버는 볼 수 있다(`isWorkHostUsableBy` 주석).
 */
export function hasOnlineWorkHost(
  hosts: readonly WorkHostPresenceFact[] | null | undefined
): boolean {
  if (!hosts) return false;
  return hosts.some(
    (host) =>
      host.online === true &&
      (host.revokedAtMs === undefined || host.revokedAtMs === null)
  );
}

/**
 * 정적 판정과 런타임 사실을 합친 표면 판정.
 *
 * `staticProvided`는 호출하는 쪽이 `isSurfaceProvided(id)`로 구해 넘긴다. 여기서
 * 직접 부르지 않는 이유는 시험 이음매다: 화면 시험이 정적 절반을 모듈 경계에서
 * 바꿔 끼울 수 있어야 런타임 절반만 따로 잴 수 있다.
 */
export function surfaceProvidedWithHosts(
  id: SurfaceId,
  staticProvided: boolean,
  onlineHost: boolean
): boolean {
  if (staticProvided) return true;
  return HOST_GATED_SURFACE_IDS.includes(id) && onlineHost;
}

export interface ServerSurface {
  id: SurfaceId;
  /**
   * 사용자가 이 표면을 부르는 이름. 화면 문구가 이 말을 쓴다.
   *
   * **가는 길도 이 말을 쓴다** (이슈 #1146 N4). 진입점이 자기 낱말을 따로 적으면
   * 한 목적지에 이름이 둘 생기고, 그 순간 사람은 그것을 두 기능으로 센다 —
   * 팔레트가 이미 「멤버 ↔ 디렉터리」에서 같은 값을 치르고 한 이름으로 모았다
   * (`QuickSwitcher` R-1 어휘 계승). 그래서 이 필드는 「없을 때 할 말」의 재료가
   * 아니라 **그 표면의 이름 자체**이고, 사이드바 줄·팔레트 항목·라우트의 제목이
   * 함께 읽는다.
   */
  label: string;
  /** 이 서버가 이 표면의 REST를 싣고 있는가 (2026-08-02 실측). */
  provided: boolean;
  /**
   * 못 하는 이유 한 문장. 내부 용어·코드명·경로·상태 코드를 쓰지 않는다:
   * 읽는 사람은 이 서버를 고르는 사람이지 이 서버를 만드는 사람이 아니다.
   */
  absentReason: string;
  /** 대신 지금 할 수 있는 일. 없는 표면 앞에서 사용자를 막다른 길에 두지 않는다. */
  fallback: string;
  /**
   * 실측 근거. 사용자에게 보이지 않는다. 다음 배치가 이 줄을 다시 재지 않고
   * 믿을 수 있게, 무엇을 무엇과 대조했는지 남긴다.
   */
  measured: string;
}

/**
 * 표면 판정표. **이식하면 이 표의 `provided`만 바꾼다.**
 *
 * 순서는 사용자가 마주칠 확률 순이 아니라 이 배치가 실측한 순서다. 표가 짧게
 * 유지되는 한 순서는 중요하지 않고, 중요한 것은 **빠진 줄이 없는 것**이다.
 */
const SURFACES: Record<SurfaceId, ServerSurface> = {
  workstreams: {
    id: "workstreams",
    label: "작업 흐름",
    provided: false,
    absentReason: "이 서버는 아직 작업 흐름을 다루지 않습니다.",
    fallback: "채널에서 작업 세션을 열면 지금도 같은 일을 이어갈 수 있습니다.",
    measured:
      "GET/POST …/workstreams, …/workstreams/{id}, …/workstreams/{id}/runs: 라우터에 없음(404).",
  },
  workConsole: {
    id: "workConsole",
    label: "세션",
    // #2780: 정적 값은 거짓으로 두고, 온라인 호스트가 있으면 런타임에 펼친다
    // (`HOST_GATED_SURFACE_IDS`). 아래 문구는 호스트가 없을 때 하는 말이다.
    provided: false,
    absentReason: "이 워크스페이스에 연결된 실행하는 컴퓨터가 아직 없어요.",
    fallback: "실행하는 컴퓨터가 연결되면 세션이 열려요. 그동안 에이전트와는 채널에서 이야기할 수 있어요.",
    measured:
      "셀프호스트 1차 목표(2026-09-07 §5-2): workd/T3 데몬을 쓰지 않으므로 " +
      "전역 작업 콘솔(/work) 진입점을 숨긴다. 라우트와 컴포넌트는 유지. " +
      "#2780(2026-09-27): 정적 표 대신 GET work-hosts의 online(90초 heartbeat) 호스트 유무로 펼친다.",
  },
  work: {
    id: "work",
    label: "코드 실행 호스트",
    // #2780: 런타임 판정(`HOST_GATED_SURFACE_IDS`). 위 줄과 같은 이유다.
    provided: false,
    absentReason: "이 워크스페이스에 연결된 코드 실행 호스트가 아직 없습니다.",
    fallback: "호스트가 연결되면 여기서 작업 세션을 볼 수 있습니다. 그동안 에이전트와는 채널에서 이야기할 수 있습니다.",
    measured:
      "셀프호스트 1차 목표(2026-09-07 §5-2): 설정 › 코드 실행 호스트와 작업 세션 " +
      "패널은 workd 레지스트리를 전제한다. 진입점만 접고 화면 코드는 남긴다. " +
      "#2780(2026-09-27): 정적 표 대신 온라인 호스트 유무로 펼친다.",
  },
  ade: {
    id: "ade",
    label: "관제",
    // #2780: 런타임 판정(`HOST_GATED_SURFACE_IDS`). 위 두 줄과 같은 이유다.
    provided: false,
    absentReason: "이 워크스페이스에 연결된 코드 실행 호스트가 아직 없습니다.",
    fallback: "에이전트가 한 일은 채널 메시지에서 확인할 수 있습니다.",
    measured:
      "셀프호스트 1차 목표(2026-09-07 §5-2): ADE 요약 줄·서랍은 작업 세션 원장을 " +
      "전제한다. 진입점만 접고 컴포넌트는 유지. " +
      "#2780(2026-09-27): 정적 표 대신 온라인 호스트 유무로 펼친다.",
  },
  approvals: {
    id: "approvals",
    label: "승인 결정",
    // 2026-08-04, 이 표에서 뒤집힌 첫 줄이다. 앞 값(false)은 2026-08-02에 참이었고
    // 지금은 아니다: goal SRV-T1(#979)이 승인 3라우트를 서버에 올렸다.
    //
    // 이 칸이 말하는 것은 **이 코드베이스의 서버가 그 경로를 싣고 있는가**이지,
    // 지금 이야기하는 서버가 그 경로를 답하는가가 아니다. 아직 배포되지 않은
    // 서버에 붙으면 404가 오고, 그것은 이 파일 상단이 설명하는 (b) 런타임 폴딩이
    // `serverSaysAbsent`로 접는다. 그래서 `absentReason`·`fallback`은 지우지 않고
    // 남겨 둔다 — 이제 그 문구를 쓰는 것은 정적 판정이 아니라 폴딩이다.
    provided: true,
    absentReason: "이 서버는 아직 승인 결정을 기록하지 않습니다.",
    fallback: "에이전트가 멈춰 서면 채널에서 직접 이야기해 진행 여부를 정하세요.",
    // design-preflight-allow — `measured` 는 실측 근거이고 **사용자에게 보이지
    // 않는다**(위 `ServerSurface.measured` 독스트링). 어느 클라도 이 칸을 렌더하지
    // 않으므로 사용자 문장 규칙(em-dash 금지)이 걸리는 자리가 아니다. 이 예외를
    // 지우고 싶으면 문장을 고칠 것이 아니라 이 칸이 렌더되기 시작했는지를 본다.
    measured:
      "2026-08-04 실측: server-rust/bins/momo-server/src/lib.rs:555-564에 셋 다 등록됨 — " +
      "GET …/approvals(routes::approvals::list), " +
      "POST …/approvals/{approval}/decision(decide_by_approval), " +
      "POST /v1/agent-runs/{run}/approval-decisions(decide_by_run). " +
      "직전 줄은 'PR 947(B5.3b)은 클라이언트 22개 파일만 바꿨고 서버 라우트는 " +
      "올리지 않았다'였고, 그 뒤 goal SRV-T1이 그 라우트를 올렸다.",
  },
  huddles: {
    id: "huddles",
    label: "음성 허들",
    provided: false,
    absentReason: "이 서버에서는 음성 허들을 사용하지 않습니다.",
    fallback: "채널에서 글로 이야기하세요.",
    measured:
      "2026-12-03 실측(#2763): …/channels/{ch}/huddles, /active, …/huddles/{id}/join, /leave 넷 다 " +
      "server-rust/bins/momo-server/src/lib.rs 라우터에 있다. LiveKit 이 설정되지 않은 서버는 503 「허들 미구성」으로 " +
      "답한다(routes/huddles.rs). 채널 목록은 채널마다 active_huddle 을 싣는다(ADR-0122 증보 D-H6). " +
      "이 줄의 provided 는 켜기(D-H11 2) 전까지 그대로 둔다. 앞 줄의 「라우터에 없음(404)」은 오기였다.",
  },
  agentRunHistory: {
    id: "agentRunHistory",
    label: "에이전트 작업 기록",
    // 2026-08-10, 이 표에서 뒤집힌 두 번째 줄이다(#1223). 앞 값(false)은
    // 2026-08-02에 참이었다: 없던 것은 **읽는 경로뿐**이었고, 기록 자체는 그때도
    // 쌓이고 있었다(`POST …/channels/{ch}/agent-runs`가 `agent_run` 행을 쓰고
    // 게이트웨이의 events/complete가 그 행을 이어서 갱신한다). 그래서 그때 참인
    // 문장은 "기록을 남기지 않습니다"가 아니라 "아직 볼 수 없다"였고, 지금은
    // 그것도 아니다 — 읽는 경로 셋이 다 섰다.
    provided: true,
    // 승인 줄과 같은 이유로 문구는 지우지 않는다: 이 칸은 **이 코드베이스의
    // 서버가 그 경로를 싣고 있는가**를 말하지, 지금 이야기하는 서버가 그것을
    // 답하는가를 말하지 않는다. 아직 배포되지 않은 서버에 붙으면 405/404가 오고,
    // 그때 이 문구를 쓰는 것은 정적 판정이 아니라 `serverSaysAbsent` 폴딩이다.
    absentReason: "이 서버는 에이전트가 한 일의 기록을 아직 보여주지 못합니다.",
    fallback:
      "기록은 쌓이고 있습니다. 지금 확인할 수 있는 것은 에이전트가 채널에 남긴 메시지입니다.",
    // design-preflight-allow — 승인 줄의 `measured` 와 같은 사유다(위 그 칸의 주석):
    // 이 칸은 실측 근거이고 어느 클라도 렌더하지 않는다. 그래서 사용자 문장 규칙이
    // 걸리는 자리가 아니다 — 여기서 걸린 것은 #1511 이 새로 세운 `latin_particle`
    // (「clients/web 의」)이고, 그 규칙은 화면에 서는 줄바꿈에 대한 것이다. 예외를
    // 지우고 싶으면 문장을 고칠 것이 아니라 이 칸이 렌더되기 시작했는지를 본다
    // (지금은 serverSurfaces.test.ts 「사용자 문구에 …」가 measured 를 제외한다).
    measured:
      "2026-08-10 실측(#1223): server-rust/bins/momo-server/src/lib.rs에 읽기 셋이 등록됨. " +
      "GET …/channels/{ch}/agent-runs(routes::agent_runs::list. POST와 같은 .route()에 " +
      "얹혀 405가 사라졌다), GET …/agents/{id}/runs(list_by_agent), " +
      "GET …/agent-runs/{id}(detail). 직전 줄은 '쓰기는 있고 읽기 셋이 405/404'였다. " +
      "이 세 경로가 실제로 서 있는지는 clients/web 의 agentRunHistoryRoutes.test.ts 가 " +
      "라우터 소스를 읽어 못으로 박는다.",
  },
  plugins: {
    id: "plugins",
    label: "앱",
    // ADR-0113 증보 P-U1의 「앱 보기」다. 라벨은 그대로 「앱」이다: 사용자는 이 목적지를
    // 「앱」이라 부르고(AI 허브 외부 연결의 줄 이름, 위 N4 규칙), 「앱 보기」는 설치와
    // 갈라 읽기만 말하려는 표면 이름이라 화면에 나가지 않는다.
    //
    // 2026-10-16, 이 표에서 뒤집힌 세 번째 줄이다(#3861). 앞 값(false)은 참이었다:
    // 읽기 둘이 라우터에 없었다. 이 칸이 말하는 것은 **이 코드베이스의 서버가 경로를
    // 싣는가**이고, 아직 배포되지 않은 서버에 붙으면 404가 와서 `serverSaysAbsent`
    // 폴딩이 아래 문구를 쓴다(진입점도 그때 접힌다: AI 허브 외부 연결의 「앱」 줄).
    provided: true,
    absentReason: "이 서버는 아직 앱 목록을 보여주지 못해요.",
    fallback: "에이전트는 앱 없이도 채널에서 바로 일할 수 있어요.",
    measured:
      "2026-10-16 실측(#3861, ADR-0113 증보 P-S1): server-rust/bins/momo-server/src/lib.rs에 " +
      "읽기 둘이 등록됨. GET …/plugins(routes::plugins::list), " +
      "GET …/plugins/{plugin}(routes::plugins::detail). 공식 네 앱만 답한다. " +
      "직전 줄은 'GET …/plugins 및 install/grants 6경로: 라우터에 없음(404)'였고, " +
      "설치·권한 네 경로는 아래 pluginInstall 줄로 갈랐다. 두 읽기가 정말 서 있는지는 " +
      "clients/web의 pluginRoutes.test.ts가 라우터 소스를 읽어 못으로 박는다.",
  },
  pluginInstall: {
    id: "pluginInstall",
    label: "앱 설치",
    // 정적 값은 거짓이다. 판정은 이 표가 아니라 **서버가 보여 준 사실**로 한다
    // (`pluginInstallVerdict`): 설치·권한 경로에 GET을 보내 405면 서 있고 404면 없다.
    // 쓰기는 읽기와 달리 404를 접는 폴딩이 못 한다. 설치 요청의 404는 「그 앱이 없다」
    // 일 수도 있어서, 눌러 본 뒤에 판정하면 없는 경로를 없는 앱으로 말하게 된다.
    // 표를 손으로 뒤집지 않는 것은 `workConsole` 줄과 같은 이유다.
    provided: false,
    absentReason: "이 서버는 아직 앱 설치를 받지 않아요.",
    // 이 줄은 화면의 닫힌 컨트롤을 설명하는 유일한 문장이고, 세 경우에 모두 참이어야 한다:
    // 서버에 경로가 없을 때, 서버가 아파서 모를 때, 이미 설치된 앱 옆에서. 그래서 「곧 열려요」
    // 같은 예측을 하지 않고(클라이언트는 언제 열릴지 모른다) **이 화면이 지금 하는 일**만 말한다.
    // 막히는 것은 설치만이 아니다: 해제와 내 권한 변경도 함께 말해야 설치된 앱 곁에서 거짓이 되지 않는다.
    // (독립 design-review #3860 H1)
    fallback: "지금은 앱 정보와 내 권한을 보기만 할 수 있어요. 설치와 해제, 권한 변경은 여기서 아직 할 수 없어요.",
    measured:
      "2026-10-17 실측(동기화 PR #3998, edc0949a2): 엔진 #3965·#3967이 쓰기 네 경로를 올렸다. " +
      "server-rust/bins/momo-server/src/lib.rs에 POST·DELETE …/plugins/{plugin}/install, " +
      "POST …/grants, DELETE …/grants/{scope}가 post·delete로만 등록됨(GET 없음). " +
      "살아 있는 서버(격리 PG18, momo_app 역할)에 GET을 보낸 결과: 로그인한 소유자·관리자·" +
      "일반 멤버는 install·grants·grants/{scope} 모두 405(Allow는 POST,DELETE / POST / DELETE), " +
      "로그인 없음은 401. 핸들러가 불리기 전이라 감사·설치·권한·투영 행 변화 0. " +
      "CORS를 켠 서버에서 허용 출처(tauri://localhost, http://tauri.localhost)의 405에 " +
      "Access-Control-Allow-Origin·Vary 헤더가 달림. 직전 줄은 '라우터에 없음(404)'이었다. " +
      "판정은 pluginInstallVerdict가 하고, 네 경로가 정말 post·delete로만 서 있는지는 " +
      "clients/web의 pluginRoutes.test.ts가 라우터 소스를 읽어 못으로 박는다. " +
      "원문과 사보타주는 docs/planning/ENGINE_HANDOFF.md의 X-P3.",
  },
  pluginDriveTeam: {
    id: "pluginDriveTeam",
    label: "팀 공유 드라이브",
    // #3949(ADR-0113 증보 2 E2·E4, 경로 C): 팀 공유 드라이브 앱(`com.momo.plugins.drive`)의 연결은
    // oort 서버가 서비스 계정으로 들고 있고, 앱이 부르는 주소는 이 서버의 `/v1/mcp/drive`다.
    // 그 경로가 서 있고 서비스 계정이 설정돼야 「팀 전체 · oort가 읽어요」가 참이다. 둘 중 하나라도
    // 없으면 칩은 숨고 「관리자 설정이 필요해요」가 선다 — 있는 것처럼 보이는 칩이 이 줄이 막는 거짓말이다.
    //
    // 이 값은 `pluginInstall`처럼 **런타임에 재지 못한다**. 경로가 있어도 서비스 계정이 비어 있는지는
    // 클라이언트가 볼 수 있는 신호가 없다(E-5가 올라오면 서버가 그 사실을 실어야 한다). 그래서 지금은
    // 이 코드베이스의 서버가 경로를 싣는가만 말하고, 칸이 참이 되는 날도 `runtime-unverified`다.
    provided: false,
    absentReason: "팀 공유 드라이브는 관리자 설정이 필요해요.",
    fallback: "관리자 설정이 필요해요",
    measured:
      "2026-10-19 실측(#3949): server-rust/bins/momo-server/src/lib.rs 라우터에 /v1/mcp/drive 등록이 " +
      "없다(origin/track/engine도 같다). 그 문자열은 server-rust/crates/momo-auth/src/agent_scope.rs:17의 " +
      "문서 주석(「아직 마운트되지 않은 표면」)과 338행의 「scope 없음」 시험에만 있다(ADR-0113 증보 2 E2 표: " +
      "「Rust에 아직 없다」). 매니페스트 시드의 mcp.url은 " +
      "/v1/mcp/drive로 이미 들어가 있다(#3944). E-5가 경로를 올리고 서비스 계정 설정 여부를 응답에 " +
      "싣는 날 이 줄을 뒤집는다. 그때까지 runtime-unverified.",
  },
  teamMemory: {
    id: "teamMemory",
    label: "팀 기억",
    // #3165 (ADR-0196): 팀 기억 v2 표면이다. 예전 `agentMemory` 줄(삭제된 Swift
    // 서버의 /memories 계열)과 그 화면(AgentMemorySection)은 기억 브라우저(#3170)가
    // 들어오면서 함께 없어졌다(ADR-0196 D11).
    provided: true,
    // 승인 줄과 같은 이유로 문구를 남긴다: 이 칸은 이 코드베이스의 서버가 경로를
    // 싣는가를 말하고, 아직 배포되지 않은 서버에 붙으면 404가 와서
    // `serverSaysAbsent` 폴딩이 이 문구를 쓴다.
    absentReason: "이 서버는 아직 팀 기억을 지원하지 않아요.",
    fallback: "필요한 맥락은 채널에서 다시 알려 주면 에이전트가 그대로 써요.",
    measured:
      "2026-09-29 실측(#3165): server-rust/bins/momo-server/src/lib.rs에 여섯 경로가 등록됨. " +
      "GET …/channels/{ch}/memory/digests, GET …/memory/digests/{id}, " +
      "GET …/agent-runs/{run}/memory-receipt, GET/PATCH …/memory/settings, " +
      "PATCH …/memory/settings/me, PATCH …/channels/{ch}/memory/settings. " +
      "2026-09-30 실측(#3208): 기억 브라우저 여섯 경로가 더해짐. GET …/memory/items, " +
      "GET/PATCH/DELETE …/memory/items/{id}, GET …/memory/items/{id}/evidence, " +
      "GET …/memory/items/{id}/events. " +
      "2026-09-30 실측(#3210): 「기억해 둘게요」 제안 세 경로가 더해짐. " +
      "GET …/channels/{ch}/memory/proposals, POST …/memory/proposals/{id}/accept, " +
      "POST …/memory/proposals/{id}/reject. " +
      "2026-09-30 실측(#3172): POST …/memory/items/{id}/events/{event}/revert가 더해짐(정리 되돌리기). " +
      "2026-09-30 실측(#3212): GET …/memory/notice(팀 고지)와 POST …/memory/reset(초기화, owner/admin)이 더해짐.",
  },
  messageSearch: {
    id: "messageSearch",
    label: "메시지 검색",
    // 있는 기능을 없다고 말하는 것도 이 파일이 막아야 할 거짓말이다. 이 줄은
    // 그 방향의 유일한 참 값이고, goal B12 H5가 배선하는 대상이다.
    provided: true,
    absentReason: "이 서버는 아직 메시지 검색을 제공하지 않습니다.",
    fallback: "채널을 열어 직접 찾아보세요.",
    measured:
      "GET …/search/messages: 라우터에 있음(routes::search::messages).",
  },
  hostedAgentPairing: {
    id: "hostedAgentPairing",
    label: "호스티드 봇 초대",
    // 2026-08-14, 이 표에서 처음부터 참으로 들어오는 첫 줄이다. 앞선 셋(승인·작업
    // 기록·메시지 검색)은 거짓에서 뒤집힌 것이고, 이 줄은 HAP-E3(#1364)가 라우트를
    // 올린 뒤에 표에 들어왔다. 그래도 문구를 함께 적는다: 이 칸은 **이 코드베이스의
    // 서버**가 그 경로를 싣고 있는가를 말하지, 지금 이야기하는 서버가 그것을
    // 답하는가를 말하지 않는다. 배포가 늦은 서버에 붙으면 404 가 오고, 그때 이
    // 문구를 쓰는 것은 정적 판정이 아니라 `serverSaysAbsent` 폴딩이다.
    provided: true,
    absentReason: "이 서버는 아직 외부 호스팅 에이전트 연결을 받지 않습니다.",
    fallback:
      "지금은 이 워크스페이스가 직접 실행하는 에이전트를 만들어 채널에 넣을 수 있습니다.",
    measured:
      "2026-08-14 실측: server-rust/bins/momo-server/src/lib.rs:777-790 에 넷이 등록됨. " +
      "POST/GET …/hosted-agent-connections, GET …/{connection}, " +
      "POST …/{connection}/pairing-challenge/regenerate, POST …/{connection}/confirm. " +
      "해제 3경로(disconnect, disconnect/complete, cleanup-artifacts/…/acknowledge)도 " +
      "같은 자리에 등록돼 있고, HAP-UX2(#1362)가 에이전트 화면의 연결 탭에서 그 셋을 연다. " +
      "일곱 경로가 한 배포로 함께 오르므로 이 칸 하나가 둘 다를 판정한다.",
  },
  appsUsedTail: {
    id: "appsUsedTail",
    label: "쓴 앱 꼬리",
    // #3950(ADR-0113 증보 2 E8): 에이전트 답의 「쓴 앱」 꼬리는 run 상세의 `appsUsed`를 읽는다.
    // 이 칸이 거짓이 되는 날은 서버가 그 키를 거두는 날뿐이고, 그날 꼬리는 숨고 답 본문만 남는다.
    // 필드가 없는 옛 서버는 run 상세에 키가 없어서 같은 모양으로 꼬리가 없다(조회만 한 번 헛든다).
    provided: true,
    absentReason: "이 서버는 아직 에이전트가 쓴 앱을 알려 주지 않아요.",
    fallback: "에이전트의 답 본문은 그대로 볼 수 있어요.",
    measured:
      "2026-10-18 실측(#3946 PR #4035): GET …/agent-runs/{run} 응답에 최상위 appsUsed " +
      "([{pluginId, tool, calls}], 보고가 없으면 키 없음)가 더해짐. 서버 규칙은 " +
      "server-rust/bins/momo-server/src/routes/apps_used.rs, 클라이언트는 appsUsedFromWire가 같은 규칙으로 읽는다.",
  },
  settingsOpenCard: {
    id: "settingsOpenCard",
    label: "설정 열기 카드",
    // #3939(E-S6, ADR-0201 v2 H6-4): 도우미가 「설정 화면 열기」 카드를 제안한다.
    // 옛 서버는 이 명령을 모르므로 카드를 보내지 않는다 — 이 칸이 거짓이 되는 일은
    // 서버가 이 명령을 거두는 날뿐이고, 그날 카드는 숨고 도우미의 본문 글만 남는다.
    // 이 표면은 라우트가 아니라 **제안 명령의 허용**이라 404 폴딩(`serverSaysAbsent`)이 없다.
    provided: true,
    absentReason: "이 서버는 아직 설정 열기 카드를 제안하지 않아요.",
    fallback: "도우미의 안내 글대로 설정 화면을 직접 열어 주세요.",
    measured:
      "2026-10-18 실측(#3939 PR #4028): server-rust/crates/momo-agent/src/card_suggest.rs " +
      "SUGGESTABLE_COMMANDS에 settings.open이 있고, 허용목록 네 곳(레지스트리·hosted enum·" +
      "worker enum·OpenAPI SuggestableCommandId)이 한 시험으로 같다.",
  },
  githubNotifications: {
    id: "githubNotifications",
    label: "GitHub 알림",
    // #3955(U-GH1, ADR-0205 D10): 채널 ⋮ › GitHub 알림, AI › 외부 연결 › GitHub 알림, 「앱」 카드의 알림 얼굴.
    // 이 칸은 **이 코드베이스의 서버가 경로를 싣는가**를 말한다. 아직 배포되지 않은 서버에 붙으면
    // `GET …/github`가 404/405/501로 오고 `serverSaysAbsent` 폴딩이 이 문구를 쓴다(진입점이
    // 먼저 서 있다가 첫 읽기에서 접힌다). 키가 없는 서버는 503이고, 그건 「없다」가 아니라
    // 「운영자가 설정을 마쳐야 한다」라 별도 문장을 쓴다(`isGithubUnavailable`).
    provided: true,
    absentReason: "이 서버는 아직 GitHub 알림을 받지 않아요.",
    fallback: "저장소 소식은 GitHub에서 직접 보거나, 채널로 들어오는 주소(웹훅)로 받을 수 있어요.",
    measured:
      "2026-10-19 PR #4070(#3954) 소스 대조(runtime-unverified, 이 트리에는 엔진이 없다): " +
      "server-rust/bins/momo-server/src/lib.rs에 GET/PUT …/integrations/github/app, " +
      "POST …/github/app/manifest, GET …/github/installations, " +
      "POST …/github/installations/{installation}/link, GET …/workspaces/{ws}/github, " +
      "POST …/github/link, POST …/github/subscriptions, DELETE …/github/subscriptions/{subscription}가 " +
      "등록됨. 공개 경로는 GET …/github/app/callback, GET …/github/setup, POST …/github/webhook. " +
      "엔진이 이 트리에 들어오면 라우트 소스 시험으로 박는다.",
  },
  dmClosure: {
    id: "dmClosure",
    label: "목록에서 숨기기",
    // #4228(ADR-0177 증보 D6~D12, 엔진 #4227): DM 닫기를 서버가 기억해 한 기기에서 닫으면 모든 기기에서 닫힌다.
    // 이 칸은 **이 코드베이스의 서버가 경로를 싣는가**를 말한다(`githubNotifications` 와 같은 갈래). 서버가 아직 이것을
    // 싣지 않았는지는 두 겹으로 안다: ①`GET read-state` 의 모든 행에 `latest_readable_seq` 가 없다(`dmClosureProvided`,
    // 읽음 투영이 곧 탐지다 - 쓰기 없이, 첫 페인트 전에) ②닫기 경로가 404/405/501 이면 `serverSaysAbsent` 가 접는다.
    // 어느 쪽이든 클라이언트는 지금까지의 기기 로컬 원장(`sidebarDmClosure.ts`)으로 돌아간다.
    provided: true,
    absentReason: "이 서버는 아직 숨긴 대화를 기억하지 않아요.",
    fallback: "이 기기에서만 대화를 숨겨 둘 수 있어요.",
    measured:
      "2026-10-24 PR #4335(#4227) 소스 대조(runtime-unverified, track/uxui 에는 엔진이 없다): " +
      "server-rust/bins/momo-server/src/routes/dm_closure.rs가 PUT/DELETE …/channels/{ch}/closure를 " +
      "등록하고, GET …/read-state 행이 latest_readable_seq와 요청자 본인의 closed_at_seq를 싣는다. " +
      "PUT read-state 응답과 실시간 프레임에는 두 필드가 없다(D10).",
  },
};

// ---- 게이트 빌드의 이음매 --------------------------------------------------
//
// 위 표는 **프로덕션 빌드가 이야기하는 서버**에 대한 사실이다. Playwright 게이트는
// 그 서버가 아니라 자기 픽스처를 띄우고, 그 픽스처는 해당 경로를 **실제로 답한다**
// (gates/gate-workstream.mjs, gates/gate-agent-hub.mjs). 그 빌드에서까지 표면을
// 접으면 게이트는 아무것도 검증하지 못한 채 초록으로 남고, 라우트가 이식되는 날
// 아무도 그 사실을 모른다.
//
// 그래서 게이트 모드만 자기 픽스처의 형상을 선언한다. 이것은 사용자에게 기능이
// 있는 척하는 것이 아니라 **테스트 하네스가 자기 서버를 진술하는 것**이고, 같은
// 이음매를 이 코드베이스가 이미 쓰고 있다(features/agents/turnFixture.ts).
//
// 프로덕션은 이 분기에 닿을 수 없다: `vite build`는 MODE=production으로 컴파일되고
// 아래 표에 그 이름이 없다. 게이트 모드 이름은 package.json의 `--mode` 값이다.
//
// goal RN-C1: 그 모드는 `import.meta.env.MODE` 였다. `import.meta` 는 Vite 전용이라
// Metro/Hermes 에는 없으므로, 값 자체는 그대로 두고 **읽는 경로만** 호스트 포트로
// 옮겼다(웹 호스트가 같은 `import.meta.env.MODE` 를 넘긴다 — clients/web/src/lib/
// coreHost.ts). 판정도 표도 바뀌지 않는다.
const GATE_FIXTURE_SURFACES: Record<string, readonly SurfaceId[]> = {
  "workstream-gate": ["workstreams"],
  "work-console-gate": ["workConsole", "work"],
  "agent-hub-gate": ["agentRunHistory"],
  "ade-gate": ["ade"],
  // #2753: 채널 헤더 터미널 도크가 `work` 판정 뒤로 접혔다. 아래 두 픽스처는
  // work-sessions·work-hosts 를 실제로 답하고 도크를 연다
  // (gates/gate-my-sessions.mjs, scripts/capture-screens.mjs).
  // my-sessions-gate 는 사이드바 「작업 콘솔」로 WorkPanel 도 연다. #2166 이후
  // 그 진입점이 접혀 이 게이트가 선언 없이 멈춰 있었다.
  "my-sessions-gate": ["workConsole", "work"],
  design: ["work"],
};

function gateProvided(id: SurfaceId): boolean {
  const mode = buildMode();
  if (mode === "production") return false;
  return GATE_FIXTURE_SURFACES[mode]?.includes(id) ?? false;
}

/** 이 서버가 그 표면을 싣고 있는가. 진입점을 세울지 말지를 이걸로 정한다. */
export function isSurfaceProvided(id: SurfaceId): boolean {
  return SURFACES[id].provided || gateProvided(id);
}

/** 표면 한 줄 전체. 화면이 문구를 직접 짓지 않고 여기서 받아 간다. */
export function serverSurface(id: SurfaceId): ServerSurface {
  return SURFACES[id];
}

/** 판정표 전체. 테스트와 진단 화면이 표를 통째로 훑을 때 쓴다. */
export function allServerSurfaces(): readonly ServerSurface[] {
  return Object.values(SURFACES);
}
