// =============================================================================
// 모델·추론 강도 라우팅의 순수 로직 (ADR-0134 D1·D2·D3).
//
// 계약 정본:
//   GET  /v1/provider/effort-table                     (ADR-0134 D2, MOMO-621)
//   POST /v1/workspaces/:ws/channels/:ch/agent-runs     routing{model,effort}
//   GET/PUT /v1/workspaces/:ws/agents/:agent/profile    modelPref / effortPref
//
// 이 파일에는 React도 네트워크도 없다. 계약 픽스처(routingFixtures.json)로
// 상속·오버라이드·무효 클리어 세 경로를 단위 테스트로 고정해 두었기 때문에,
// 엔진층이 아직 붙지 않은 서버 앞에서도 규칙 자체는 검증된 상태로 남는다.
//
// 이 파일이 지키는 세 가지 사실:
//   - effort의 유효값은 전역 어휘가 아니라 provider×model 표다(D2). 표는
//     서버가 정본이고, 클라이언트는 표에 없는 값을 만들어내지 않는다.
//   - 빈 값은 "상속"이다. 상속은 실제로 적용될 값을 함께 보여줄 때만 정직하다
//     (D3 "상속 (실제값 병기)").
//   - 모델이 바뀌어 현재 effort가 유효값에서 벗어나면 자동으로 비우고 그 사실을
//     말한다. 조용한 리셋은 금지다(D3, t3.chat 반면교사).
//
// 워크스페이스 기본 티어(D3의 1층)는 아직 저장소가 없다. 서버도 그 자리를
// 에이전트 자신의 `agent.model`로 채우므로(RunRoutingResolution), 여기서도
// 없는 층을 있는 것처럼 그리지 않는다.
// =============================================================================

import { attachParticle } from "../../lib/koreanParticle";

/** 서버 표의 한 행: 이 provider의 이 모델이 받는 effort 값들. */
export interface EffortModelEntry {
  provider: string;
  model: string;
  /** 오름차순. 서버가 준 순서를 그대로 쓴다. */
  efforts: string[];
  /** 서버가 이 모델의 기본값이라고 적어 둔 값. 서버가 스스로 적용하지는 않는다. */
  defaultEffort: string;
}

export interface EffortTable {
  schema: string;
  /** 전체 상위집합. 여기 없는 토큰은 어떤 모델에서도 유효하지 않다. */
  levels: string[];
  /** 표에 없는 모델이 받는 보수적인 기본 집합. */
  fallback: { efforts: string[]; defaultEffort: string };
  entries: EffortModelEntry[];
}

/**
 * 서버 응답을 표로 옮긴다. 모르는 모양이면 null이다.
 *
 * 부분적으로 추측해서 채우지 않는 이유는 이 표가 곧 "사용자에게 보여도 되는
 * 선택지"이기 때문이다. 반쪽짜리 표는 서버가 400으로 거절할 값을 피커에
 * 올려놓는 것과 같다.
 */
export function parseEffortTable(raw: unknown): EffortTable | null {
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  const schema = typeof body.schema === "string" ? body.schema : null;
  const levels = stringArray(body.levels);
  const fallbackRaw = body.fallback;
  if (schema === null || levels === null || typeof fallbackRaw !== "object" || fallbackRaw === null) {
    return null;
  }
  const fallbackBody = fallbackRaw as Record<string, unknown>;
  const fallbackEfforts = stringArray(fallbackBody.efforts);
  const fallbackDefault = fallbackBody.defaultEffort;
  if (fallbackEfforts === null || typeof fallbackDefault !== "string") return null;

  const providers = body.providers;
  if (!Array.isArray(providers)) return null;
  const entries: EffortModelEntry[] = [];
  for (const providerRaw of providers) {
    if (typeof providerRaw !== "object" || providerRaw === null) return null;
    const providerBody = providerRaw as Record<string, unknown>;
    const provider = providerBody.provider;
    const models = providerBody.models;
    if (typeof provider !== "string" || !Array.isArray(models)) return null;
    for (const modelRaw of models) {
      if (typeof modelRaw !== "object" || modelRaw === null) return null;
      const modelBody = modelRaw as Record<string, unknown>;
      const model = modelBody.model;
      const efforts = stringArray(modelBody.efforts);
      const defaultEffort = modelBody.defaultEffort;
      if (typeof model !== "string" || efforts === null || typeof defaultEffort !== "string") {
        return null;
      }
      entries.push({ provider, model, efforts, defaultEffort });
    }
  }
  return {
    schema,
    levels,
    fallback: { efforts: fallbackEfforts, defaultEffort: fallbackDefault },
    entries,
  };
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    out.push(item);
  }
  return out;
}

