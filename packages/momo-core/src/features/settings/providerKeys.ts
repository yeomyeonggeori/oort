// =============================================================================
// 팀 AI 키 목록 (#8099, ADR-0135 증보 KR). 서버 `/v1/provider/keys`의 읽기 · 쓰기와, 웹 · 인박스가 함께 읽는 판정.
//
// 규칙:
//   1. 키 글자는 보내기만 한다. 어느 답에도 없고, 이 파일은 받은 키를 어디에도 담아 두지 않는다.
//   2. 처음 여는 `GET`의 404만 옛 서버다(`isLegacyKeysServer`). 그 뒤의 404 `provider_key_not_found`는 목록이 바뀐 것이다.
//   3. 모양이 틀린 200은 「키가 없어요」로 읽지 않는다(`WireShapeError`).
//   4. 이어받는다는 말은 `relayEnabled`가 참일 때만 한다. 지금 쓰이는 키는 언제나 `inUse`가 말한다.
//   5. 모르는 상태는 「확인 못 했어요」다. 「잘 돼요」로 읽지 않는다.
// =============================================================================

import { ApiError, fetchAgentProfile, putAgentProfile, type AgentProfile, type AgentProfileInput } from "../../lib/api";
import { WireShapeError, arrayField, bool, num, record, str } from "../../lib/wire";
import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import { isPlaceholderModel } from "../routing/routingModel";
import { settingsRequest } from "./api";
import { COMPANY_LABEL } from "./keyLimits";
import { modelLabel } from "./cohostedModels";

export const PROVIDER_KEYS_QUERY_KEY = ["settings", "provider-keys"] as const;

/** 서버 설정에서 온 키의 번호. 차례에 넣지 않고, 바꾸거나 뺄 수 없다. */
export const ENVIRONMENT_KEY_ID = "environment";

export const KEY_COMPANIES = ["anthropic", "openai", "openrouter", "xai", "other"] as const;
export type KeyCompany = (typeof KEY_COMPANIES)[number];
export type KeyStatus = "ok" | "rejected" | "no_credit" | "unknown";
export type KeyReason = "not_checked" | "no_answer" | "busy" | "address_refused" | "unreadable" | "unexpected";

export interface ProviderKey {
  readonly id: string;
  /** 「기본 AI」에 모델을 저장할 때 그대로 보내는 자리. 목록의 차례가 아니다. */
  readonly linkPosition: number;
  readonly company: KeyCompany;
  readonly label: string;
  readonly endpointLabel: string;
  readonly last4: string | null;
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly status: KeyStatus;
  /** `unknown`일 때의 까닭. */
  readonly reason: KeyReason | null;
  readonly statusAtMs: number | null;
  readonly inUse: boolean;
  readonly keyExpiresAtMs: number | null;
}

export interface ProviderModel {
  readonly id: string;
  readonly label: string;
  readonly company: KeyCompany;
  readonly keyIds: readonly string[];
  readonly isNew: boolean;
}

export type KeyAttention =
  | { readonly kind: "key_rejected" | "key_no_credit"; readonly keyId: string }
  | {
      readonly kind: "model_gone";
      readonly modelId: string;
      readonly label: string;
      readonly roles: readonly string[];
      readonly agentMemberIds: readonly string[];
    };

export interface ProviderKeys {
  readonly relayEnabled: boolean;
  readonly changedKeyId: string | null;
  readonly keys: readonly ProviderKey[];
  readonly models: readonly ProviderModel[];
  readonly attention: readonly KeyAttention[];
}

// ---- 읽기 ----------------------------------------------------------------------

const oneOf = <T extends string>(values: readonly T[], value: unknown): T | null =>
  values.find((candidate) => candidate === value) ?? null;

const STATUSES: readonly KeyStatus[] = ["ok", "rejected", "no_credit", "unknown"];
const REASONS: readonly KeyReason[] = ["not_checked", "no_answer", "busy", "address_refused", "unreadable", "unexpected"];

function strings(source: unknown, key: string): string[] {
  return (arrayField(source, key) ?? []).filter((value): value is string => typeof value === "string" && value !== "");
}

