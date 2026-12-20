import type { MessageRef, PlainMessageKey } from "../../i18n/keys";
import { ApiError } from "../../lib/api";
import { settingsRequest, type ProviderFormat } from "../settings/api";

/** 사전 키만 든 표(가지가 있어도 잎은 모두 값 없는 키). */
type PlainKeyTree = { readonly [name: string]: PlainMessageKey | PlainKeyTree };

// =============================================================================
// 개인 API 키 클라이언트와 문구 (#3469, 서버 #3415 / ADR-0147 증보 2026-10-03).
//
// 운영자(소유자·관리자)가 한 사람에게 API 키를 발급한다. 그 사람의 본인 전용 에이전트만 쓴다.
// 키는 **쓰기 전용**이다: 발급 요청에만 실리고, 어떤 응답에도 값이 없다. 그래서 이 파일의
// `PersonalKey` 타입에는 키 필드가 없고, `issuePersonalKey`만 `apiKey`를 함수 인자로 받는다.
// 그 값을 어디에도 저장하지 않는다(호출부가 칸에서 읽어 바로 넘기고 칸을 비운다).
// =============================================================================

export interface PersonalKey {
  id: string;
  ownerMemberId: string;
  format: ProviderFormat;
  /** 서버가 가린 주소 이름. 키와 무관하다. */
  endpointLabel: string;
  label: string | null;
  status: "active" | "revoked";
  issuedAtMs: number;
  revokedAtMs: number | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** 서버 한 줄을 읽는다. 모르는 모양은 버린다(키가 있더라도 읽지 않는다). */
export function parsePersonalKey(value: unknown): PersonalKey | null {
  const row = record(value);
  if (!row) return null;
  const { id, ownerMemberId, format, endpointLabel, label, status, issuedAtMs, revokedAtMs } = row;
  if (typeof id !== "string" || typeof ownerMemberId !== "string" || typeof endpointLabel !== "string") return null;
  if (status !== "active" && status !== "revoked") return null;
  if (typeof issuedAtMs !== "number") return null;
  return {
    id: id.toLowerCase(),
    ownerMemberId: ownerMemberId.toLowerCase(),
    format: format === "anthropic" ? "anthropic" : "openai",
    endpointLabel,
    label: typeof label === "string" && label !== "" ? label : null,
    status,
    issuedAtMs,
    revokedAtMs: typeof revokedAtMs === "number" ? revokedAtMs : null,
  };
}

export function parsePersonalKeyList(value: unknown): PersonalKey[] {
  const keys = record(value)?.keys;
  if (!Array.isArray(keys)) return [];
  return keys.map(parsePersonalKey).filter((key): key is PersonalKey => key !== null);
}

const base = (workspaceId: string) => `/v1/workspaces/${encodeURIComponent(workspaceId)}/personal-keys`;

/** 운영자: 워크스페이스의 모든 개인 키(회수된 것 포함). */
export async function listPersonalKeys(workspaceId: string): Promise<PersonalKey[]> {
  return parsePersonalKeyList(await settingsRequest<unknown>(base(workspaceId)));
}

/** 본인: 내가 받은 키만. */
export async function listMyPersonalKeys(workspaceId: string): Promise<PersonalKey[]> {
  return parsePersonalKeyList(await settingsRequest<unknown>(`${base(workspaceId)}/mine`));
}

export interface IssuePersonalKeyInput {
  ownerMemberId: string;
  /** 쓰기 전용. 이 함수의 인자로만 지나간다. */
  apiKey: string;
  format: ProviderFormat;
  baseUrl: string;
  label?: string;
}

export async function issuePersonalKey(workspaceId: string, input: IssuePersonalKeyInput): Promise<PersonalKey> {
  // 빈 키는 보내지 않는다(서버 400을 부르지도 않는다).
  if (input.apiKey === "") throw new Error("empty personal key");
  const body = await settingsRequest<unknown>(base(workspaceId), { method: "POST", body: JSON.stringify(input) });
  const key = parsePersonalKey(record(body)?.key ?? body);
  if (!key) throw new ApiError(502, "personal key response could not be read");
  return key;
}

export async function revokePersonalKey(workspaceId: string, keyId: string): Promise<PersonalKey> {
  const body = await settingsRequest<unknown>(`${base(workspaceId)}/${encodeURIComponent(keyId)}/revoke`, { method: "POST" });
  const key = parsePersonalKey(record(body)?.key ?? body);
  if (!key) throw new ApiError(502, "personal key response could not be read");
  return key;
}

export interface CreatePersonalKeyAgentInput {
  displayName: string;
  handle: string;
  model: string;
}

export async function createPersonalKeyAgent(
  workspaceId: string,
  keyId: string,
  input: CreatePersonalKeyAgentInput
): Promise<{ id: string; handle: string; displayName: string }> {
  const body = record(
    await settingsRequest<unknown>(`${base(workspaceId)}/${encodeURIComponent(keyId)}/agent`, {
      method: "POST",
      body: JSON.stringify(input),
    })
  );
  const agent = record(body?.agent);
  if (!agent || typeof agent.id !== "string" || typeof agent.handle !== "string" || typeof agent.displayName !== "string") {
    throw new ApiError(502, "personal key response could not be read");
  }
  return { id: agent.id.toLowerCase(), handle: agent.handle, displayName: agent.displayName };
}

// ---------------------------------------------------------------------------
// 문구 (한 곳). 용어: 「개인 키 · 나만」(용어집 personalKey).
// ---------------------------------------------------------------------------

export const PERSONAL_KEY_STATUS_KEYS = {
  active: "myTools.personalKey.statusActive",
  revoked: "myTools.personalKey.statusRevoked",
} as const satisfies Record<PersonalKey["status"], PlainMessageKey>;

export const PERSONAL_KEY_MINE_KEYS = {
  heading: "myTools.personalKey.heading",
  scope: "myTools.personalKey.scope",
  body: "myTools.personalKey.body",
  empty: "myTools.personalKey.empty",
  loadFailed: "myTools.personalKey.loadFailed",
  notMember: "myTools.personalKey.notMember",
  createAgent: "myTools.personalKey.createAgent",
  hasAgentUnnamed: "myTools.personalKey.hasAgentUnnamed",
  revoke: "myTools.personalKey.revoke",
  retry: "myTools.personalKey.retry",
  offlineForm: "myTools.personalKey.offlineForm",
} as const satisfies Record<string, PlainMessageKey>;

export const PERSONAL_KEY_REVOKE_KEYS = {
  confirm: "myTools.personalKeyRevoke.confirm",
  confirming: "myTools.personalKeyRevoke.confirming",
  cancel: "myTools.personalKeyRevoke.cancel",
} as const satisfies Record<string, PlainMessageKey>;

export const PERSONAL_KEY_AGENT_DIALOG_KEYS = {
  title: "myTools.personalKeyAgent.title",
  body: "myTools.personalKeyAgent.body",
  displayName: "myTools.personalKeyAgent.displayName",
  handle: "myTools.personalKeyAgent.handle",
  handleHint: "myTools.personalKeyAgent.handleHint",
  model: "myTools.personalKeyAgent.model",
  modelHint: "myTools.personalKeyAgent.modelHint",
  submit: "myTools.personalKeyAgent.submit",
  submitting: "myTools.personalKeyAgent.submitting",
  cancel: "myTools.personalKeyAgent.cancel",
  handleInvalid: "myTools.personalKeyAgent.handleInvalid",
  nameRequired: "myTools.personalKeyAgent.nameRequired",
  modelRequired: "myTools.personalKeyAgent.modelRequired",
} as const satisfies Record<string, PlainMessageKey>;

export const PERSONAL_KEY_MODEL_PLACEHOLDER_KEYS = {
  anthropic: "myTools.personalKeyAgent.modelAnthropic",
  openai: "myTools.personalKeyAgent.modelOpenai",
} as const satisfies Record<ProviderFormat, PlainMessageKey>;

export function personalKeyIssuedOn(date: string): MessageRef<"myTools.personalKey.issuedOn"> {
  return { key: "myTools.personalKey.issuedOn", values: { date } };
}

export function personalKeyRevokedAt(date: string): MessageRef<"myTools.personalKey.revokedAt"> {
  return { key: "myTools.personalKey.revokedAt", values: { date } };
}

export function personalKeyHasAgent(handle: string): MessageRef<"myTools.personalKey.hasAgent"> {
  return { key: "myTools.personalKey.hasAgent", values: { handle } };
}

export function personalKeyAgentCreated(handle: string): MessageRef<"myTools.personalKeyAgent.created"> {
  return { key: "myTools.personalKeyAgent.created", values: { handle } };
}

export function personalKeyRevokeTitle(
  holder: string,
  company: string
): MessageRef<"myTools.personalKeyRevoke.title"> {
  return { key: "myTools.personalKeyRevoke.title", values: { holder, company } };
}

export function personalKeyRevokeBody(holder: string): MessageRef<"myTools.personalKeyRevoke.body"> {
  return { key: "myTools.personalKeyRevoke.body", values: { holder } };
}

/** 운영자 구획(개인 키 발급 · 회수)의 사전 키. 화면이 그릴 때 `formatMessage`로 푼다(#6831). */
export const PERSONAL_KEYS_OPERATOR_KEYS = {
  heading: "aiHub.personalKeys.heading",
  /** 운영자 구획 머리 옆 한 줄. */
  operatorScope: "aiHub.personalKeys.operatorScope",
  operatorBody: "aiHub.personalKeys.operatorBody",
  issue: "aiHub.personalKeys.issue",
  columns: {
    holder: "aiHub.personalKeys.columnHolder",
    company: "aiHub.personalKeys.columnCompany",
    issuedAt: "aiHub.personalKeys.columnIssuedAt",
    status: "aiHub.personalKeys.columnStatus",
  },
  empty: "aiHub.personalKeys.empty",
  loadFailed: "aiHub.personalKeys.loadFailed",
  /** 서버가 403으로 답했을 때(운영자 판정과 개인 키 권한이 어긋날 때). */
  operatorOnly: "aiHub.personalKeys.operatorOnly",
  holderGone: "aiHub.personalKeys.holderGone",
  revoke: "aiHub.personalKeys.revoke",
  form: {
    title: "aiHub.personalKeys.formTitle",
    holder: "aiHub.personalKeys.formHolder",
    holderPlaceholder: "aiHub.personalKeys.formHolderPlaceholder",
    noHolder: "aiHub.personalKeys.formNoHolder",
    provider: "aiHub.personalKeys.formProvider",
    noProviders: "aiHub.personalKeys.formNoProviders",
    key: "aiHub.personalKeys.formKey",
    keyPlaceholder: "aiHub.personalKeys.formKeyPlaceholder",
    keyHint: "aiHub.personalKeys.formKeyHint",
    keyRequired: "aiHub.personalKeys.formKeyRequired",
    label: "aiHub.personalKeys.formLabel",
    labelHint: "aiHub.personalKeys.formLabelHint",
    submit: "aiHub.personalKeys.formSubmit",
    submitting: "aiHub.personalKeys.formSubmitting",
    cancel: "common.action.cancel",
    holderRequired: "aiHub.personalKeys.formHolderRequired",
    addressFixed: "aiHub.personalKeys.formAddressFixed",
    keyCleared: "aiHub.personalKeys.formKeyCleared",
  },
} as const satisfies PlainKeyTree;

/** 서버 거절 코드를 사전 키로. 모르는 코드는 서버 문장을 되풀이하지 않고 고정 키로. */
export function personalKeyErrorKey(
  error: unknown,
  action: "issue" | "revoke" | "agent" | "list"
): PlainMessageKey {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "personal_key_owner_has_active_key":
        return "myTools.personalKeyError.ownerHasActiveKey";
      case "personal_key_already_attached":
        return "myTools.personalKeyError.alreadyAttached";
      case "personal_agent_exists":
        return "myTools.personalKeyError.agentExists";
      case "personal_key_revoked":
        return "myTools.personalKeyError.revoked";
      default:
    }
    if (error.status === 503) return "myTools.personalKeyError.notConfigured";
    if (error.status === 403) {
      return action === "agent"
        ? "myTools.personalKeyError.guestForbidden"
        : "myTools.personalKeyError.operatorOnly";
    }
    if (error.status === 404) return "myTools.personalKeyError.notFound";
    if (error.status === 409 && action === "agent") return "myTools.personalKeyError.agentConflict";
    // 서버 문장은 보여 주지 않는다: 어떤 문장도 입력한 값을 되풀이할 수 없게 고정 문구만 쓴다.
    if (error.status === 400 && action === "issue") {
      return "myTools.personalKeyError.invalidIssue";
    }
    return "myTools.personalKeyError.requestFailed";
  }
  return "myTools.personalKeyError.network";
}

/** 서버가 권한 없음(403)으로 답했는가. */
export function isPersonalKeyForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

const HANDLE_RE = /^[a-z0-9_-]{2,32}$/;

export function personalAgentHandleValid(handle: string): boolean {
  return HANDLE_RE.test(handle.trim().toLowerCase());
}

/**
 * 「이 키로 에이전트 만들기」의 처음 값. 표시 이름은 `<이름>-<회사>`, 핸들은 소유자 핸들과
 * 회사에서 만든다(한글 이름은 핸들 문자가 아니다). 모델은 지어내지 않는다.
 */
export function personalAgentDefaults(input: {
  memberName: string;
  memberHandle: string;
  company: string;
  format: ProviderFormat;
}): { displayName: string; handle: string } {
  const displayName = `${input.memberName}-${input.company}`.slice(0, 100);
  const clean = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "");
  const tail = input.format === "anthropic" ? "claude" : "gpt";
  const head = clean(input.memberHandle).slice(0, 32 - tail.length - 1);
  const handle = head === "" ? `my-${tail}` : `${head}-${tail}`;
  return { displayName, handle };
}