/** 이 모델이 받는 effort 값들. 표에 없는 모델은 fallback 집합을 쓴다. */
export function effortsForModel(
  table: EffortTable,
  model: string
): { efforts: string[]; defaultEffort: string; listed: boolean } {
  const entry = table.entries.find((e) => e.model === model);
  if (entry) {
    return { efforts: entry.efforts, defaultEffort: entry.defaultEffort, listed: true };
  }
  return {
    efforts: table.fallback.efforts,
    defaultEffort: table.fallback.defaultEffort,
    listed: false,
  };
}

/** 이 모델에서 이 effort가 유효한가. 서버 gate와 같은 판정이다. */
export function supportsEffort(
  table: EffortTable,
  model: string,
  effort: string
): boolean {
  return effortsForModel(table, model).efforts.includes(effort);
}

/**
 * 피커에 올릴 모델 목록. **근거가 강한 순서**로 준다.
 *
 * 서버가 실제로 재는 자는 `MessageRoutes.resolveProfileModel`이고, 그 함수의
 * 허용집합은 `{에이전트 자신의 agent.model} ∪ workspace.settings.allowed_agent_models`
 * 이다. 새 agent별 allow-list REST를 정상적으로 받았을 때는 그 집합과 교집합을
 * 계산한다. 응답을 못 받았을 때는 여전히 교집합을 지어내지 않는다.
 *
 * 두 선택지 중 하나를 골라야 했다.
 *
 *   좁힌다   허용목록을 아는 척하고 목록을 줄인다. 실제로 허용된 모델이 피커에서
 *            사라지는데 이 화면에는 직접 입력란이 없으므로 그 모델은 **영영 닿을
 *            수 없게** 되고, 화면은 그 사실조차 말하지 못한다.
 *   넓힌다   아는 이름을 모두 올리고, 허용 여부를 모른다는 사실을 화면에 적고,
 *            서버가 거절하면 그 문장을 모델 필드 옆에 붙인다. 최악이 "한 번 거절
 *            당하고 이유를 읽는다"로 끝난다.
 *
 * allow-list를 못 받았을 때는 후자를 택한다(2026-07-26 머지 리뷰 F1). 유효한
 * allow-list를 받았을 때는 그 목록도 후보 출처로 합친 뒤 교집합을 적용한다. 그래야
 * settings에만 있는 허용 모델도 직접 입력란 없이 피커에서 도달할 수 있다. 다만
 * **기본 순서는 근거 순**으로 둔다.
 * 이것은 공짜로 얻는 정보다:
 *
 *   1층  `agentModel` — `resolveProfileModel`이 허용집합을 이 값으로 시작하므로
 *        서버가 반드시 받는다. 목록에서 유일하게 증명된 값이다.
 *   2층  `known` — 이 워크스페이스가 지금 실제로 돌리는 모델들(로스터). 허용된다는
 *        증명은 아니지만 지어낸 이름도 아니다.
 *   3층  effort 표의 나머지 — 표는 provider x model의 **강도 능력표**이지 허용목록이
 *        아니다. 머지 전에는 표가 404라 이 층이 비어 있었고, 표가 켜지면서 확정
 *        거절 나는 이름이 피커에 올라온 것이 F1의 발생 경로다. 근거가 가장 약하므로
 *        맨 뒤에 둔다.
 *
 * 표가 `null`일 수 있는 것도 여전히 이 함수의 요점이다(R1 B2). 모델 축은 ADR-0131
 * D2라 모든 세대의 서버가 가지고 있는데, effort 표는 ADR-0134 D2라 아직 없는 서버가
 * 있다. 표를 목록의 유일한 출처로 두면 표가 없는 서버에서 모델 편집이 통째로
 * 사라진다.
 */