function keyFromWire(raw: unknown): ProviderKey | null {
  const id = str(raw, "id");
  const linkPosition = num(raw, "linkPosition");
  if (!id || linkPosition === undefined || !Number.isInteger(linkPosition) || linkPosition < 0) return null;
  const known = oneOf(STATUSES, str(raw, "status"));
  const status = known ?? "unknown";
  const endpointLabel = str(raw, "endpointLabel") ?? "";
  return {
    id,
    linkPosition,
    company: oneOf(KEY_COMPANIES, str(raw, "company")) ?? "other",
    label: str(raw, "label") ?? endpointLabel,
    endpointLabel,
    last4: str(raw, "last4") || null,
    enabled: bool(raw, "enabled") !== false,
    // 모르면 못 바꾸는 것으로 읽는다. 눌러서 거절될 단추를 세우지 않는다.
    editable: bool(raw, "editable") === true && id !== ENVIRONMENT_KEY_ID,
    status,
    reason: status === "unknown" ? oneOf(REASONS, str(raw, "reason")) ?? "unexpected" : null,
    statusAtMs: num(raw, "statusAtMs") ?? null,
    inUse: bool(raw, "inUse") === true,
    keyExpiresAtMs: num(raw, "keyExpiresAtMs") ?? null,
  };
}

function modelFromWire(raw: unknown): ProviderModel | null {
  const id = str(raw, "id");
  if (!id) return null;
  return {
    id,
    label: str(raw, "label") || modelLabel(id),
    company: oneOf(KEY_COMPANIES, str(raw, "company")) ?? "other",
    keyIds: strings(raw, "keyIds"),
    isNew: bool(raw, "isNew") === true,
  };
}

function attentionFromWire(raw: unknown): KeyAttention | null {
  const kind = str(raw, "kind");
  if (kind === "key_rejected" || kind === "key_no_credit") {
    const keyId = str(raw, "keyId");
    return keyId ? { kind, keyId } : null;
  }
  if (kind !== "model_gone") return null;
  const modelId = str(raw, "modelId");
  if (!modelId) return null;
  return {
    kind,
    modelId,
    label: str(raw, "label") || modelLabel(modelId),
    roles: strings(raw, "roles"),
    agentMemberIds: strings(raw, "agentMemberIds"),
  };
}

function read<T>(source: unknown, key: string, parse: (raw: unknown) => T | null): T[] {
  return (arrayField(source, key) ?? []).flatMap((raw) => parse(raw) ?? []);
}

export function providerKeysFromWire(value: unknown): ProviderKeys {
  const body = record(value);
  const rows = arrayField(body, "keys");
  const keys = rows?.map(keyFromWire);
  // 읽지 못한 줄이 하나라도 있으면 목록 전체를 못 읽은 것이다. 거절된 키 한 줄이 말없이 빠지면 안 된다.
  if (!body || str(body, "schema") !== "momo.provider.keys.v0" || !keys || keys.includes(null)) throw new WireShapeError();
  return {
    relayEnabled: bool(body, "relayEnabled") === true,
    changedKeyId: str(body, "changedKeyId") ?? null,
    keys: keys as ProviderKey[],
    models: read(body, "models", modelFromWire),
    attention: read(body, "attention", attentionFromWire),
  };
}

// ---- 길 ------------------------------------------------------------------------

const PATH = "/v1/provider/keys";

