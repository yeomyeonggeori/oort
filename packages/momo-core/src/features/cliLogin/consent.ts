import { ApiError } from "../../lib/api";
import type { LocaleService } from "../../i18n/context";
import type { MessageRef, PlainMessageKey } from "../../i18n/keys";
import { NetworkError, networkErrorMessage } from "../../lib/http";
import {
  bool,
  num,
  record,
  str,
  stringArrayField,
  WireShapeError,
} from "../../lib/wire";
import { ROLE_KEYS, roleKeyLabel, type RoleKey } from "../directory/model";
import type { DevTool } from "../auth/devAccess";
import { isOauthRequestExpired } from "../hostedAgents/oauthConsent";

// 문구는 `i18n/catalogs/<언어>/cliLogin.json`에 있다. 여기는 어느 자리가 어느 키를 읽는지만 정하고, 문장은 화면이
// 그릴 때 지금 언어로 푼다. 값 둘 이상을 엮어 문장을 짓는 함수만 `formatMessage`를 첫 인자로 받는다.
type FormatMessage = LocaleService["formatMessage"];

// =============================================================================
// 명령줄(oort CLI) 브라우저 로그인 동의 (ADR-0216 D6-나, #4700).
//
// 터미널의 `oort login`이 브라우저를 열면 서버가 서명한 요청 봉투 하나를 이 화면
// (`/oauth/cli?request=`)으로 넘기고, 로그인한 사람이 여기서 허용·거절을 정한다.
// 이 파일은 그 화면의 **판정과 문구**만 든다(모양은 hostedAgents/oauthConsent.ts와
// 같다). 화면은 그 위에 얇게 얹힌다.
//
// ## 규율 1: 화면이 아는 것은 서버가 preview로 돌려준 사실뿐이다
//
// URL에서 읽는 것은 서버가 서명한 opaque `request` 하나다. 클라이언트 이름·서버
// 호스트·워크스페이스·승인하는 나·범위는 전부 preview 응답에서 오고, 파서는 스프레드
// 가 아니라 이름 붙은 필드를 다시 짓는다. 비밀값은 어느 타입에도 실리지 않는다.
//
// ## 규율 2: 기기 이름은 연결하는 쪽이 정한 값이다
//
// `deviceName`은 CLI가 자기를 부른 이름이고 서버가 보증하지 않는다. 그래서 화면은
// 늘 그 사실을 같이 말하고(ADR-0180 C9), 글자는 보이는 모양을 속일 수 있는 제어·방향
// 문자를 걷어낸 뒤에만 그린다(`displayDeviceName`). 이 값과 서버 호스트를 터미널에
// 보이는 값과 대조하게 하는 것이 중계 피싱(ADR-0216 T4)의 방어다.
//
// ## 규율 3: 결정 뒤에 따라갈 곳은 이 기기의 루프백 콜백뿐이다
//
// 서버가 돌려준 `redirectTo`가 `http://127.0.0.1:<포트>/callback` 모양이 아니면
// 따라가지 않는다(`safeCliRedirect`). 서버를 믿더라도 브라우저를 다른 곳으로 보내는
// 마지막 한 걸음은 이 모양으로만 열린다.
// =============================================================================

// ---- 범위 -------------------------------------------------------------------

export const CLI_SCOPE_IDENTITY = "dev:identity";
export const CLI_SCOPE_CHANNELS_READ = "dev:channels:read";
export const CLI_SCOPE_MESSAGES_READ = "dev:messages:read";
export const CLI_SCOPE_MESSAGES_WRITE = "dev:messages:write";
export const CLI_SCOPE_INBOX_READ = "dev:inbox:read";
export const CLI_SCOPE_SEARCH = "dev:search";
export const CLI_SCOPE_REACTIONS_WRITE = "dev:reactions:write";
export const CLI_SCOPE_DMS_OPEN = "dev:dms:open";
export const CLI_SCOPE_READ_STATE_WRITE = "dev:read-state:write";
export const CLI_SCOPE_MEMBERS_READ = "dev:members:read";

/** 서버 `DEV_SCOPES`와 같은 이름·같은 순서(openapi `DevScope`, ADR-0216 D15). */
export const CLI_SCOPES = [
  CLI_SCOPE_IDENTITY,
  CLI_SCOPE_CHANNELS_READ,
  CLI_SCOPE_MESSAGES_READ,
  CLI_SCOPE_MESSAGES_WRITE,
  CLI_SCOPE_INBOX_READ,
  CLI_SCOPE_SEARCH,
  CLI_SCOPE_REACTIONS_WRITE,
  CLI_SCOPE_DMS_OPEN,
  CLI_SCOPE_READ_STATE_WRITE,
  CLI_SCOPE_MEMBERS_READ,
] as const;

export type CliScope = (typeof CLI_SCOPES)[number];

/**
 * 프로젝트를 골랐을 때만 여는 범위(ADR-0236 D9). 고르지 않은 연결은 어느 프로젝트의 업무에도 닿지 않아서, `CLI_SCOPES`에 넣지 않고
 * 프리셋 · 직접 고르기 · 고르지 않은 전송 본문 어디에도 싣지 않는다. 미리 보기는 따로 든 칸(`workScopes`)으로만 말한다.
 */
export const CLI_WORK_SCOPES = ["dev:work:read", "dev:work:write", "dev:work:report"] as const;
export type CliWorkScope = (typeof CLI_WORK_SCOPES)[number];

/** 「읽기」 3범위: 읽기에 딸린 범위들이 모두 함께 필요로 하는 선행 범위(ADR-0216 D15). */
export const CLI_READ_SCOPES: readonly CliScope[] = [
  CLI_SCOPE_CHANNELS_READ,
  CLI_SCOPE_MESSAGES_READ,
  CLI_SCOPE_INBOX_READ,
];

/** 「읽기만」 프리셋과 게스트 역할 상한(ADR-0216 D4 · D29). */
export const CLI_READ_ONLY_SCOPES: readonly CliScope[] = [
  CLI_SCOPE_IDENTITY,
  CLI_SCOPE_CHANNELS_READ,
  CLI_SCOPE_MESSAGES_READ,
  CLI_SCOPE_INBOX_READ,
];

/** 「읽기와 보내기」 프리셋: 읽기 + 메시지 보내기만(나머지 5개 추가 범위는 직접 고르기에서만 연다). */
export const CLI_READ_SEND_SCOPES: readonly CliScope[] = [
  CLI_SCOPE_IDENTITY,
  CLI_SCOPE_CHANNELS_READ,
  CLI_SCOPE_MESSAGES_READ,
  CLI_SCOPE_MESSAGES_WRITE,
  CLI_SCOPE_INBOX_READ,
];

/** 읽기에 딸린 범위 5종(ADR-0216 D15). 하나라도 켜면 읽기도 함께 켜진다. */
export const CLI_READ_DEPENDENT_SCOPES: readonly CliScope[] = [
  CLI_SCOPE_MESSAGES_WRITE,
  CLI_SCOPE_SEARCH,
  CLI_SCOPE_REACTIONS_WRITE,
  CLI_SCOPE_DMS_OPEN,
  CLI_SCOPE_READ_STATE_WRITE,
];

/** 고른 채널만 쓰는 요청에는 추가할 수 없는 범위 2종(ADR-0216 D22 · D28). */
export const CLI_UNRESTRICTED_ONLY_SCOPES: readonly CliScope[] = [
  CLI_SCOPE_DMS_OPEN,
  CLI_SCOPE_MEMBERS_READ,
];

export function isCliScope(value: string): value is CliScope {
  return (CLI_SCOPES as readonly string[]).includes(value);
}

/** 이 빌드가 이름을 아는 범위만, 정규 순서로, 중복 없이. */
function keepKnownScopes(raw: readonly string[]): CliScope[] {
  const wanted = new Set<CliScope>();
  for (const scope of raw) {
    if (isCliScope(scope)) wanted.add(scope);
  }
  return CLI_SCOPES.filter((scope) => wanted.has(scope));
}

// ---- preview 응답 -----------------------------------------------------------

/**
 * 동의 화면이 사람에게 보여 줄 사실 전부. **전부 서버에서 왔고**, 비밀값은 없다.
 * `deviceName`은 화면에 그려도 되는 모양으로 이미 걸렀고, 보내지 않았으면 null이다.
 */