export function modelOptions(
  table: EffortTable | null,
  agentModel: string,
  known: readonly string[] = [],
  allowedModels: readonly string[] | null = null
): string[] {
  const out: string[] = [];
  const push = (model: string) => {
    if (model === "" || out.includes(model)) return;
    out.push(model);
  };
  push(agentModel);
  for (const model of known) push(model);
  for (const entry of table?.entries ?? []) push(entry.model);
  if (allowedModels === null) return out;
  // Settings에만 있는 허용 모델도 피커에서 도달해야 한다. 이 추가 없이
  // `out ∩ allowed`만 하면 직접 입력란이 없는 UI가 유효한 모델을 영구히 숨긴다.
  for (const model of allowedModels) push(model);
  const allowed = new Set(allowedModels);
  return out.filter((model) => allowed.has(model));
}

/**
 * 이 목록에 서버가 받아 준다고 증명되지 않은 이름이 섞여 있는가.
 *
 * 증명된 값은 `agentModel` 하나뿐이다(`resolveProfileModel`의 허용집합 시작값).
 * 나머지가 하나라도 있으면 화면은 "허용목록을 모른다"고 말해야 한다. 아무 말도
 * 하지 않으면 피커에 올라온 것이 곧 고를 수 있는 것이라는 뜻이 되는데, 이 서버에
 * 대해 그것은 참이 아니다.
 */
export function hasUnattestedModels(
  options: readonly string[],
  agentModel: string
): boolean {
  return options.some((option) => option !== agentModel);
}

/** 서버 거절이 어느 축에 대한 것인가. `null`이면 폼 전체에 붙인다. */
export type RoutingRejectionField = "model" | "effort" | null;

/**
 * 400을 두 축 중 하나에 배달한다. 순수 함수라 단위 테스트가 규칙을 고정한다.
 *
 * 왜 필요한가: 허용목록 밖 모델에 대한 거절은 **모델을 바꾸라는 요청**이므로,
 * 폼 맨 아래 한 줄이 아니라 그 상자 옆에 있어야 한다(채널 만들기의 409가 이미
 * 같은 규칙을 쓴다). 엔진 절반이 프로필 PUT을 200 무음 폐기에서 400으로 바꾸는
 * 중이라, 그 문장이 도착할 자리를 웹이 먼저 만들어 둔다.
 *
 * 서버 문구를 **정확히 맞히려 들지 않는다**. 문구는 엔진 쪽에서 아직 확정되지
 * 않았고, 여기서 리터럴을 고정하면 한 글자만 달라져도 조용히 폼 아래로 떨어진다.
 * 대신 축 이름이 등장하는지만 본다(`modelPref`, `routing.model`, `effortPref`가
 * 모두 축 이름을 문장에 담는다). 아무것도 못 알아보면 `null`이고, 그때는 지금과
 * 똑같이 폼 전체에 붙는다 — 필드 배달은 **알아볼 수 있을 때의 승급**이지,
 * 못 알아보면 잃는 기능이 아니다.
 *
 * 강도가 먼저인 이유: 강도 거절은 "이 모델에서는 그 강도를 쓸 수 없다"처럼 두 축을
 * 모두 부르지만 고쳐야 하는 것은 강도다. 반대 방향의 문장은 없다.
 */
export function routingRejectionField(
  status: number,
  message: string,
  draft: RoutingDraft
): RoutingRejectionField {
  if (status !== 400) return null;
  if (draft.effort !== null && /effort/i.test(message)) return "effort";
  if (draft.model !== null && /model/i.test(message)) return "model";
  // 이 폼이 새로 보내는 값은 두 축뿐이다. 나머지 키는 읽은 그대로 되돌려 보내는
  // 값이라 방금 전까지 서버가 받아 주던 것들이다. 강도를 싣지도 않았는데 온 400은
  // 그래서 모델에 대한 답일 수밖에 없다.
  if (draft.model !== null && draft.effort === null) return "model";
  return null;
}