function send(path: string, method?: string, body?: unknown): Promise<ProviderKeys> {
  return settingsRequest<unknown>(path, {
    ...(method ? { method } : {}),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(providerKeysFromWire);
}

export const fetchProviderKeys = (): Promise<ProviderKeys> => send(PATH);

export type NewKeyPlace =
  | { readonly company: Exclude<KeyCompany, "other"> }
  | { readonly company: "other"; readonly baseUrl: string };

export const addProviderKey = (place: NewKeyPlace, key: string): Promise<ProviderKeys> =>
  send(PATH, "POST", place.company === "other" ? { ...place, format: "openai", key } : { ...place, key });

const keyPath = (id: string) => `${PATH}/${encodeURIComponent(id)}`;
export const replaceProviderKey = (id: string, key: string): Promise<ProviderKeys> => send(keyPath(id), "PUT", { key });
export const removeProviderKey = (id: string): Promise<ProviderKeys> => send(keyPath(id), "DELETE");
export const orderProviderKeys = (keyIds: readonly string[]): Promise<ProviderKeys> => send(`${PATH}/order`, "PUT", { keyIds });
export const checkProviderKeys = (again: boolean): Promise<ProviderKeys> => send(`${PATH}/check`, "POST", again ? { again } : {});

// ---- 거절 ----------------------------------------------------------------------

/** 처음 여는 `GET`에만 묻는다. */
export function isLegacyKeysServer(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code !== "provider_key_not_found";
}

const STALE_CODES = new Set(["provider_key_order_stale", "credential_revision_mismatch", "credential_revoked"]);

/** 그사이 목록이 바뀌었다. 다시 읽으면 풀린다. */
export function isStaleKeysError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.status === 404 || (error.status === 409 && STALE_CODES.has(error.code ?? ""));
}

export function keysErrorKey(error: unknown): PlainMessageKey {
  if (!(error instanceof ApiError)) return "aiHub.keyList.errorOffline";
  if (isStaleKeysError(error)) return "aiHub.keyList.errorStale";
  if (error.status === 403) return "aiHub.keyList.errorForbidden";
  if (error.status === 429) return "aiHub.keyList.errorTooOften";
  if (error.status === 409 && error.code === "provider_keys_full") return "aiHub.keyList.errorFull";
  if (error.status === 409 && error.code === "provider_key_not_editable") return "aiHub.keyList.fromServer";
  if (error.status === 400) return "aiHub.keyList.errorNotTaken";
  if (error.status === 503) return "aiHub.keyList.errorVault";
  return "aiHub.keyList.errorUnknown";
}

// ---- 줄이 말하는 것 ------------------------------------------------------------

export const KEY_STATUS_KEYS = {
  ok: "aiHub.keyList.statusOk",
  rejected: "aiHub.keyList.statusRejected",
  no_credit: "aiHub.keyList.statusNoCredit",
  unknown: "aiHub.keyList.statusUnknown",
} as const satisfies Record<KeyStatus, PlainMessageKey>;

export const KEY_STATUS_TONE = { ok: "ok", rejected: "bad", no_credit: "warn", unknown: "warn" } as const satisfies Record<KeyStatus, string>;

export const KEY_REASON_KEYS = {
  not_checked: "aiHub.keyList.reasonNotChecked",
  no_answer: "aiHub.keyList.reasonNoAnswer",
  busy: "aiHub.keyList.reasonBusy",
  address_refused: "aiHub.keyList.reasonAddress",
  unreadable: "aiHub.keyList.reasonUnreadable",
  unexpected: "aiHub.keyList.reasonUnexpected",
} as const satisfies Record<KeyReason, PlainMessageKey>;

/** 회사 이름. 「다른 곳」은 주소의 이름이다. */
export function keyCompanyName(key: Pick<ProviderKey, "company" | "label" | "endpointLabel">): string {
  if (key.company !== "other") return COMPANY_LABEL[key.company];
  try {
    return new URL(key.endpointLabel).host || key.label;
  } catch {
    return key.label;
  }
}

/** 키를 새로 만드는 곳. 결제 화면(`CONSOLE_BILLING`)과 다른 자리다. */
export const KEY_CREATE_URL: Readonly<Record<Exclude<KeyCompany, "other">, string>> = {
  anthropic: "https://platform.claude.com/settings/keys",
  openai: "https://platform.openai.com/api-keys",
  openrouter: "https://openrouter.ai/settings/keys",
  xai: "https://console.x.ai",
};

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** 「오늘 확인」 · 「방금 거절」. 아직 묻지 않았으면 `null`. */
export function keyCheckedText(
  formatMessage: LocaleService["formatMessage"],
  key: Pick<ProviderKey, "status" | "reason" | "statusAtMs">,
  nowMs: number
): string | null {
  const at = key.statusAtMs;
  if (at === null || key.reason === "not_checked") return null;
  const date = new Date(at);
  const yesterday = new Date(nowMs);
  yesterday.setDate(yesterday.getDate() - 1);
  const when = nowMs - at < 60_000 ? "now" : sameDay(date, new Date(nowMs)) ? "today" : sameDay(date, yesterday) ? "yesterday" : "other";
  return formatMessage(key.status === "rejected" ? "aiHub.keyList.rejectedAt" : "aiHub.keyList.checkedAt", {
    when,
    date: formatMessage("aiHub.teamKeys.shortDate", { month: date.getMonth() + 1, day: date.getDate() }),
  });
}

/** 목록 위의 한 줄. 할 말이 없으면 `null`. */
export function keysLeadText(formatMessage: LocaleService["formatMessage"], list: ProviderKeys): string | null {
  const keys = list.keys.filter((key) => key.enabled);
  if (keys.length === 0) return formatMessage("aiHub.keyList.leadEmpty");
  const used = list.keys.findIndex((key) => key.inUse);
  const first = list.keys[0]!;
  const refused = (key: ProviderKey) => key.status === "rejected" || key.status === "no_credit";
  // 지금 쓰이는 키가 거절된 키면 답하는 키가 없다.
  if (used >= 0 ? refused(list.keys[used]!) : keys.every(refused)) {
    const key = used >= 0 ? list.keys[used]! : keys[0]!;
    return formatMessage("aiHub.keyList.leadStopped", { why: key.status === "no_credit" ? "credit" : "rejected" });
  }
  if (used > 0) {
    const why = !list.relayEnabled ? "none" : first.status === "rejected" ? "rejected" : first.status === "no_credit" ? "credit" : "none";
    return formatMessage("aiHub.keyList.leadLater", { why, place: used + 1 });
  }
  if (!list.relayEnabled) return null;
  return formatMessage(list.keys.length > 1 ? "aiHub.keyList.leadOrder" : "aiHub.keyList.leadOne");
}

/** 둘째 키 줄의 「지금은 첫 키만 써요」. 첫 키가 정말 쓰이고 있을 때만 참이다. */
export function onlyFirstKeyNote(list: ProviderKeys, index: number): boolean {
  return !list.relayEnabled && index === 1 && list.keys[0]?.inUse === true;
}

/** 옮긴 뒤의 차례(저장된 키만). 옮길 수 없으면 `null`. */
export function movedKeyOrder(keys: readonly ProviderKey[], id: string, to: string): string[] | null {
  const ids = keys.filter((key) => key.editable).map((key) => key.id);
  const from = ids.indexOf(id);
  const at = ids.indexOf(to);
  if (from < 0 || at < 0 || from === at) return null;
  ids.splice(at, 0, ...ids.splice(from, 1));
  return ids;
}

/** 그 차례를 화면에 먼저 그릴 때. 서버 설정의 키는 제자리에 남는다. */
export function withKeyOrder(list: ProviderKeys, ids: readonly string[]): ProviderKeys {
  const moved = ids.flatMap((id) => list.keys.find((key) => key.id === id) ?? []);
  let next = 0;
  return { ...list, keys: list.keys.map((key) => (key.editable ? (moved[next++] ?? key) : key)) };
}

// ---- 모델 ----------------------------------------------------------------------

type ModelKind = "smart" | "broad" | "fast";

interface ModelFamily {
  readonly name: string;
  readonly version: number;
  readonly kind: ModelKind;
}

/** 아는 이름만 한 줄을 얻는다. 모르는 모델에는 말을 지어내지 않는다. */
function modelFamily(id: string): ModelFamily | null {
  const name = id.slice(id.lastIndexOf("/") + 1).toLowerCase();
  const claude = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:[-.](\d{1,2}))?(?:-\d{8})?$/.exec(name);
  if (claude) {
    const kind = claude[1] === "haiku" ? "fast" : claude[1] === "sonnet" ? "broad" : "smart";
    return { name: claude[1]!, version: Number(claude[2]) * 100 + Number(claude[3] ?? 0), kind };
  }
  const gpt = /^gpt-(\d+)(?:\.(\d+))?(?:-(pro|mini|nano))?$/.exec(name);
  if (gpt) {
    const kind = gpt[3] === "pro" ? "smart" : gpt[3] ? "fast" : "broad";
    return { name: `gpt-${gpt[3] ?? ""}`, version: Number(gpt[1]) * 100 + Number(gpt[2] ?? 0), kind };
  }
  return null;
}