export interface CliConsentPreview {
  clientName: string;
  serverHost: string;
  workspaceName: string;
  memberDisplayName: string;
  /** 서버가 보낸 알려진 역할 키. 유효한 역할이 아니면 파서가 거절한다. 화면이 현재 언어로 푼다(`cliConsentRoleLabel`). */
  role: RoleKey;
  deviceName: string | null;
  /** 요청이 담은 범위(이 빌드가 아는 것만). 허용할 수 있는 범위의 상한이다. */
  requestedScopes: CliScope[];
  /** 요청 ∩ 워크스페이스 관리자 상한 ∩ 역할 상한(지금 실제로 승인할 수 있는 범위). */
  approvableScopes: CliScope[];
  /** 요청 중 워크스페이스 관리자 상한에 막힌 범위. */
  cappedScopes: CliScope[];
  /** 요청 중 호출자 역할 상한에 막힌 범위. */
  roleDeniedScopes: CliScope[];
  /** 고른 채널만 쓰는 요청 여부(ADR-0216 D22 · D28). true면 새 DM · 멤버 보기를 추가할 수 없다. */
  channelRestricted: boolean;
  /** 프로젝트를 고르면 열 수 있는 업무 범위. 비어 있으면 프로젝트를 묻지 않는다: 요청 밖이거나, 상한 · 역할 · 채널 한정에 막혔다. */
  workScopes: CliWorkScope[];
  /** 「읽기와 보내기」를 고를 수 있는가: 서버가 true라 했고 쓰기가 승인 가능하며 게스트가 아닐 때만. */
  canSend: boolean;
  expiresAtMs: number;
  accessMinutes: number;
  idleDays: number;
  maxDays: number;
}

function isDisplayUnsafe(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x061c ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x2028 && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x2064) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069) ||
    codePoint === 0xfeff
  );
}

/**
 * 연결하는 쪽이 정한 기기 이름을 화면에 그려도 되는 모양으로 건다. 제어 문자와
 * 보이는 순서를 뒤집거나 글자를 숨기는 방향·너비 없는 문자를 걷어내고 공백을 한
 * 칸으로 모은다. 남는 것이 없으면 null(이름을 보내지 않은 것과 같다).
 */
export function displayDeviceName(raw: string): string | null {
  const spaced = raw.replace(/\s+/g, " ");
  const kept = Array.from(spaced)
    .filter((char) => !isDisplayUnsafe(char.codePointAt(0) ?? 0))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return kept === "" ? null : kept;
}

function roleKeyOf(role: string | undefined): RoleKey | null {
  if (role === undefined) return null;
  return (ROLE_KEYS as readonly string[]).includes(role) ? (role as RoleKey) : null;
}

/** 동의 화면의 역할 이름. 알려진 역할 키가 있으면 현재 언어 사전에서 푼다. */
export function cliConsentRoleLabel(
  preview: { role: RoleKey | null },
  formatMessage?: FormatMessage
): string | null {
  return preview.role !== null ? roleKeyLabel(preview.role, undefined, formatMessage) : null;
}

function approvableWorkScopes(row: {
  requested: readonly string[]; approvable: readonly string[]; blocked: readonly string[]; closed: boolean;
}): CliWorkScope[] {
  if (row.closed) return [];
  const open = CLI_WORK_SCOPES.filter((s) => row.requested.includes(s) && row.approvable.includes(s) && !row.blocked.includes(s));
  // 만들기와 진행하기는 보기 없이 서지 않는다(서버도 그 조합을 거절한다).
  return open.includes("dev:work:read") ? open : [];
}

/**
 * preview 한 줄을 이름 붙은 필드로 다시 짓는다 (규율 1). 필수 칸(정책 배열 셋과 유효한 역할 포함)이
 * 하나라도 빠지거나 보내기 판정(`canSend`)이 승인 가능 범위와 어긋나면 반쯤 그린 화면 대신
 * `WireShapeError`를 던진다: 신뢰를 내주는 자리라 정책을 확인하지 못하면 승인 화면을 열지 않는다.
 */
export function parseCliConsentPreview(wire: unknown): CliConsentPreview {
  const row = record(wire);
  const clientName = str(row, "clientName");
  const serverHost = str(row, "serverHost");
  const workspaceName = str(row, "workspaceName");
  const memberDisplayName = str(row, "memberDisplayName");
  const role = roleKeyOf(str(row, "role"));
  const requestedRaw = stringArrayField(row, "requestedScopes");
  const approvableRaw = stringArrayField(row, "approvableScopes");
  const cappedRaw = stringArrayField(row, "cappedScopes");
  const roleDeniedRaw = stringArrayField(row, "roleDeniedScopes");
  const canSendWire = bool(row, "canSend");
  const expiresAtMs = num(row, "expiresAtMs");
  const accessMinutes = num(row, "accessMinutes");
  const idleDays = num(row, "idleDays");
  const maxDays = num(row, "maxDays");
  const rawDeviceName = row?.deviceName;
  const rawChannelRestricted = row?.channelRestricted;
  if (
    !clientName ||
    !serverHost ||
    !workspaceName ||
    !memberDisplayName ||
    role === null ||
    requestedRaw === null ||
    approvableRaw === null ||
    cappedRaw === null ||
    roleDeniedRaw === null ||
    canSendWire === undefined ||
    expiresAtMs === undefined ||
    accessMinutes === undefined ||
    idleDays === undefined ||
    maxDays === undefined ||
    (rawDeviceName !== undefined &&
      rawDeviceName !== null &&
      typeof rawDeviceName !== "string") ||
    (rawChannelRestricted !== undefined && typeof rawChannelRestricted !== "boolean")
  ) {
    throw new WireShapeError();
  }
  const requestedScopes = keepKnownScopes(requestedRaw);
  // 아는 범위가 하나도 없는 요청은 허용해도 열리는 것이 없다. 그 버튼을 그리지 않는다.
  if (requestedScopes.length === 0 && !CLI_WORK_SCOPES.some((s) => requestedRaw.includes(s))) throw new WireShapeError();
  const isGuest = role === "guest";
  const channelRestricted = rawChannelRestricted === true;
  const workScopes = approvableWorkScopes({
    requested: requestedRaw,
    approvable: approvableRaw,
    blocked: [...cappedRaw, ...roleDeniedRaw],
    closed: isGuest || channelRestricted,
  });
  const requestedSet = new Set<CliScope>(requestedScopes);
  const cappedScopes = keepKnownScopes(cappedRaw).filter((scope) => requestedSet.has(scope));
  const roleDeniedFromWire = keepKnownScopes(roleDeniedRaw).filter((scope) =>
    requestedSet.has(scope)
  );
  const roleDeniedScopes = isGuest
    ? keepKnownScopes([
        ...roleDeniedFromWire,
        ...requestedScopes.filter((scope) => !CLI_READ_ONLY_SCOPES.includes(scope)),
      ])
    : roleDeniedFromWire;
  const blockedSet = new Set<CliScope>([...cappedScopes, ...roleDeniedScopes]);
  const approvableFromWire = keepKnownScopes(approvableRaw);
  const approvableScopes = approvableFromWire.filter((scope) => {
    if (!requestedSet.has(scope) || blockedSet.has(scope)) return false;
    if (isGuest && !CLI_READ_ONLY_SCOPES.includes(scope)) return false;
    if (channelRestricted && CLI_UNRESTRICTED_ONLY_SCOPES.includes(scope)) return false;
    return true;
  });
  const wireHasSend = approvableFromWire.includes(CLI_SCOPE_MESSAGES_WRITE);
  const effectiveCanSend = !isGuest && approvableScopes.includes(CLI_SCOPE_MESSAGES_WRITE);
  if (canSendWire !== wireHasSend || canSendWire !== effectiveCanSend) {
    throw new WireShapeError();
  }
  return {
    clientName,
    serverHost,
    workspaceName,
    memberDisplayName,
    role,
    deviceName:
      typeof rawDeviceName === "string" ? displayDeviceName(rawDeviceName) : null,
    requestedScopes,
    approvableScopes,
    cappedScopes,
    roleDeniedScopes,
    channelRestricted,
    workScopes,
    canSend: effectiveCanSend,
    expiresAtMs,
    accessMinutes,
    idleDays,
    maxDays,
  };
}

// ---- 허용 범위(프리셋 셋 + 직접 고르기) --------------------------------------

/** 세 갈래 프리셋: 읽기만 · 읽기와 보내기 · 직접 고르기(ADR-0216 D15). */
export type CliScopePreset = "read" | "read-send" | "custom";