/**
 * 이 워크스페이스의 에이전트들이 실제로 도는 모델 이름들.
 *
 * 허용목록 REST가 없는 서버에서 모델 피커가 기댈 수 있는 두 번째 출처다. 로스터가
 * 이미 손에 있고, 거기 적힌 `agentModel`은 서버가 그 에이전트에게 실제로 쓰는
 * 값이므로 지어낸 이름이 아니다. 등장 순서를 유지해 목록이 렌더마다 흔들리지 않게
 * 한다.
 */
export function knownAgentModels(
  members: readonly { kind: string; agentModel?: string | null }[]
): string[] {
  const out: string[] = [];
  for (const member of members) {
    if (member.kind !== "agent") continue;
    const model = member.agentModel?.trim();
    if (!model || out.includes(model)) continue;
    out.push(model);
  }
  return out;
}

/**
 * "지금 적용" 줄에 쓰는 모델 이름.
 *
 * 로스터가 `agentModel`을 비워 보내는 경우가 있다(사람 멤버, 아직 모델이 정해지지
 * 않은 에이전트). 그 빈 문자열을 그대로 문장에 끼우면 "모델 , 추론 강도 …"가 되어
 * 화면이 값을 잃어버린 것처럼 보인다. 상속 라벨은 이미 이 경우를 처리하므로
 * (`agentModelInheritLabel`) 적용 줄도 같은 말을 해야 한다(R1 M4).
 */
export function appliedModelLabel(model: string): string {
  return model.trim() === "" ? "지정 없음" : model;
}

/** effort 토큰의 한국어 라벨. 모르는 토큰은 서버가 준 그대로 보여준다. */
const EFFORT_LABELS: Record<string, string> = {
  low: "낮음",
  medium: "보통",
  high: "높음",
  xhigh: "매우 높음",
  max: "최대",
};

export function effortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort;
}

// ---- 상속 체인 (D3) ---------------------------------------------------------

/** 프로필 REST가 돌려주는 라우팅 관련 필드만. 나머지는 이 화면의 관심사가 아니다. */
export interface RoutingProfile {
  modelPref?: string;
  /** ADR-0134 D3 신설. 이 필드를 아직 모르는 서버는 아예 보내지 않는다. */
  effortPref?: string;
}

export type ModelSource = "agent" | "profile";
export type EffortSource = "none" | "profile";

export interface RoutingInheritance {
  /** 지금 이 에이전트에 실제로 걸려 있는 모델과 그것을 정한 층. */
  model: { value: string; source: ModelSource };
  /** A stored profile preference outside a received allow-list falls back to
   * `agent.model` on the server. Keep the discarded value visible to the UI. */
  ignoredModelPref: string | null;
  /**
   * 실제로 걸려 있는 effort. `null`은 아무 층도 지정하지 않았다는 뜻이고,
   * 그때 서버는 effort를 아예 보내지 않는다(RunRoutingResolution). 표의
   * 기본값을 대신 적어 넣으면 서버가 하지 않는 일을 했다고 말하는 셈이다.
   */
  effort: { value: string | null; source: EffortSource };
  /**
   * 서버 표가 적어 둔 이 모델의 기본값. 안내용이며 적용값이 아니다.
   * 표를 못 받은 서버에서는 null이고, 그때는 모른다고 말한다.
   */
  modelDefaultEffort: string | null;
  /**
   * 프로필이 지정했지만 지금 모델이 받지 않아 서버가 조용히 버릴 effort.
   * 서버는 이것을 감사행 `ignored_effort_pref`로만 남기므로, 화면에서 말해
   * 주지 않으면 사용자는 자기가 저장한 값이 죽어 있는 줄 모른다.
   */
  ignoredEffortPref: string | null;
}

