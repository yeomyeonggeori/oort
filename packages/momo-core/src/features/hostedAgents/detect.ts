import { uuidEq, type RosterMember } from "../../lib/api";
import type { HostedAgentConnection } from "./model";
import type { HostedPresetId } from "./presets";
import { regenerateGate } from "./wizard";

// =============================================================================
// 로컬 호스티드 에이전트 감지 레지스트리 (T-5 / #1655, E4·E5).
//
// 데스크탑 셸이 수동적 시그니처(앱 번들 경로·번들 id·실행 프로세스 이름)만
// 관찰하고, 이 파일이 그 관찰을 **제품 결정**으로 바꾼다: 초대할 것인가,
// 재발급인가, 침묵인가. 위저드 단계 기계(`./wizard`)는 건드리지 않는다.
//
// ## 왜 코어에 살리는가
//
// 시그니처와 초대 문장은 웹과 폰이 같이 읽어야 하고, 셸은 관찰만 한다. 셸이
// "그록봇을 초대할까요"를 지어내면 다음 에이전트를 넣을 때 Rust와 카피가
// 갈라진다. 관찰 허용 목록의 문자열은 셸에 **같은 리터럴**로 복제된다
// (`clients/desktop/src-tauri/src/detect.rs`) — 웹뷰가 임의 경로를 넘겨
// 파일시스템 오라클이 되는 길을 막기 위해서다. 두 표가 어긋나면 아래 테스트와
// Rust 쪽 테스트가 각자 자기 리터럴을 고정하므로, 한쪽만 고친 PR 은 그 쪽에서
// 붉어진다.
//
// ## 수동적 시그니처만
//
// 그록봇 앱을 프로그램으로 제어하는 경로와 루프백 포트 스캔은 이 레지스트리에
// 자리가 없다 (패킷 §0-2). v1 시그니처는 Grok Bot 하나다.
// =============================================================================

/** v1 감지기 id. 셸 프로브의 `id` 와 같다. */
export const GROK_HOSTED_AGENT_ID = "grok";

export interface HostedAgentIdentity {
  displayName: string;
  handle: string;
}

export interface HostedAgentSignature {
  id: string;
  identity: HostedAgentIdentity;
  /**
   * 설치 경로. 셸만 읽는다. 웹 번들은 이 문자열로 파일을 열지 않는다.
   */
  bundlePaths: readonly string[];
  bundleIds: readonly string[];
  processNames: readonly string[];
  invitePrompt: string;
  inviteActionLabel: string;
  recoverPrompt: string;
  recoverActionLabel: string;
}

/**
 * 확장 가능한 레지스트리. v1 은 Grok Bot 한 줄. 다음 에이전트는 여기 한 줄과
 * 셸 허용 목록 한 줄을 같이 더한다.
 */
export const HOSTED_AGENT_SIGNATURES: readonly HostedAgentSignature[] = [
  {
    id: GROK_HOSTED_AGENT_ID,
    identity: { displayName: "그록봇", handle: "grokbot" },
    bundlePaths: ["/Applications/Grok Bot.app"],
    bundleIds: ["com.anysphere.sand"],
    processNames: ["Grok Bot"],
    invitePrompt: "그록봇을 팀에 초대할까요?",
    inviteActionLabel: "팀에 초대하기",
    recoverPrompt: "그록봇 연결 값을 다시 발급할까요?",
    recoverActionLabel: "연결 값 다시 발급",
  },
];

export function hostedAgentSignature(
  id: string
): HostedAgentSignature | null {
  return HOSTED_AGENT_SIGNATURES.find((row) => row.id === id) ?? null;
}

/** 셸이 허용 목록 한 줄에 대해 돌려주는 관찰. 제품 문장은 없다. */
export interface HostedAgentProbe {
  id: string;
  bundlePresent: boolean;
  processRunning: boolean;
}

/** 설치 또는 실행 중이면 감지. 둘 다 거짓이면 이 줄은 침묵이다. */
export function hostedAgentDetected(probe: HostedAgentProbe): boolean {
  return probe.bundlePresent || probe.processRunning;
}

// -----------------------------------------------------------------------------
// 로컬 하네스 감지 (#2813, ADR-0190 D3-a·D3-b, ADR-0193 D3)
//
// 데스크탑 셸이 이 맥에서 `claude`·`codex`를 PATH로 찾고, 찾으면 CLI 스스로의
// 상태 명령(`claude auth status`, `codex login status`)을 **종료 코드만** 보고
// 세 값으로 줄여 넘긴다. 경로·출력·계정은 넘어오지 않는다. 셸 허용목록은
// `clients/desktop/src-tauri/src/harness_status.rs`의 `STATUS_COMMANDS`이고
// id 는 아래와 같은 리터럴이다 — 양쪽 시험이 각자 자기 리터럴을 고정한다.
// 알려진 손실: CLI 설정 오류도 0 아닌 종료라 「로그인 필요」로 보인다.
// -----------------------------------------------------------------------------