export const CLI_DEFAULT_PRESET: CliScopePreset = "read";

/** 직접 고르기의 선택 단위 9개(현재 7개 + 업무 계약 전 2개, ADR-0216 D15). */
export const CLI_SCOPE_GROUP_ORDER = [
  "read",
  "send",
  "search",
  "reactions",
  "dms",
  "read_state",
  "members",
  "work_read",
  "work_write",
] as const;

export type CliScopeGroupId = (typeof CLI_SCOPE_GROUP_ORDER)[number];

export const CLI_SELECTABLE_SCOPE_GROUPS = [
  "read",
  "send",
  "search",
  "reactions",
  "dms",
  "read_state",
  "members",
] as const;

export type CliSelectableScopeGroupId = (typeof CLI_SELECTABLE_SCOPE_GROUPS)[number];

export const CLI_READ_DEPENDENT_GROUPS: readonly CliSelectableScopeGroupId[] = [
  "send",
  "search",
  "reactions",
  "dms",
  "read_state",
];

export const CLI_UNRESTRICTED_ONLY_GROUPS: readonly CliSelectableScopeGroupId[] = [
  "dms",
  "members",
];

export type CliScopeGroupLockReason =
  | "not-requested"
  | "capped"
  | "role-denied"
  | "channel-restricted"
  | "pre-contract";

export type CliScopeGroupState = "allowed" | CliScopeGroupLockReason;

export interface CliScopeGroupChoice {
  id: CliScopeGroupId;
  label: string;
  detail: string;
  state: CliScopeGroupState;
  disabled: boolean;
}

const GROUP_SCOPES: Readonly<Record<CliSelectableScopeGroupId, readonly CliScope[]>> = {
  read: CLI_READ_SCOPES,
  send: [CLI_SCOPE_MESSAGES_WRITE],
  search: [CLI_SCOPE_SEARCH],
  reactions: [CLI_SCOPE_REACTIONS_WRITE],
  dms: [CLI_SCOPE_DMS_OPEN],
  read_state: [CLI_SCOPE_READ_STATE_WRITE],
  members: [CLI_SCOPE_MEMBERS_READ],
};

const GROUP_LABEL_KEYS = {
  read: "cliLogin.custom.readLabel",
  send: "cliLogin.custom.sendLabel",
  search: "cliLogin.custom.searchLabel",
  reactions: "cliLogin.custom.reactionsLabel",
  dms: "cliLogin.custom.dmsLabel",
  read_state: "cliLogin.custom.readStateLabel",
  members: "cliLogin.custom.membersLabel",
  work_read: "cliLogin.custom.workReadLabel",
  work_write: "cliLogin.custom.workWriteLabel",
} as const satisfies Record<CliScopeGroupId, PlainMessageKey>;

const GROUP_DETAIL_KEYS = {
  read: "cliLogin.custom.readDetail",
  send: "cliLogin.custom.sendDetail",
  search: "cliLogin.custom.searchDetail",
  reactions: "cliLogin.custom.reactionsDetail",
  dms: "cliLogin.custom.dmsDetail",
  read_state: "cliLogin.custom.readStateDetail",
  members: "cliLogin.custom.membersDetail",
} as const satisfies Record<CliSelectableScopeGroupId, PlainMessageKey>;

const GROUP_LOCK_REASON_KEYS = {
  "not-requested": "cliLogin.custom.notRequested",
  capped: "cliLogin.custom.capped",
  "role-denied": "cliLogin.custom.roleDenied",
  "channel-restricted": "cliLogin.custom.channelRestricted",
  "pre-contract": "cliLogin.custom.workUnavailable",
} as const satisfies Record<CliScopeGroupLockReason, PlainMessageKey>;

/** 프리셋·직접 고르기 판정이 읽는 미리 보기 범위 요약. 정책 배열 셋과 유효한 역할이 모두 있어야 승인 가능하다. */
export type CliScopePreviewLike = Pick<CliConsentPreview, "canSend" | "requestedScopes"> &
  Partial<
    Pick<
      CliConsentPreview,
      "approvableScopes" | "cappedScopes" | "roleDeniedScopes" | "channelRestricted"
    >
  > & {
    role?: RoleKey | null;
  };

interface NormalizedPreviewScopes {
  policyValid: boolean;
  role: RoleKey | null;
  requested: CliScope[];
  approvable: CliScope[];
  capped: CliScope[];
  roleDenied: CliScope[];
  channelRestricted: boolean;
  canSend: boolean;
}

function normalizePreviewScopes(preview: CliScopePreviewLike): NormalizedPreviewScopes {
  const role = roleKeyOf(preview.role ?? undefined);
  const isGuest = role === "guest";
  const channelRestricted = preview.channelRestricted === true;
  const requested = keepKnownScopes(preview.requestedScopes);
  const hasPolicyArrays =
    Array.isArray(preview.approvableScopes) &&
    Array.isArray(preview.cappedScopes) &&
    Array.isArray(preview.roleDeniedScopes);
  if (role === null || !hasPolicyArrays) {
    return {
      policyValid: false,
      role,
      requested,
      approvable: [],
      capped: [],
      roleDenied: [],
      channelRestricted,
      canSend: false,
    };
  }
  const requestedSet = new Set<CliScope>(requested);
  const capped = keepKnownScopes(preview.cappedScopes ?? []).filter((s) => requestedSet.has(s));
  const wireRoleDenied = keepKnownScopes(preview.roleDeniedScopes ?? []).filter((s) =>
    requestedSet.has(s)
  );
  const roleDenied = isGuest
    ? keepKnownScopes([
        ...wireRoleDenied,
        ...requested.filter((s) => !CLI_READ_ONLY_SCOPES.includes(s)),
      ])
    : wireRoleDenied;
  const blocked = new Set<CliScope>([...capped, ...roleDenied]);
  const approvableFromInput = keepKnownScopes(preview.approvableScopes ?? []);
  const approvable = approvableFromInput.filter((s) => {
    if (!requestedSet.has(s) || blocked.has(s)) return false;
    if (isGuest && !CLI_READ_ONLY_SCOPES.includes(s)) return false;
    if (channelRestricted && CLI_UNRESTRICTED_ONLY_SCOPES.includes(s)) return false;
    return true;
  });
  const wireHasSend = approvableFromInput.includes(CLI_SCOPE_MESSAGES_WRITE);
  const effectiveCanSend = !isGuest && approvable.includes(CLI_SCOPE_MESSAGES_WRITE);
  if (preview.canSend !== wireHasSend || preview.canSend !== effectiveCanSend) {
    return {
      policyValid: false,
      role,
      requested,
      approvable: [],
      capped,
      roleDenied,
      channelRestricted,
      canSend: false,
    };
  }
  return {
    policyValid: true,
    role,
    requested,
    approvable,
    capped,
    roleDenied,
    channelRestricted,
    canSend: effectiveCanSend,
  };
}

/** 미리 보기 응답에 세 정책 배열 · 유효한 역할 · 일관된 보내기 판정이 모두 갖춰졌는가. */
export function isCliPreviewPolicyValid(preview: CliScopePreviewLike): boolean {
  return normalizePreviewScopes(preview).policyValid;
}

/** 직접 고르기의 한 항목 상태: 선택 가능하거나 잠긴 이유(요청 밖 · 상한 밖 · 역할 밖 · 채널 한정 · 업무 계약 전). */
export function cliScopeGroupState(
  preview: CliScopePreviewLike,
  group: CliScopeGroupId
): CliScopeGroupState {
  if (group === "work_read" || group === "work_write") return "pre-contract";
  const sets = normalizePreviewScopes(preview);
  if (!sets.policyValid) return "capped";
  if (sets.channelRestricted && CLI_UNRESTRICTED_ONLY_GROUPS.includes(group)) {
    return "channel-restricted";
  }
  if (group === "read") {
    const requestedRead = CLI_READ_SCOPES.filter((s) => sets.requested.includes(s));
    if (requestedRead.length === 0) return "not-requested";
    const approvableRead = CLI_READ_SCOPES.filter((s) => sets.approvable.includes(s));
    if (approvableRead.length > 0) return "allowed";
    if (requestedRead.some((s) => sets.capped.includes(s))) return "capped";
    if (requestedRead.some((s) => sets.roleDenied.includes(s))) return "role-denied";
    return "capped";
  }
  const scope = GROUP_SCOPES[group][0];
  if (!scope || !sets.requested.includes(scope)) return "not-requested";
  if (sets.capped.includes(scope)) return "capped";
  if (sets.roleDenied.includes(scope) || sets.role === "guest") return "role-denied";
  if (!sets.approvable.includes(scope)) return "capped";
  if (CLI_READ_DEPENDENT_GROUPS.includes(group)) {
    const readState = cliScopeGroupState(preview, "read");
    if (readState !== "allowed") return readState;
    if (CLI_READ_SCOPES.some((s) => sets.capped.includes(s))) return "capped";
  }
  return "allowed";
}