/**
 * 표가 없어도 모델 층은 계산된다.
 *
 * 표는 effort의 유효값을 재는 자에 지나지 않는다. 어떤 모델이 걸려 있는지는
 * 프로필과 로스터만으로 알 수 있는 사실이므로, 표가 없다는 이유로 "상속값을
 * 확인하지 못했습니다"라고 답하면 아는 것까지 모른다고 말하는 셈이 된다
 * (엔진층이 없는 서버에서 이 줄이 항상 그렇게 나왔다).
 */
export function resolveInheritance(
  table: EffortTable | null,
  agentModel: string,
  profile: RoutingProfile | null,
  allowedModels: readonly string[] | null = null
): RoutingInheritance {
  const modelPref = trimmed(profile?.modelPref);
  const modelPrefAllowed =
    modelPref !== null && (allowedModels === null || allowedModels.includes(modelPref));
  const ignoredModelPref = modelPref !== null && !modelPrefAllowed ? modelPref : null;
  const model = modelPrefAllowed ? modelPref : agentModel;
  const modelSource: ModelSource = modelPrefAllowed ? "profile" : "agent";

  const effortPref = trimmed(profile?.effortPref);
  if (table === null) {
    // 유효값을 잴 자가 없으니 유효성 판정을 하지 않는다. 프로필이 값을 들고
    // 있으면 그 값이 걸려 있다고만 말하고, 버려질지 여부는 주장하지 않는다.
    return {
      model: { value: model, source: modelSource },
      ignoredModelPref,
      effort:
        effortPref === null
          ? { value: null, source: "none" }
          : { value: effortPref, source: "profile" },
      modelDefaultEffort: null,
      ignoredEffortPref: null,
    };
  }

  const usable = effortPref !== null && supportsEffort(table, model, effortPref);
  return {
    model: { value: model, source: modelSource },
    ignoredModelPref,
    effort: usable
      ? { value: effortPref, source: "profile" }
      : { value: null, source: "none" },
    modelDefaultEffort: effortsForModel(table, model).defaultEffort,
    ignoredEffortPref: effortPref !== null && !usable ? effortPref : null,
  };
}

function trimmed(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const next = value.trim();
  return next === "" ? null : next;
}

// ---- 초안: 상속이 곧 빈 값 --------------------------------------------------

/** `null`은 "상속". 프로필 편집과 1회 오버라이드가 같은 모양을 쓴다. */
export interface RoutingDraft {
  model: string | null;
  effort: string | null;
}

export const INHERIT_DRAFT: RoutingDraft = { model: null, effort: null };

/** 프로필 편집 폼의 시작값: 저장된 선호가 곧 초안이다. */
export function draftFromProfile(profile: RoutingProfile | null): RoutingDraft {
  return {
    model: trimmed(profile?.modelPref),
    effort: trimmed(profile?.effortPref),
  };
}

export function isOverride(draft: RoutingDraft): boolean {
  return draft.model !== null || draft.effort !== null;
}

export function draftEquals(a: RoutingDraft, b: RoutingDraft): boolean {
  return a.model === b.model && a.effort === b.effort;
}

/** 초안이 상속을 뚫고 실제로 적용될 모델. */
export function effectiveModel(draft: RoutingDraft, inheritedModel: string): string {
  return draft.model ?? inheritedModel;
}

/**
 * 요청에 실을 `routing` 블록. 상속뿐이면 키 자체가 없다.
 *
 * 빈 객체를 보내지 않는 것은 서버 계약이기도 하다: `RunRoutingInput.validate`는
 * 전부 nil인 블록을 nil로 접어 버리므로, 보내나 마나인 키를 실어 보내면 저장된
 * 입력 JSON에만 잡음이 남는다.
 */
export function routingPayload(
  draft: RoutingDraft
): { model?: string; effort?: string } | undefined {
  const payload: { model?: string; effort?: string } = {};
  if (draft.model !== null) payload.model = draft.model;
  if (draft.effort !== null) payload.effort = draft.effort;
  return payload.model === undefined && payload.effort === undefined
    ? undefined
    : payload;
}