const MODEL_KIND_KEYS = {
  smart: "aiHub.keyList.modelSmart",
  broad: "aiHub.keyList.modelBroad",
  fast: "aiHub.keyList.modelFast",
} as const satisfies Record<ModelKind, PlainMessageKey>;

/**
 * 모델 한 줄 설명. 「가장 똑똑해요」가 한 회사에 둘 서지 않게, 계열마다 가장 새것에만 붙이고 Fable이 있으면 Opus에는 붙이지 않는다.
 */
export function modelNotes(models: readonly Pick<ProviderModel, "id" | "company">[]): ReadonlyMap<string, PlainMessageKey> {
  const seen = models.map((model) => ({ model, family: modelFamily(model.id) }));
  const out = new Map<string, PlainMessageKey>();
  for (const { model, family } of seen) {
    if (!family) continue;
    const beaten = seen.some(
      (other) =>
        other.family !== null &&
        other.model.company === model.company &&
        ((other.family.name === family.name && other.family.version > family.version) ||
          (family.name === "opus" && other.family.name === "fable"))
    );
    if (!beaten) out.set(model.id, MODEL_KIND_KEYS[family.kind]);
  }
  return out;
}

export interface ModelChoice {
  /** 고르는 창의 줄 번호. 두 회사에 같은 이름의 모델이 있을 수 있다. */
  readonly key: string;
  readonly id: string;
  readonly label: string;
  /** 회사 묶음의 이름. 목록에서 사라진 모델에는 없다. */
  readonly group: string | null;
  readonly note: string | null;
  /** 지금 못 쓰는 까닭. */
  readonly blocked: string | null;
  /** 「기본 AI」에 저장할 자리. 모르면 `null`. */
  readonly linkPosition: number | null;
}