function isSelectableGroupId(value: string): value is CliSelectableScopeGroupId {
  return (CLI_SELECTABLE_SCOPE_GROUPS as readonly string[]).includes(value);
}

/** 직접 고르기 선택을 허용 가능한 교집합 + 읽기 의존 폐포로 정규화한다. */
export function normalizeCliCustomGroups(
  preview: CliScopePreviewLike,
  selected: readonly string[]
): CliSelectableScopeGroupId[] {
  const kept = new Set<CliSelectableScopeGroupId>();
  for (const raw of selected) {
    if (!isSelectableGroupId(raw)) continue;
    if (cliScopeGroupState(preview, raw) === "allowed") kept.add(raw);
  }
  const hasDependent = CLI_READ_DEPENDENT_GROUPS.some((group) => kept.has(group));
  if (hasDependent) {
    if (cliScopeGroupState(preview, "read") === "allowed") {
      kept.add("read");
    } else {
      for (const group of CLI_READ_DEPENDENT_GROUPS) kept.delete(group);
    }
  }
  return CLI_SELECTABLE_SCOPE_GROUPS.filter((group) => kept.has(group));
}

/** 직접 고르기의 처음 값: 읽기가 허용되면 읽기만 켜고(최소 권한), 아니면 빈 목록. */
export function initialCliCustomGroups(
  preview: CliScopePreviewLike
): CliSelectableScopeGroupId[] {
  return cliScopeGroupState(preview, "read") === "allowed" ? ["read"] : [];
}

/**
 * 직접 고르기 체크박스 토글 규칙(ADR-0216 D15):
 * - 읽기에 딸린 범위(보내기 · 검색 · 반응 · 새 DM · 읽음 처리)를 켜면 읽기도 함께 켜진다.
 * - 읽기를 끄면 읽기에 딸린 범위도 함께 꺼져 의존이 깨진 조합을 만들지 않는다.
 * - 잠긴 항목(요청 밖 · 상한 밖 · 역할 밖 · 채널 한정 · 업무)은 선택에 들어갈 수 없다. 업무는 프로젝트를 골라야 열린다.
 */
export function nextCliCustomGroups(
  preview: CliScopePreviewLike,
  current: readonly string[],
  nextRaw: readonly string[]
): CliSelectableScopeGroupId[] {
  const prev = normalizeCliCustomGroups(preview, current);
  const removedRead = prev.includes("read") && !nextRaw.includes("read");
  if (removedRead) {
    const remaining = nextRaw.filter(
      (id) =>
        id !== "read" &&
        !(CLI_READ_DEPENDENT_GROUPS as readonly string[]).includes(id)
    );
    return normalizeCliCustomGroups(preview, remaining);
  }
  return normalizeCliCustomGroups(preview, nextRaw);
}

/** 직접 고르기 목록 9개(현재 7개 + 업무 계약 전 2개)와 각 항목의 잠금 사유. */
export function cliCustomScopeChoices(
  formatMessage: FormatMessage,
  preview: CliScopePreviewLike
): CliScopeGroupChoice[] {
  return CLI_SCOPE_GROUP_ORDER.map((id) => {
    const state = cliScopeGroupState(preview, id);
    const detail =
      state === "allowed" && isSelectableGroupId(id)
        ? formatMessage(GROUP_DETAIL_KEYS[id])
        : formatMessage(GROUP_LOCK_REASON_KEYS[state === "allowed" ? "pre-contract" : state]);
    return {
      id,
      label: formatMessage(GROUP_LABEL_KEYS[id]),
      detail,
      state,
      disabled: state !== "allowed",
    };
  });
}

/** 이 요청에서 승인할 수 있는 범위가 하나 이상 남아 있는가(정책 불완전 또는 전부 상한 차단이면 false). */
export function cliHasApprovableScope(preview: CliScopePreviewLike): boolean {
  const sets = normalizePreviewScopes(preview);
  if (!sets.policyValid || sets.approvable.length === 0) return false;
  if (sets.role === "guest") {
    const readState = cliScopeGroupState(preview, "read");
    if (readState === "allowed") return true;
    return sets.capped.length === 0 && sets.approvable.includes(CLI_SCOPE_IDENTITY);
  }
  if (CLI_SELECTABLE_SCOPE_GROUPS.some((group) => cliScopeGroupState(preview, group) === "allowed")) {
    return true;
  }
  return (
    sets.capped.length === 0 &&
    sets.roleDenied.length === 0 &&
    sets.approvable.includes(CLI_SCOPE_IDENTITY)
  );
}

/** 프리셋을 허용했을 때 실제로 열리는 범위: 읽기만은 요청 ∩ 읽기, 읽기와 보내기는 요청 ∩ 읽기+보내기. */
export function cliGrantedScopes(
  requested: readonly CliScope[],
  preset: Exclude<CliScopePreset, "custom">
): CliScope[] {
  if (preset === "read-send") {
    return requested.filter((scope) => CLI_READ_SEND_SCOPES.includes(scope));
  }
  return requested.filter((scope) => CLI_READ_ONLY_SCOPES.includes(scope));
}

/**
 * 미리 보기(요청 ∩ 상한 ∩ 역할)와 고른 프리셋·직접 선택에서 실제로 승인할 범위 교집합을 계산한다.
 * 어떤 입력에서도 요청 밖 · 상한 밖 · 역할 밖 · 채널 한정 금지 · 업무 범위를 넣지 않는다.
 */
export function cliGrantedScopesForPreview(
  preview: CliScopePreviewLike,
  preset: CliScopePreset,
  customGroups: readonly string[] = []
): CliScope[] {
  const sets = normalizePreviewScopes(preview);
  if (!cliHasApprovableScope(preview)) return [];
  const effective = effectiveCliPreset(preset, preview);
  if (sets.role === "guest" || effective === "read") {
    return sets.approvable.filter((scope) => CLI_READ_ONLY_SCOPES.includes(scope));
  }
  if (effective === "read-send") {
    return sets.approvable.filter((scope) => CLI_READ_SEND_SCOPES.includes(scope));
  }
  const normalizedGroups = normalizeCliCustomGroups(preview, customGroups);
  if (normalizedGroups.length === 0) return [];
  const wanted = new Set<CliScope>();
  if (sets.approvable.includes(CLI_SCOPE_IDENTITY)) wanted.add(CLI_SCOPE_IDENTITY);
  for (const group of normalizedGroups) {
    for (const scope of GROUP_SCOPES[group]) {
      if (sets.approvable.includes(scope)) wanted.add(scope);
    }
  }
  return CLI_SCOPES.filter((scope) => wanted.has(scope));
}

export interface CliScopePresetChoice {
  id: CliScopePreset;
  label: string;
  detail: string;
  disabled?: boolean;
}

const SCOPE_PLAIN_KEYS = {
  [CLI_SCOPE_IDENTITY]: "cliLogin.scope.identity",
  [CLI_SCOPE_CHANNELS_READ]: "cliLogin.scope.channelsRead",
  [CLI_SCOPE_MESSAGES_READ]: "cliLogin.scope.messagesRead",
  [CLI_SCOPE_MESSAGES_WRITE]: "cliLogin.scope.messagesWrite",
  [CLI_SCOPE_INBOX_READ]: "cliLogin.scope.inboxRead",
  [CLI_SCOPE_SEARCH]: "cliLogin.scope.search",
  [CLI_SCOPE_REACTIONS_WRITE]: "cliLogin.scope.reactionsWrite",
  [CLI_SCOPE_DMS_OPEN]: "cliLogin.scope.dmsOpen",
  [CLI_SCOPE_READ_STATE_WRITE]: "cliLogin.scope.readStateWrite",
  [CLI_SCOPE_MEMBERS_READ]: "cliLogin.scope.membersRead",
} as const satisfies Record<CliScope, PlainMessageKey>;