/**
 * 모델을 바꾼 결과. 새 모델이 현재 effort를 받지 않으면 effort를 상속으로
 * 비우고, 무엇을 비웠는지 함께 돌려준다(D3 자동 클리어 + 인라인 안내).
 *
 * `nextModel`이 `null`이면 모델을 상속으로 되돌린 것이고, 그때 유효값을 재는
 * 기준은 상속된 모델이다. 상속으로 되돌리는 것도 모델 변경이므로 같은 검사를
 * 받는다: 상속 모델이 xhigh를 못 받는데 오버라이드만 사라지면 서버가 400을
 * 답할 조합이 화면에 남는다.
 */
export interface ModelChangeResult {
  draft: RoutingDraft;
  /** 비워진 effort 토큰. 비운 적이 없으면 null. */
  clearedEffort: string | null;
}

export function applyModelChange(
  table: EffortTable,
  draft: RoutingDraft,
  nextModel: string | null,
  inheritedModel: string
): ModelChangeResult {
  const model = effectiveModel({ model: nextModel, effort: null }, inheritedModel);
  return clearUnsupportedEffort(draft, nextModel, effortsForModel(table, model).efforts);
}

/**
 * 모델을 바꾼 결과를, 새 모델이 받는 강도 목록 하나로 판정한다.
 *
 * [`applyModelChange`]와 다중 타깃 경로가 **같은 규칙을 두 번 적지 않도록** 하는
 * 자리다. 둘의 차이는 "새 모델이 받는 강도가 무엇인가"뿐이고(한 명이면 그 모델의
 * 표 행, 여럿이면 부른 모두의 교집합), 비우는 규칙 자체는 하나다. 규칙이 두 벌이
 * 되면 한쪽만 고쳐지는 순간이 오고, 그때 화면은 서버가 400으로 거절할 조합을
 * 사람에게 남겨 둔다.
 */
export function clearUnsupportedEffort(
  draft: RoutingDraft,
  nextModel: string | null,
  efforts: readonly string[]
): ModelChangeResult {
  const next: RoutingDraft = { model: nextModel, effort: draft.effort };
  if (next.effort === null) return { draft: next, clearedEffort: null };
  if (efforts.includes(next.effort)) return { draft: next, clearedEffort: null };
  return {
    draft: { model: nextModel, effort: null },
    clearedEffort: draft.effort,
  };
}

// ---- 한 발화가 여러 명을 부를 때 (#1113) ------------------------------------
//
// 한 메시지가 부른 에이전트 수만큼 run이 생기고(`agent_mentions.rs`의 per-agent
// 루프), **`routing` 블록은 그 전부에 같은 값으로 적용된다**: 전송 표면이 받는
// 것은 메시지 한 건당 블록 하나이며(ADR-0134 D1, openapi `RunRoutingInput`은
// `additionalProperties: false`), 서버는 루프 안에서 그 하나를 각 에이전트에게
// 다시 푼다(`resolve_mention_routing(agent, send.routing)`).
//
// 그래서 이 파일이 다중에 대해 할 수 있는 정직한 말은 두 가지다.
//
//   1. 지금 각자에게 걸려 있는 값은 **각자 다르다**. 그것을 보여 주는 일은
//      상속 체인(`resolveInheritance`)을 부른 사람 수만큼 부르면 된다.
//   2. 이번 한 번만 바꾸는 값은 **모두에게 같이 간다**. 그러므로 고를 수 있는
//      값은 부른 모두가 받아 주는 값이어야 한다.
//
// 2번이 교집합인 이유는 취향이 아니라 실패 모드다. 모델 게이트는 에이전트마다
// 허용집합이 다르고(`allowed_agent_models` = {그 에이전트의 model} ∪ 워크스페이스
// 허용목록), 강도 게이트는 **그 에이전트에게 resolve된 모델**에 대해 판정한다.
// 한 명에게만 유효한 값을 실어 보내면 서버는 그 한 명에서 400을 답하고, 그 400은
// 전송 트랜잭션 전체를 되돌린다 — 두 명을 부른 메시지가 통째로 안 나간다.