/** 셸이 상태 명령을 돌리는 하네스. 셸 `STATUS_COMMANDS`의 id 와 같은 순서. */
export const LOCAL_HARNESS_IDS = ["claude", "codex"] as const;

export type LocalHarnessId = (typeof LOCAL_HARNESS_IDS)[number];

/**
 * CLI 가 스스로 알린 로그인 상태. `logged_in` = 종료 코드 0,
 * `needs_login` = 0 아님, `unknown` = 미설치·실행 실패·시간 초과.
 */
export type LocalHarnessAuth = "logged_in" | "needs_login" | "unknown";

/** 셸 `detect_local_harnesses` 한 줄. */
export interface LocalHarnessProbe {
  id: LocalHarnessId;
  installed: boolean;
  auth: LocalHarnessAuth;
}

const LOCAL_HARNESS_AUTH: readonly LocalHarnessAuth[] = [
  "logged_in",
  "needs_login",
  "unknown",
];

/**
 * 셸 응답(또는 브라우저의 빈 응답)을 허용목록 순서의 두 줄로 고친다.
 * 모르는 id·필드는 버리고, 모르는 auth 는 `unknown`, 미설치면 auth 도
 * `unknown`이다. 없는 줄은 미설치로 채운다.
 */
export function normalizeLocalHarnessProbes(raw: unknown): LocalHarnessProbe[] {
  const rows = Array.isArray(raw) ? raw : [];
  return LOCAL_HARNESS_IDS.map((id) => {
    const row = rows.find(
      (candidate): candidate is Record<string, unknown> =>
        typeof candidate === "object" &&
        candidate !== null &&
        (candidate as Record<string, unknown>).id === id
    );
    const installed = row?.installed === true;
    const auth =
      installed &&
      LOCAL_HARNESS_AUTH.includes(row?.auth as LocalHarnessAuth)
        ? (row?.auth as LocalHarnessAuth)
        : "unknown";
    return { id, installed, auth };
  });
}

// -----------------------------------------------------------------------------
// 내 도구 4종 감지 (#6494, ADR-0228 D1 · 상한 · 로1)
//
// `LOCAL_HARNESS_IDS`(앞 둘: claude · codex)는 설치와 공식 로그인 상태를 보고,
// `INSTALL_ONLY_TOOL_IDS`(뒤 둘: grok · antigravity)는 설치 여부만 본다(로그인 검사 0회).
// 첫 실행 · 구독 추가 창 · 로그인 창 등은 `LOCAL_HARNESS_IDS`와
// `normalizeLocalHarnessProbes`만 읽어 새 두 도구의 로그인 UI가 0개로 남는다.
// -----------------------------------------------------------------------------

/** 설치 여부만 확인하는 도구. 셸 `INSTALL_ONLY_TOOLS`의 id와 같은 순서. */
export const INSTALL_ONLY_TOOL_IDS = ["grok", "antigravity"] as const;

export type InstallOnlyToolId = (typeof INSTALL_ONLY_TOOL_IDS)[number];

/** 데스크탑 앱이 이 컴퓨터에서 찾는 도구 넷. 셸 `detect_local_harnesses` 순서. */
export const LOCAL_TOOL_IDS = [
  ...LOCAL_HARNESS_IDS,
  ...INSTALL_ONLY_TOOL_IDS,
] as const;

export type LocalToolId = (typeof LOCAL_TOOL_IDS)[number];

/**
 * 도구 이름 한 표(ADR-0228 증보 2026-12-10 A4). 제품 이름이라 일곱 언어 모두 같은 글자다.
 * 화면에 보이는 도구 이름의 정본이다. 모델을 부르는 말(「{이름}의 Claude」)은 표 밖이다.
 */
export const LOCAL_TOOL_NAME: Readonly<Record<LocalToolId, string>> = {
  claude: "Claude Code",
  codex: "Codex CLI",
  grok: "Grok Build",
  antigravity: "Antigravity",
};

/** 셸 `detect_local_harnesses` 한 줄(네 도구). 경로 · 버전 · 계정 · 출력은 0글자. */
export interface LocalToolProbe {
  id: LocalToolId;
  installed: boolean;
  auth: LocalHarnessAuth;
}

export function isAuthCheckedToolId(id: LocalToolId): id is LocalHarnessId {
  return (LOCAL_HARNESS_IDS as readonly string[]).includes(id);
}

/**
 * 셸 응답(또는 브라우저의 빈 응답)을 허용목록 순서의 네 줄로 고친다.
 * 모르는 id · 추가 필드는 버리고, 설치 여부만 보는 뒤 둘(`grok` · `antigravity`)은
 * 입력에 어떤 `auth` 값이 와도 항상 `unknown`으로 고정한다.
 */