/** 허용했을 때 열리는 일의 문장 키, 정규 순서로. 화면이 지금 언어로 푼다. */
export function cliScopeSentenceKeys(granted: readonly CliScope[]): PlainMessageKey[] {
  return CLI_SCOPES.filter((scope) => granted.includes(scope)).map(
    (scope) => SCOPE_PLAIN_KEYS[scope]
  );
}

/**
 * 프리셋과 그 설명. 게스트는 「읽기만」 1개만 세우고(ADR-0216 D29), 그 밖의 역할은
 * 「읽기만」 · 「읽기와 보내기」 · 「직접 고르기」 세 갈래를 세운다(ADR-0216 D15).
 * 설명은 **이 요청에서 실제로 승인 가능한 범위**에서 풀어쓴다.
 */
export function cliScopePresetChoices(
  formatMessage: FormatMessage,
  preview: CliScopePreviewLike
): CliScopePresetChoice[] {
  const sets = normalizePreviewScopes(preview);
  const describe = (granted: readonly CliScope[]): string =>
    cliScopeSentenceKeys(granted)
      .map((key) => formatMessage(key))
      .join(CLI_SCOPE_JOINER);

  const requestedRead = CLI_READ_SCOPES.filter((s) => sets.requested.includes(s));
  const approvableRead = CLI_READ_SCOPES.filter((s) => sets.approvable.includes(s));
  const readCapped =
    requestedRead.length > 0 &&
    approvableRead.length === 0 &&
    requestedRead.some((s) => sets.capped.includes(s));
  const readGranted = sets.approvable.filter((s) => CLI_READ_ONLY_SCOPES.includes(s));
  const readDisabled =
    readCapped ||
    (requestedRead.length > 0 && approvableRead.length === 0) ||
    readGranted.length === 0;

  const readChoice: CliScopePresetChoice = {
    id: "read",
    label: formatMessage(CLI_PRESET_READ_LABEL_KEY),
    detail: readCapped
      ? formatMessage(CLI_PRESET_READ_CAPPED_KEY)
      : readDisabled
        ? formatMessage(CLI_PRESET_READ_UNAVAILABLE_KEY)
        : formatMessage("cliLogin.preset.detail", {
            scopes: describe(readGranted),
            note: formatMessage(CLI_PRESET_READ_CLOSED_KEY),
          }),
    ...(readDisabled ? { disabled: true } : {}),
  };

  if (sets.role === "guest") {
    return [readChoice];
  }

  const sendBlockedByReadCap =
    requestedRead.length > 0 && CLI_READ_SCOPES.some((s) => sets.capped.includes(s));
  const sendEnabled = sets.canSend && !readDisabled && !sendBlockedByReadCap;
  const sendGranted = sets.approvable.filter((s) => CLI_READ_SEND_SCOPES.includes(s));
  const sendDisabledReason =
    sets.capped.includes(CLI_SCOPE_MESSAGES_WRITE) || sendBlockedByReadCap
      ? CLI_PRESET_SEND_CAPPED_KEY
      : sets.roleDenied.includes(CLI_SCOPE_MESSAGES_WRITE)
        ? CLI_PRESET_SEND_ROLE_DENIED_KEY
        : CLI_PRESET_SEND_UNAVAILABLE_KEY;

  const sendChoice: CliScopePresetChoice = {
    id: "read-send",
    label: formatMessage(CLI_PRESET_SEND_LABEL_KEY),
    detail: sendEnabled
      ? formatMessage("cliLogin.preset.detail", {
          scopes: describe(sendGranted),
          note: formatMessage(CLI_PRESET_SEND_CAUTION_KEY),
        })
      : formatMessage(sendDisabledReason),
    ...(sendEnabled ? {} : { disabled: true }),
  };

  const hasCustomAllowed = CLI_SELECTABLE_SCOPE_GROUPS.some(
    (group) => cliScopeGroupState(preview, group) === "allowed"
  );
  const customChoice: CliScopePresetChoice = {
    id: "custom",
    label: formatMessage(CLI_PRESET_CUSTOM_LABEL_KEY),
    detail: hasCustomAllowed
      ? formatMessage(CLI_PRESET_CUSTOM_DETAIL_KEY)
      : formatMessage(CLI_CONSENT_ALL_CAPPED_KEY),
    ...(hasCustomAllowed ? {} : { disabled: true }),
  };

  return [readChoice, sendChoice, customChoice];
}

/** 고른 프리셋을 쓸 수 있는 값으로 접는다. 게스트는 늘 「읽기만」이고, 고를 수 없는 프리셋은 열린 쪽으로 돌아간다. */
export function effectiveCliPreset(
  preset: CliScopePreset,
  preview: Pick<CliConsentPreview, "canSend"> &
    Partial<
      Pick<
        CliConsentPreview,
        "requestedScopes" | "approvableScopes" | "cappedScopes" | "roleDeniedScopes" | "channelRestricted"
      >
    > & {
      role?: RoleKey | null;
    }
): CliScopePreset {
  if (preview.role === "guest") return "read";
  const hasRichScopes = preview.requestedScopes !== undefined;
  const canSendNow = hasRichScopes
    ? (() => {
        const sets = normalizePreviewScopes(preview as CliScopePreviewLike);
        const readCapped =
          CLI_READ_SCOPES.some((s) => sets.requested.includes(s)) &&
          CLI_READ_SCOPES.some((s) => sets.capped.includes(s));
        return sets.canSend && !readCapped;
      })()
    : preview.canSend;
  if (preset === "read-send" && !canSendNow) {
    if (
      hasRichScopes &&
      cliScopeGroupState(preview as CliScopePreviewLike, "read") !== "allowed" &&
      CLI_SELECTABLE_SCOPE_GROUPS.some(
        (group) => cliScopeGroupState(preview as CliScopePreviewLike, group) === "allowed"
      )
    ) {
      return "custom";
    }
    return "read";
  }
  if (
    preset === "custom" &&
    hasRichScopes &&
    !CLI_SELECTABLE_SCOPE_GROUPS.some(
      (group) => cliScopeGroupState(preview as CliScopePreviewLike, group) === "allowed"
    )
  ) {
    return "read";
  }
  if (
    preset === "read" &&
    hasRichScopes &&
    cliScopeGroupState(preview as CliScopePreviewLike, "read") !== "allowed" &&
    CLI_SELECTABLE_SCOPE_GROUPS.some(
      (group) => cliScopeGroupState(preview as CliScopePreviewLike, group) === "allowed"
    )
  ) {
    return "custom";
  }
  return preset;
}

// ---- 전송 본문 --------------------------------------------------------------

/**
 * approve 본문. 「읽기만」은 요청의 읽기 범위가 상한에 걸리지 않았을 때 `approvedScopes`를
 * **싣지 않는다**(서버는 생략을 「읽기만 ∩ 요청」으로 읽고, 빈 배열이나 null은 400이다).
 * 「읽기와 보내기」·「직접 고르기」·일부 읽기 상한 차단 시에는 허용된 교집합을 싣는다.
 */
export interface CliApproveRequest {
  request: string;
  currentPassword: string;
  approvedScopes?: (CliScope | CliWorkScope)[];
  /** 이 화면에서 사람이 고른 프로젝트와 도구(ADR-0236 D9). 고르지 않았으면 칸째 뺀다. */
  projectId?: string;
  tool?: DevTool;
}

/** 프로젝트를 고른 승인의 범위. 글 읽기와 보내기는 섞지 않는다. 고르지 않은 기본값(읽기만)은 서버가 거절하므로 늘 적어 보낸다. */
export function buildCliProjectApprove(input: {
  request: string;
  currentPassword: string;
  preview: Pick<CliConsentPreview, "approvableScopes" | "workScopes">;
  projectId: string;
  tool: DevTool;
}): CliApproveRequest {
  const { approvableScopes, workScopes } = input.preview;
  return {
    request: input.request,
    currentPassword: input.currentPassword,
    approvedScopes: [...approvableScopes.filter((s) => s === CLI_SCOPE_IDENTITY), ...workScopes],
    projectId: input.projectId,
    tool: input.tool,
  };
}

export interface CliDenyRequest {
  request: string;
}