/** 이 발화가 부른 에이전트 하나에 대해 화면이 아는 전부. */
export interface CalledAgentRouting {
  id: string;
  handle: string;
  displayName: string;
  /**
   * 지금 이 에이전트에 걸려 있는 값. 아직 못 읽었거나 읽기에 실패했으면 `null`
   * 이고, 그때 이 에이전트에 대해서는 아무것도 주장하지 않는다.
   */
  inheritance: RoutingInheritance | null;
  /** 이 에이전트의 allow-list. 받지 못했으면 `null`(= 비었다가 아니라 모른다). */
  allowedModels: readonly string[] | null;
}

/**
 * 부른 모두에게 실을 수 있는 모델 이름들.
 *
 * 후보를 모으는 층위는 단일 타깃의 [`modelOptions`]와 같다(각자에게 걸려 있는
 * 모델 → 로스터가 실제로 돌리는 모델 → 표의 나머지 → 받은 allow-list). 다른 것은
 * 마지막 한 줄뿐이다: **받은 allow-list마다 걸러 낸다.** 한 명에게만 허용된 이름을
 * 남겨 두면 그것을 고른 전송이 400으로 통째로 되돌아온다.
 *
 * 목록이 비는 것은 정상적인 답이다(워크스페이스 허용목록이 없으면 각 에이전트의
 * 허용집합은 자기 모델 하나뿐이라, 서로 다른 모델을 쓰는 둘의 교집합은 비어
 * 있다). 화면은 그때 상자를 잠그고 왜인지 말한다 — 없는 선택지를 그리지 않는다.
 */
export function sharedModelOptions(
  called: readonly CalledAgentRouting[],
  table: EffortTable | null,
  known: readonly string[] = []
): { models: string[]; allowedReceived: boolean } {
  const candidates: string[] = [];
  const push = (model: string | undefined | null) => {
    if (!model || candidates.includes(model)) return;
    candidates.push(model);
  };
  for (const agent of called) push(agent.inheritance?.model.value);
  for (const model of known) push(model);
  for (const entry of table?.entries ?? []) push(entry.model);
  for (const agent of called) for (const model of agent.allowedModels ?? []) push(model);

  const models = candidates.filter((model) =>
    called.every(
      (agent) => agent.allowedModels === null || agent.allowedModels.includes(model)
    )
  );
  return {
    models,
    allowedReceived: called.every((agent) => agent.allowedModels !== null),
  };
}

/**
 * 부른 모두가 받아 주는 추론 강도들.
 *
 * `modelOverride`가 있으면 모두가 그 모델로 도므로 기준은 그 하나이고, 없으면
 * 각자 자기 상속 모델로 도므로 기준은 그 모델들 전부다. 순서는 첫 기준 모델의
 * 표 순서를 따른다(서버가 준 오름차순).
 *
 * 상속값을 아직 모르는 에이전트가 하나라도 있으면 빈 목록이다: 모르는 상대까지
 * 받아 준다고 셈한 교집합은 교집합이 아니다.
 */
export function sharedEfforts(
  table: EffortTable | null,
  called: readonly CalledAgentRouting[],
  modelOverride: string | null
): string[] {
  if (table === null || called.length === 0) return [];
  const models =
    modelOverride !== null
      ? [modelOverride]
      : called.map((agent) => agent.inheritance?.model.value ?? null);
  if (models.some((model) => model === null)) return [];
  const sets = (models as string[]).map((model) => effortsForModel(table, model).efforts);
  const [first, ...rest] = sets;
  return first.filter((effort) => rest.every((set) => set.includes(effort)));
}

/** 문장 속 모델 이름. 정해진 모델이 없는 에이전트는 빈 이름 대신 「기본 모델」이라고 부른다(#8054). */
function modelNoun(model: string): string {
  return model.trim() === "" ? "기본 모델" : model;
}

/**
 * 자동 클리어 안내 문구. 무엇이 왜 비워졌는지, 사과 없이.
 *
 * 조사는 계산한다. 모델 핸들은 라틴 문자로 끝나고("hermes-fast는") 강도 라벨은
 * 한글로 끝나므로("최대를"), 둘을 한 문장에 넣으면서 "은(는)"으로 도망가면
 * 화면에 기계가 보인다(koreanParticle의 이식 사유와 같다).
 */