/** 이 모델을 낼 키. 서버 설정에서 온 키는 번호가 실리지 않아서, 번호가 없으면 그 키다. */
function keysOf(list: ProviderKeys, model: ProviderModel): ProviderKey[] {
  const stored = model.keyIds.flatMap((id) => list.keys.find((key) => key.id === id) ?? []);
  return stored.length > 0 || model.keyIds.length > 0 ? stored : list.keys.filter((key) => key.id === ENVIRONMENT_KEY_ID);
}

/**
 * 고르는 목록. 지금 못 쓰는 모델은 고를 수 없게 까닭과 함께 서고, 이미 고른 모델(`saved`)은 목록에서 사라졌어도 남는다.
 */
export function modelChoices(
  formatMessage: LocaleService["formatMessage"],
  list: ProviderKeys,
  saved: string | null
): ModelChoice[] {
  const notes = modelNotes(list.models);
  // 회사의 차례는 키의 차례다.
  const rank = (model: ProviderModel) => {
    const at = list.keys.findIndex((key) => key.company === model.company);
    return at < 0 ? list.keys.length : at;
  };
  const models = [...list.models].sort((a, b) => rank(a) - rank(b) || KEY_COMPANIES.indexOf(a.company) - KEY_COMPANIES.indexOf(b.company));
  const out = models.map((model): ModelChoice => {
    const keys = keysOf(list, model).filter((key) => key.enabled);
    const key = keys[0] ?? null;
    const blocked =
      key === null
        ? formatMessage("aiHub.keyList.modelNoKey")
        : keys.every((one) => one.status === "rejected")
          ? formatMessage("aiHub.keyList.modelKeyRejected")
          : keys.every((one) => one.status === "rejected" || one.status === "no_credit")
            ? formatMessage("aiHub.keyList.modelKeyNoCredit")
            : null;
    const says = notes.get(model.id);
    const note = [model.isNew ? formatMessage("aiHub.keyList.modelNew") : null, says ? formatMessage(says) : null].filter(Boolean);
    return {
      key: `${model.company}/${model.id}/${key?.linkPosition ?? ""}`,
      id: model.id,
      label: model.label,
      group: key && model.company === "other" ? keyCompanyName(key) : model.company === "other" ? formatMessage("aiHub.keyList.companyOther") : COMPANY_LABEL[model.company],
      note: note.length > 0 ? note.join(" · ") : null,
      blocked,
      linkPosition: key?.linkPosition ?? null,
    };
  });
  if (saved !== null && !out.some((choice) => choice.id === saved)) {
    const gone = list.attention.find((one) => one.kind === "model_gone" && one.modelId === saved);
    out.unshift({
      key: saved,
      id: saved,
      label: gone?.kind === "model_gone" ? gone.label : modelLabel(saved),
      group: null,
      note: null,
      blocked: formatMessage(gone ? "aiHub.keyList.modelGone" : "aiHub.keyList.modelNotListed"),
      linkPosition: null,
    });
  }
  return out;
}