export function buildCliApprove(input: {
  request: string;
  currentPassword: string;
  preset: CliScopePreset;
  requestedScopes?: readonly CliScope[];
  preview?: CliScopePreviewLike;
  customGroups?: readonly string[];
}): CliApproveRequest {
  const body: CliApproveRequest = {
    request: input.request,
    currentPassword: input.currentPassword,
  };
  if (input.preview !== undefined) {
    const sets = normalizePreviewScopes(input.preview);
    const effective = effectiveCliPreset(input.preset, input.preview);
    const granted = cliGrantedScopesForPreview(
      input.preview,
      effective,
      input.customGroups ?? []
    );
    if (effective === "read") {
      const requestedRead = sets.requested.filter((s) => CLI_READ_ONLY_SCOPES.includes(s));
      const sameAsDefault =
        granted.length === requestedRead.length &&
        granted.every((scope, index) => scope === requestedRead[index]);
      if (!sameAsDefault && granted.length > 0) {
        body.approvedScopes = granted;
      }
      return body;
    }
    if (granted.length > 0) {
      body.approvedScopes = granted;
    }
    return body;
  }
  const requested = keepKnownScopes(input.requestedScopes ?? []);
  if (input.preset === "read-send") {
    body.approvedScopes = cliGrantedScopes(requested, "read-send");
  } else if (input.preset === "custom") {
    const syntheticPreview: CliScopePreviewLike = {
      canSend: requested.includes(CLI_SCOPE_MESSAGES_WRITE),
      requestedScopes: requested,
    };
    const granted = cliGrantedScopesForPreview(
      syntheticPreview,
      "custom",
      input.customGroups ?? []
    );
    if (granted.length > 0) body.approvedScopes = granted;
  }
  return body;
}

export function buildCliDeny(request: string): CliDenyRequest {
  return { request };
}

// ---- 결정 응답과 돌아갈 곳 --------------------------------------------------

/**
 * 따라가도 되는 콜백 주소면 그 주소를 직렬화한 문자열, 아니면 null (규율 3).
 *
 * 맞아야 하는 것: scheme `http`, 호스트 정확히 `127.0.0.1`, 포트 명시, 경로 정확히
 * `/callback`, 계정 정보(`user@`) 없음, 조각(`#`) 없음. `localhost`·`[::1]`·https·
 * 다른 경로는 모두 거절이다. 포트 목록은 서버가 정확 일치로 쥐고 있어 여기 복사하지
 * 않는다. 돌려주는 값은 입력 문자열이 아니라 파서가 직렬화한 `href`다: 검사한 것과
 * 브라우저가 여는 것이 같은 한 줄이 되게 한다.
 */
export function safeCliRedirect(redirectTo: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(redirectTo);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.port === "" ||
    parsed.pathname !== "/callback" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }
  return parsed.href;
}

/** 서버가 200으로 답했지만 따라갈 수 있는 돌아갈 곳이 아니다. 결정은 이미 기록됐다. */
export class CliRedirectRefusedError extends Error {
  constructor() {
    super("redirect refused");
    this.name = "CliRedirectRefusedError";
  }
}

export interface CliDecisionResult {
  /** 안전하다고 확인한 루프백 콜백(`code`/`error`·`state`·`iss`만 싣는다). */
  redirectTo: string;
}

/**
 * decision 응답을 읽는다. 허용과 거절 모두 `{redirectTo}`다. 칸이 없으면
 * `WireShapeError`, 안전한 콜백이 아니면 `CliRedirectRefusedError`: 둘 다 서버가
 * 이미 결정을 기록한 뒤라 화면은 다시 시도시키지 않고 종료로 접는다.
 */
export function parseCliDecision(wire: unknown): CliDecisionResult {
  const redirectTo = str(record(wire), "redirectTo");
  if (!redirectTo) throw new WireShapeError();
  const safe = safeCliRedirect(redirectTo);
  if (safe === null) throw new CliRedirectRefusedError();
  return { redirectTo: safe };
}

// ---- 오류 ------------------------------------------------------------------

/**
 * 서버가 이름 붙여 거절한 `ApiError`. 429·503이 `Retry-After`로 알려 준 기다릴 초를
 * 함께 든다(오류 본문에는 초가 없다).
 */