export function clearedEffortNotice(model: string, clearedEffort: string): string {
  const label = effortLabel(clearedEffort);
  return `${attachParticle(modelNoun(model), "topic")} 추론 강도 ${attachParticle(
    label,
    "object"
  )} 지원하지 않아 상속으로 되돌렸습니다.`;
}

/**
 * 여럿을 부른 글에서 모델을 상속으로 되돌렸을 때의 안내.
 *
 * 되돌린 이유가 모델 하나에 대한 사실이 아니다: 각자 자기 상속 모델로 돌아가면서
 * 방금까지 유효했던 강도가 그중 누군가에게는 유효하지 않게 된 것이다. 그 문장에
 * 모델 이름을 하나 골라 적으면, 화면은 서버가 하지 않은 판정을 말하게 된다.
 */
export function sharedClearedEffortNotice(clearedEffort: string): string {
  return `추론 강도 ${attachParticle(
    effortLabel(clearedEffort),
    "object"
  )} 부른 모두가 쓸 수 있는 것은 아니라 상속으로 되돌렸습니다.`;
}

// ---- 상속 옵션의 라벨 (D3 "상속 (실제값 병기)") ------------------------------

/**
 * 모델 피커의 상속 옵션 문구. 상속된 값이 어디서 왔는지까지 적는다.
 *
 * `surface`가 프로필 편집이면 상속의 상대는 에이전트 자신의 모델 하나뿐이고,
 * 컴포저면 프로필이 한 층 더 있다.
 */
export function inheritedModelLabel(inheritance: RoutingInheritance): string {
  return inheritance.model.source === "profile"
    ? `상속 (프로필: ${inheritance.model.value})`
    : agentModelInheritLabel(inheritance.model.value);
}

/**
 * 강도 피커의 상속 옵션 문구.
 *
 * 아무 층도 지정하지 않았을 때 표의 기본값을 적용값처럼 쓰지 않는다. 서버는
 * 그 경우 effort를 보내지 않고 프로바이더가 자기 기본값으로 처리하므로,
 * "지정 없음"이 실제값이고 표의 값은 괄호 안 참고다.
 */
export function inheritedEffortLabel(inheritance: RoutingInheritance): string {
  if (inheritance.effort.value !== null) {
    return `상속 (프로필: ${effortLabel(inheritance.effort.value)})`;
  }
  return agentEffortInheritLabel(inheritance.modelDefaultEffort);
}

/** 상대가 에이전트 자신의 모델인 상속 옵션. 정해진 모델이 없으면 값 조각을 뺀다(#8054). */
export function agentModelInheritLabel(agentModel: string): string {
  return agentModel.trim() === ""
    ? "상속 (에이전트 기본)"
    : `상속 (에이전트 기본: ${agentModel})`;
}

/**
 * 표를 못 받았으면 괄호 안 참고값도 없다. 그럴 때 "모델 기본 보통"을 적으면
 * 서버가 말한 적 없는 값을 화면이 지어내는 것이 된다.
 */
export function agentEffortInheritLabel(defaultEffort: string | null): string {
  return defaultEffort === null
    ? "상속 (지정 없음)"
    : `상속 (지정 없음, 모델 기본 ${effortLabel(defaultEffort)})`;
}

/** 프로필이 저장해 둔 모델이 현재 allow-list에서 제외됐다는 안내. */
export function ignoredModelNotice(ignored: string, fallback: string): string {
  return `프로필에 저장된 모델 ${ignored}은 현재 워크스페이스에서 허용되지 않아 ${
    fallback.trim() === "" ? "기본" : fallback
  } 모델로 적용됩니다.`;
}

/** 프로필이 저장해 둔 effort가 지금 모델에서 죽어 있다는 안내. */
export function ignoredEffortNotice(model: string, ignored: string): string {
  return `프로필에 저장된 추론 강도 ${attachParticle(
    effortLabel(ignored),
    "topic"
  )} ${modelNoun(model)}에서 쓸 수 없어 적용되지 않습니다.`;
}