// ---- 에이전트의 모델 -----------------------------------------------------------

export interface AgentModelState {
  /** `null`이면 팀 기본을 따른다. */
  readonly model: string | null;
  /** `null`이면 이 서버가 모르는 칸이다. 그때는 스위치를 세우지 않는다. */
  readonly only: boolean | null;
}

/** `profile`이 `null`이면 아직 프로필이 없거나 읽을 수 없는 에이전트다. 그때는 명부가 아는 만큼만 말한다. */
export function agentModelState(profile: AgentProfile | null, agent: { readonly agentModel?: string; readonly brain?: string }): AgentModelState {
  const follows = profile?.modelSource === "instance_default" || (!profile?.modelSource && agent.brain === "instance_default");
  const own = follows ? null : profile?.modelPref?.trim() || agent.agentModel?.trim() || null;
  return {
    model: isPlaceholderModel(own) ? null : own,
    only: typeof profile?.modelOnly === "boolean" ? profile.modelOnly : null,
  };
}

/** 바꿀 것만 싣는다. `model: null`은 팀 기본 따라가기다. */
export interface AgentModelChange {
  readonly model?: string | null;
  readonly only?: boolean;
}

const EMPTY_PROFILE: Pick<AgentProfile, "instructions" | "enabledTools" | "triggers" | "modelPref" | "effortPref"> = {
  instructions: "",
  enabledTools: [],
  triggers: { mention: true },
};

/**
 * 이 `PUT`은 통째로 갈아 끼우는 쓰기다. 방금 읽은 프로필을 그대로 되돌려 보내야 지시문과 도구가 지워지지 않는다.
 */
export async function saveAgentModel(workspaceId: string, agentId: string, change: AgentModelChange): Promise<AgentProfile> {
  const now = await fetchAgentProfile(workspaceId, agentId).catch((error: unknown) => {
    // 아직 프로필이 없는 에이전트다. 저장이 곧 만들기다.
    if (error instanceof ApiError && error.status === 404) return EMPTY_PROFILE;
    throw error;
  });
  const pref = change.model === undefined ? now.modelPref : (change.model ?? undefined);
  const body: AgentProfileInput = {
    instructions: now.instructions,
    enabledTools: now.enabledTools,
    triggers: now.triggers,
    ...(pref ? { modelPref: pref } : {}),
    ...(now.effortPref ? { effortPref: now.effortPref } : {}),
    ...(change.model === undefined ? {} : { modelSource: change.model === null ? "instance_default" : "agent" }),
    ...(change.only === undefined ? {} : { modelOnly: change.only }),
  };
  return putAgentProfile(workspaceId, agentId, body);
}

export function agentModelErrorKey(error: unknown): PlainMessageKey {
  if (!(error instanceof ApiError)) return "aiHub.keyList.errorOffline";
  if (error.status === 403) return "aiHub.keyList.agentForbidden";
  if (error.status === 400) {
    return /effort/i.test(error.message) ? "aiHub.keyList.agentEffort" : "aiHub.keyList.agentModelNotAllowed";
  }
  return "aiHub.keyList.errorUnknown";
}