export function normalizeLocalToolProbes(raw: unknown): LocalToolProbe[] {
  const rows = Array.isArray(raw) ? raw : [];
  return LOCAL_TOOL_IDS.map((id) => {
    const row = rows.find(
      (candidate): candidate is Record<string, unknown> =>
        typeof candidate === "object" &&
        candidate !== null &&
        (candidate as Record<string, unknown>).id === id
    );
    const installed = row?.installed === true;
    const auth =
      installed &&
      isAuthCheckedToolId(id) &&
      LOCAL_HARNESS_AUTH.includes(row?.auth as LocalHarnessAuth)
        ? (row?.auth as LocalHarnessAuth)
        : "unknown";
    return { id, installed, auth };
  });
}

export type HostedInviteKind = "invite" | "recover";

export interface HostedInvitePlan {
  kind: HostedInviteKind;
  signatureId: string;
  displayName: string;
  handle: string;
  prompt: string;
  actionLabel: string;
  /** 재발급할 기존 연결. invite 에는 없다. */
  connectionId?: string;
  /**
   * 위저드가 열리자마자 밟을 발급. 핸들이 이미 쓰이면 create 를 생략해
   * identity 단계로 떨어진다 (수동 폴백).
   */
  autoAdvance?: "create" | "regenerate";
}

function foldHandle(raw: string): string {
  return raw.trim().toLowerCase();
}

function foldName(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * 목록 행의 멤버가 그록 시그니처와 같으면 grok recipe, 아니면 generic.
 * 와이어에 preset 열이 없으므로(#1405) 디렉터리 정체성이 행이 가진 전부다.
 */
export function hostedPresetIdForMember(
  member: { handle?: string; displayName?: string } | null | undefined
): HostedPresetId {
  const grok = hostedAgentSignature(GROK_HOSTED_AGENT_ID);
  if (!member || !grok) return "generic";
  if (
    foldHandle(member.handle ?? "") === foldHandle(grok.identity.handle) ||
    foldName(member.displayName ?? "") === foldName(grok.identity.displayName)
  ) {
    return "grok";
  }
  return "generic";
}

function isUsableAgent(member: RosterMember): boolean {
  return (
    member.kind === "agent" &&
    member.status !== "deleted" &&
    member.status !== "suspended"
  );
}

/** 이 identity 에 해당하는 에이전트 멤버. 핸들이 이름보다 앞선다. */
export function matchHostedAgentMember(
  members: readonly RosterMember[],
  identity: HostedAgentIdentity
): RosterMember | null {
  const handle = foldHandle(identity.handle);
  const byHandle = members.find(
    (member) => isUsableAgent(member) && foldHandle(member.handle) === handle
  );
  if (byHandle) return byHandle;
  const name = foldName(identity.displayName);
  return (
    members.find(
      (member) =>
        isUsableAgent(member) && foldName(member.displayName) === name
    ) ?? null
  );
}

function connectionForMember(
  connections: readonly HostedAgentConnection[],
  memberId: string
): HostedAgentConnection | null {
  const mine = connections.filter((row) => uuidEq(row.agentMemberId, memberId));
  return mine.find((row) => regenerateGate(row).allowed) ?? mine[0] ?? null;
}

function handleTaken(
  members: readonly RosterMember[],
  handle: string
): boolean {
  const folded = foldHandle(handle);
  return members.some(
    (member) =>
      member.status !== "deleted" && foldHandle(member.handle) === folded
  );
}

/**
 * 감지 관찰 + 명부 + 연결 목록 → 초대 한 줄, 또는 침묵(`null`).
 *
 * 미감지는 호출부가 그리지 않는다. 활성 연결은 재발급이 409 이므로 같은 침묵이다.
 */
export function planHostedInvite(input: {
  probes: readonly HostedAgentProbe[];
  members: readonly RosterMember[];
  connections: readonly HostedAgentConnection[];
  signatureId?: string;
}): HostedInvitePlan | null {
  const signature = hostedAgentSignature(
    input.signatureId ?? GROK_HOSTED_AGENT_ID
  );
  if (!signature) return null;
  const probe = input.probes.find((row) => row.id === signature.id);
  if (!probe || !hostedAgentDetected(probe)) return null;

  const member = matchHostedAgentMember(input.members, signature.identity);
  const connection = member
    ? connectionForMember(input.connections, member.id)
    : null;

  if (connection && regenerateGate(connection).allowed) {
    return {
      kind: "recover",
      signatureId: signature.id,
      displayName: signature.identity.displayName,
      handle: signature.identity.handle,
      prompt: signature.recoverPrompt,
      actionLabel: signature.recoverActionLabel,
      connectionId: connection.id,
      autoAdvance: "regenerate",
    };
  }
  if (connection) return null;

  const taken = handleTaken(input.members, signature.identity.handle);
  return {
    kind: "invite",
    signatureId: signature.id,
    displayName: signature.identity.displayName,
    handle: signature.identity.handle,
    prompt: signature.invitePrompt,
    actionLabel: signature.inviteActionLabel,
    ...(taken ? {} : { autoAdvance: "create" as const }),
  };
}