export class CliLoginApiError extends ApiError {
  readonly retryAfterSeconds: number | undefined;
  constructor(
    status: number,
    message: string,
    code: string | undefined,
    retryAfterSeconds?: number
  ) {
    super(status, message, code);
    this.name = "CliLoginApiError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** 서버가 확정한 거절 코드(`error.code`). 문장은 바뀔 수 있어도 코드는 그렇지 않다. */
export const CLI_ERROR_ACCESS_DENIED = "dev_access_denied";
export const CLI_ERROR_PASSWORD_INCORRECT = "current_password_incorrect";
export const CLI_ERROR_PASSWORD_UNAVAILABLE = "current_password_unavailable";
export const CLI_ERROR_REQUEST_NOT_FOUND = "dev_login_request_not_found";
export const CLI_ERROR_ALREADY_DECIDED = "dev_login_already_decided";
export const CLI_ERROR_CREDENTIAL_LIMIT = "dev_credential_limit";
export const CLI_ERROR_SCOPE_CAPPED = "dev_scope_capped";
export const CLI_ERROR_SCOPE_DENIED = "dev_scope_denied";
export const CLI_ERROR_SCOPE_COMBINATION = "dev_scope_combination";

export type CliConsentAction = "preview" | "approve" | "deny";

/** 그 자리에서 끝나는 화면. 다시 눌러도 달라지지 않는다. */
export type CliTerminalKind =
  | "not-found"
  | "already-decided"
  | "access-denied"
  | "password-unavailable"
  | "redirect-refused"
  | "expired";

function retryAfterOf(error: unknown): number | undefined {
  return error instanceof CliLoginApiError ? error.retryAfterSeconds : undefined;
}

/** 「N초 뒤」·「약 N분 뒤」(`cliLogin.retry.*`). 모르면 null. */
export function cliRetryWhen(
  formatMessage: FormatMessage,
  seconds: number | undefined
): string | null {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 1) return null;
  const whole = Math.ceil(seconds);
  if (whole <= 90) return formatMessage("cliLogin.retry.inSeconds", { seconds: whole });
  return formatMessage("cliLogin.retry.inMinutes", { minutes: Math.ceil(whole / 60) });
}

function waitSentence(formatMessage: FormatMessage, error: unknown): string {
  const when = cliRetryWhen(formatMessage, retryAfterOf(error));
  return when === null
    ? formatMessage(CLI_CONSENT_RETRY_LATER_KEY)
    : formatMessage("cliLogin.failure.retryAt", { when });
}

/**
 * 거절이 아닌 실패(막힌 것이 아니라 다시 해 볼 수 있는 것)를 한 문장으로.
 * STATUS와 코드로만 가르고 서버 문장은 이어 붙이지 않는다.
 */
export function cliConsentFailureMessage(
  formatMessage: FormatMessage,
  action: CliConsentAction,
  error: unknown
): string {
  const lead = formatMessage(CLI_ACTION_LEAD_KEYS[action]);
  const framed = (detail: string): string =>
    formatMessage("cliLogin.failure.frame", { lead, detail });
  if (error instanceof NetworkError) return framed(networkErrorMessage(formatMessage, error));
  if (error instanceof WireShapeError) return framed(formatMessage(CLI_CONSENT_RERUN_KEY));
  if (error instanceof ApiError) {
    if (
      error.status === 400 &&
      (error.code === CLI_ERROR_SCOPE_CAPPED || error.code === CLI_ERROR_SCOPE_DENIED)
    ) {
      return formatMessage(CLI_CONSENT_SCOPE_CHANGED_KEY);
    }
    if (error.status === 400) return framed(formatMessage(CLI_CONSENT_RERUN_KEY));
    if (error.status === 429) {
      return framed(
        formatMessage("cliLogin.failure.tooMany", { wait: waitSentence(formatMessage, error) })
      );
    }
    if (error.status === 503) {
      return framed(
        formatMessage("cliLogin.failure.busy", { wait: waitSentence(formatMessage, error) })
      );
    }
    if (error.status === 409 && error.code === CLI_ERROR_CREDENTIAL_LIMIT) {
      return formatMessage(CLI_CONSENT_CREDENTIAL_LIMIT_KEY);
    }
  }
  return framed(formatMessage(CLI_CONSENT_RETRY_LATER_KEY));
}

const CLI_ACTION_LEAD_KEYS = {
  preview: "cliLogin.failure.previewLead",
  approve: "cliLogin.failure.approveLead",
  deny: "cliLogin.failure.denyLead",
} as const satisfies Record<CliConsentAction, PlainMessageKey>;

/** 로그인 세션이 끝난 경우. 화면은 이때만 다시 로그인으로 되돌린다. */
export function isCliSessionExpired(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

/**
 * 어떤 오류든 「이 요청은 여기서 끝났다」로 접히는 것이면 그 종류.
 *
 *   404 → 없는 요청(만료·위조·꺼짐·다른 종류는 서버가 한 문장으로 답한다)
 *   409 → 이미 처리됨. 코드가 `dev_credential_limit`이면 여기가 아니다.
 *   403 → 코드가 비밀번호 쪽이면 각자 자리로, 그 밖의 403은 이 워크스페이스에서
 *         이 사람이 만들 수 없는 것으로 접는다.
 *   돌아갈 곳이 안전하지 않음 → 결정이 이미 기록된 뒤라 다시 시도시키지 않는다.
 * 그 밖(401·429·503·400·네트워크·읽지 못한 preview)은 null이다. 결정 응답을 읽지
 * 못한 경우는 `classifyCliDecisionError`가 같은 종료로 접는다.
 */
export function cliTerminalOf(error: unknown): CliTerminalKind | null {
  if (error instanceof CliRedirectRefusedError) return "redirect-refused";
  if (!(error instanceof ApiError)) return null;
  if (error.status === 404) return "not-found";
  if (error.status === 409) {
    return error.code === CLI_ERROR_CREDENTIAL_LIMIT ? null : "already-decided";
  }
  if (error.status === 403) {
    if (error.code === CLI_ERROR_PASSWORD_INCORRECT) return null;
    if (error.code === CLI_ERROR_PASSWORD_UNAVAILABLE) return "password-unavailable";
    return "access-denied";
  }
  return null;
}

export type CliDecisionOutcome =
  | { kind: "session-expired" }
  | { kind: "terminal"; terminal: CliTerminalKind }
  | { kind: "wrong-password" }
  | { kind: "scope-changed"; error: ApiError }
  /** 고른 프로젝트를 이제 쓸 수 없다. 요청은 살아 있어서 폼에 남아 다시 고른다. */
  | { kind: "project-gone" }
  | { kind: "failure"; action: Exclude<CliConsentAction, "preview">; error: unknown };

/**
 * 결정(허용·거절) 실패를 어떻게 접는가.
 *
 *   401 → 로그인으로 되돌린다.
 *   403 `current_password_incorrect` → 폼에 남아 비밀번호만 다시 받는다.
 *   400 `dev_scope_capped` · `dev_scope_denied` → 승인 사이에 상한·역할이 바뀐 거절이라
 *       성공 화면으로 가지 않고 폼에 남아 다시 확인할 안내 1개를 세운다(ADR-0216 D16).
 *   프로젝트를 고른 허용의 **코드 없는** 404 → 폼에 남아 프로젝트를 다시 고른다. 요청이 죽은 404에는 코드가 있다.
 *   종료로 접히는 것(`cliTerminalOf`) → 종료 화면.
 *   그 밖 → 폼 위 배너로 사유와 기다릴 시간을 말한다.
 */
export function classifyCliDecisionError(
  action: Exclude<CliConsentAction, "preview">,
  error: unknown,
  withProject = false
): CliDecisionOutcome {
  if (isCliSessionExpired(error)) return { kind: "session-expired" };
  if (withProject && action === "approve" && error instanceof ApiError && error.status === 404 && error.code === undefined) {
    return { kind: "project-gone" };
  }
  if (
    error instanceof ApiError &&
    error.status === 403 &&
    error.code === CLI_ERROR_PASSWORD_INCORRECT
  ) {
    return { kind: "wrong-password" };
  }
  if (
    action === "approve" &&
    error instanceof ApiError &&
    error.status === 400 &&
    (error.code === CLI_ERROR_SCOPE_CAPPED || error.code === CLI_ERROR_SCOPE_DENIED)
  ) {
    return { kind: "scope-changed", error };
  }
  // 200인데 읽을 수 없는 응답: 서버가 결정을 기록했을 수 있어 다시 누르게 하지 않는다.
  if (error instanceof WireShapeError) {
    return { kind: "terminal", terminal: "redirect-refused" };
  }
  const terminal = cliTerminalOf(error);
  if (terminal !== null) return { kind: "terminal", terminal };
  // 문장은 화면이 지금 언어로 짓는다(`cliConsentFailureMessage`).
  return { kind: "failure", action, error };
}

// ---- 화면 선택 (순수) -------------------------------------------------------

export type CliConsentScreen =
  | { kind: "loading" }
  | { kind: "returning" }
  | { kind: "form" }
  | { kind: "terminal"; terminal: CliTerminalKind }
  | { kind: "retry"; error: unknown };

export interface CliConsentScreenInput {
  /** 결정(허용·거절)이 낸 종료. 있으면 폼으로 되돌아가지 않는다. */
  decisionTerminal: CliTerminalKind | null;
  /** 결정이 성공해 터미널로 돌아가는 중. */
  returning: boolean;
  previewPending: boolean;
  /** preview 오류. 성공·대기면 null. */
  previewError: unknown;
  data: CliConsentPreview | null;
  nowMs: number;
}

/**
 * 지금 그릴 화면. 우선순위가 곧 보안이다: 결정이 이미 종료를 냈으면 되돌아갈 폼이
 * 없고, 401은 (라우트 효과가 로그인으로 되돌리므로) 로딩으로 덮여 재시도 배너를
 * 그리지 않으며, 만료된 요청에는 허용 버튼을 세우지 않는다.
 */
export function cliConsentScreen(input: CliConsentScreenInput): CliConsentScreen {
  if (input.decisionTerminal !== null) {
    return { kind: "terminal", terminal: input.decisionTerminal };
  }
  if (input.returning) return { kind: "returning" };
  if (input.previewPending) return { kind: "loading" };
  if (input.previewError !== null && input.previewError !== undefined) {
    if (isCliSessionExpired(input.previewError)) return { kind: "loading" };
    const terminal = cliTerminalOf(input.previewError);
    if (terminal !== null) return { kind: "terminal", terminal };
    return { kind: "retry", error: input.previewError };
  }
  if (input.data === null) return { kind: "loading" };
  if (!isCliPreviewPolicyValid(input.data)) {
    return { kind: "retry", error: new WireShapeError() };
  }
  if (isOauthRequestExpired(input.data.expiresAtMs, input.nowMs)) {
    return { kind: "terminal", terminal: "expired" };
  }
  return { kind: "form" };
}

export interface CliDecideEnablement {
  /** 비밀번호 칸에 무엇이든 들어 있다(허용에만 필요하다). */
  hasPassword: boolean;
  /** 승인할 수 있는 범위가 하나 이상 골라져 있다(기본 true로 기존 호출자 호환). */
  hasScopes?: boolean;
  offline: boolean;
  /** 허용·거절 요청이 떠 있다. */
  busy: boolean;
  /** 이미 하나의 결정을 냈다(중복 방지 ref). */
  decided: boolean;
}

/** 허용을 지금 누를 수 있는가. 비밀번호와 허용할 범위가 있고 셋 모두 막지 않을 때만. */
export function cliCanApprove(input: CliDecideEnablement): boolean {
  return (
    input.hasPassword &&
    (input.hasScopes ?? true) &&
    !input.offline &&
    !input.busy &&
    !input.decided
  );
}

/** 거절은 비밀번호 없이도 누를 수 있다. 거절은 아무 권한도 열지 않는다. */
export function cliCanDeny(input: Omit<CliDecideEnablement, "hasPassword" | "hasScopes">): boolean {
  return !input.offline && !input.busy && !input.decided;
}

// ---- 문구 -------------------------------------------------------------------

export const CLI_CONSENT_TITLE_KEY = "cliLogin.consent.title" satisfies PlainMessageKey;
export const CLI_CONSENT_LEAD_KEY = "cliLogin.consent.lead" satisfies PlainMessageKey;

/** 중계 피싱을 막는 한 줄(ADR-0216 T4): 터미널에 보이는 값과 대조한다. */
export const CLI_CONSENT_CHECK_NOTE_KEY = "cliLogin.consent.checkNote" satisfies PlainMessageKey;

export const CLI_CONSENT_CLIENT_KEY = "cliLogin.consent.clientLabel" satisfies PlainMessageKey;
export const CLI_CONSENT_HOST_KEY = "cliLogin.consent.hostLabel" satisfies PlainMessageKey;
export const CLI_CONSENT_DEVICE_KEY = "cliLogin.consent.deviceLabel" satisfies PlainMessageKey;
export const CLI_CONSENT_DEVICE_MISSING_KEY = "cliLogin.consent.deviceMissing" satisfies PlainMessageKey;
export const CLI_CONSENT_WORKSPACE_KEY = "cliLogin.consent.workspaceLabel" satisfies PlainMessageKey;
export const CLI_CONSENT_MEMBER_KEY = "cliLogin.consent.memberLabel" satisfies PlainMessageKey;

/** 기기 이름이 보증된 값이 아니라는 사실. 이름이 있든 없든 늘 붙는다. */
export const CLI_CONSENT_DEVICE_NOTE_KEY = "cliLogin.consent.deviceNote" satisfies PlainMessageKey;

export const CLI_PRESET_LEGEND_KEY = "cliLogin.consent.presetLegend" satisfies PlainMessageKey;
export const CLI_PRESET_HINT_KEY = "cliLogin.consent.presetHint" satisfies PlainMessageKey;
export const CLI_PRESET_READ_LABEL_KEY = "cliLogin.preset.readLabel" satisfies PlainMessageKey;
export const CLI_PRESET_SEND_LABEL_KEY = "cliLogin.preset.sendLabel" satisfies PlainMessageKey;
export const CLI_PRESET_CUSTOM_LABEL_KEY = "cliLogin.preset.customLabel" satisfies PlainMessageKey;
export const CLI_PRESET_CUSTOM_DETAIL_KEY = "cliLogin.preset.customDetail" satisfies PlainMessageKey;
/** 설명 안에서 허용되는 일들을 잇는 구분자. */
export const CLI_SCOPE_JOINER = " · ";
export const CLI_PRESET_READ_CLOSED_KEY = "cliLogin.preset.readClosed" satisfies PlainMessageKey;
export const CLI_PRESET_READ_CAPPED_KEY = "cliLogin.preset.readCapped" satisfies PlainMessageKey;
export const CLI_PRESET_READ_UNAVAILABLE_KEY =
  "cliLogin.preset.readUnavailable" satisfies PlainMessageKey;
export const CLI_PRESET_SEND_CAUTION_KEY = "cliLogin.preset.sendCaution" satisfies PlainMessageKey;
export const CLI_PRESET_SEND_UNAVAILABLE_KEY =
  "cliLogin.preset.sendUnavailable" satisfies PlainMessageKey;
export const CLI_PRESET_SEND_CAPPED_KEY = "cliLogin.preset.sendCapped" satisfies PlainMessageKey;
export const CLI_PRESET_SEND_ROLE_DENIED_KEY =
  "cliLogin.preset.sendRoleDenied" satisfies PlainMessageKey;
export const CLI_PRESET_GUEST_NOTE_KEY = "cliLogin.preset.guestNote" satisfies PlainMessageKey;

export const CLI_CUSTOM_LEGEND_KEY = "cliLogin.custom.legend" satisfies PlainMessageKey;
export const CLI_CUSTOM_HINT_KEY = "cliLogin.custom.hint" satisfies PlainMessageKey;
export const CLI_CUSTOM_PICK_AT_LEAST_ONE_KEY =
  "cliLogin.custom.pickAtLeastOne" satisfies PlainMessageKey;
export const CLI_CONSENT_ALL_CAPPED_KEY = "cliLogin.consent.allCapped" satisfies PlainMessageKey;
/** 업무 말고는 열 것이 없는 요청: 프로젝트를 골라야 허용할 것이 생긴다. */
export const CLI_CONSENT_PICK_PROJECT_KEY = "cliLogin.consent.pickProject" satisfies PlainMessageKey;
export const CLI_CONSENT_SCOPE_CHANGED_KEY =
  "cliLogin.consent.scopeChanged" satisfies PlainMessageKey;
export const CLI_CONSENT_RECHECK_ACTION_KEY =
  "cliLogin.consent.recheckAction" satisfies PlainMessageKey;

/** 연결의 수명. 숫자는 서버가 preview로 준 값이다. */
export function cliConsentLifetime(preview: {
  maxDays: number;
  idleDays: number;
  accessMinutes: number;
}): MessageRef<"cliLogin.consent.lifetime"> {
  return {
    key: "cliLogin.consent.lifetime",
    values: {
      maxDays: preview.maxDays,
      idleDays: preview.idleDays,
      accessMinutes: preview.accessMinutes,
    },
  };
}

export const CLI_CONSENT_PASSWORD_LABEL_KEY = "cliLogin.consent.passwordLabel" satisfies PlainMessageKey;
export const CLI_CONSENT_PASSWORD_HINT_KEY = "cliLogin.consent.passwordHint" satisfies PlainMessageKey;
export const CLI_CONSENT_PASSWORD_WRONG_KEY = "cliLogin.consent.passwordWrong" satisfies PlainMessageKey;

export const CLI_CONSENT_APPROVE_LABEL_KEY = "cliLogin.consent.approve" satisfies PlainMessageKey;
export const CLI_CONSENT_APPROVE_BUSY_KEY = "cliLogin.consent.approveBusy" satisfies PlainMessageKey;
export const CLI_CONSENT_DENY_LABEL_KEY = "cliLogin.consent.deny" satisfies PlainMessageKey;
export const CLI_CONSENT_DENY_BUSY_KEY = "cliLogin.consent.denyBusy" satisfies PlainMessageKey;

export const CLI_CONSENT_OFFLINE_NOTE_KEY = "cliLogin.consent.offlineNote" satisfies PlainMessageKey;

export const CLI_CONSENT_RETRY_LATER_KEY = "cliLogin.consent.retryLater" satisfies PlainMessageKey;

/** 다시 눌러도 달라지지 않는 실패의 다음 걸음. */
export const CLI_CONSENT_RERUN_KEY = "cliLogin.consent.rerun" satisfies PlainMessageKey;

export const CLI_CONSENT_CREDENTIAL_LIMIT_KEY =
  "cliLogin.consent.credentialLimit" satisfies PlainMessageKey;

/** 결정 뒤 터미널로 돌아가는 짧은 종료. */
export const CLI_CONSENT_RETURNING_KEY = "cliLogin.consent.returning" satisfies PlainMessageKey;

export const CLI_CONSENT_SIGNIN_DETAIL_KEY = "cliLogin.consent.signinDetail" satisfies PlainMessageKey;

export const CLI_CONSENT_LOADING_SR_KEY = "cliLogin.consent.loadingSr" satisfies PlainMessageKey;

/** 다시 시도 단추는 공용 낱말이다. */
export const CLI_CONSENT_RETRY_ACTION_KEY = "common.action.retry" satisfies PlainMessageKey;
/** 알림을 닫는 닫기(Dismiss)는 이 화면의 문장이다 — 대화 상자를 닫는 `common.action.close`가 아니다. */
export const CLI_CONSENT_DISMISS_ACTION_KEY = "cliLogin.consent.dismiss" satisfies PlainMessageKey;

export interface CliTerminalCopyKeys {
  headline: PlainMessageKey;
  detail: PlainMessageKey;
}

/** 종료 화면의 문구. 모두 「아무것도 허용되지 않았다」를 먼저 말한다. */
export const CLI_TERMINAL_KEYS: Readonly<Record<CliTerminalKind, CliTerminalCopyKeys>> = {
  "not-found": {
    headline: "cliLogin.terminal.notFoundHeadline",
    detail: "cliLogin.terminal.notFoundDetail",
  },
  expired: {
    headline: "cliLogin.terminal.expiredHeadline",
    detail: "cliLogin.terminal.expiredDetail",
  },
  "already-decided": {
    headline: "cliLogin.terminal.alreadyDecidedHeadline",
    detail: "cliLogin.terminal.alreadyDecidedDetail",
  },
  "access-denied": {
    headline: "cliLogin.terminal.accessDeniedHeadline",
    detail: "cliLogin.terminal.accessDeniedDetail",
  },
  "password-unavailable": {
    headline: "cliLogin.terminal.passwordUnavailableHeadline",
    detail: "cliLogin.terminal.passwordUnavailableDetail",
  },
  "redirect-refused": {
    headline: "cliLogin.terminal.redirectRefusedHeadline",
    detail: "cliLogin.terminal.redirectRefusedDetail",
  },
};
