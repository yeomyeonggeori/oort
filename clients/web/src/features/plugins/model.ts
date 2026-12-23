import {
  ApiError,
  type MembershipRole,
  type PluginManifestTool,
  type PluginPolicyTool,
} from "@momo/core/lib/api";
import type { MessageService } from "@momo/core/i18n/types";
import { NetworkError, networkErrorMessage } from "@momo/core/lib/http";
import { pluginConnectionLabel } from "@momo/core/features/plugins/connectionState";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";

export type PluginAction =
  | { kind: "install"; pluginId: string; pluginName: string }
  | { kind: "uninstall"; pluginId: string; pluginName: string }
  | { kind: "grantScopes"; pluginId: string; pluginName: string; scopes: string[] }
  | { kind: "revokeScopes"; pluginId: string; pluginName: string; scopes: string[] };

export type PluginScopeChangeKind = "grant" | "revoke";

export type PluginScopeChangeOutcome = {
  scope: string;
  succeeded: boolean;
  error?: unknown;
};

export type PluginRoleState = "checking" | "known" | "unknown";

type VerticalBounds = Pick<DOMRect, "top" | "bottom">;

/**
 * A selected detail needs a handoff whenever its heading is outside the
 * settings scroll viewport. This is deliberately independent of the CSS grid:
 * a two-column detail can be clipped above the fold after the catalog scrolls.
 */
export function pluginMarketplaceNeedsDetailFocus(
  detail: VerticalBounds,
  viewport: VerticalBounds
): boolean {
  return detail.top < viewport.top || detail.top >= viewport.bottom;
}

export type PluginActionFocusTarget = Pick<HTMLButtonElement, "isConnected" | "focus">;
export type PluginScopeFocusTarget = PluginActionFocusTarget & {
  disabled?: boolean;
  getAttribute?: (name: string) => string | null;
  ownerDocument?: Pick<Document, "activeElement">;
};

/** Keeps the keyboard position on the action that produced a dismissed error. */
export function focusPluginActionAfterErrorDismissal(
  actionButton: PluginActionFocusTarget | null
): boolean {
  if (!actionButton?.isConnected) return false;
  actionButton.focus();
  return true;
}

/** A completed scope change replaces its own action with the complementary one. */
export function pluginScopeChangeFallbackKind(
  kind: PluginScopeChangeKind
): PluginScopeChangeKind {
  return kind === "grant" ? "revoke" : "grant";
}

/** Keeps focus in the detail controls when a completed scope change unmounts its opener. */
export function focusPluginScopeChangeFallback(
  actionButton: PluginScopeFocusTarget | null
): boolean {
  if (
    !actionButton?.isConnected ||
    actionButton.disabled === true ||
    actionButton.getAttribute?.("aria-disabled") === "true"
  ) {
    return false;
  }
  actionButton.focus();
  return actionButton.ownerDocument?.activeElement === actionButton as unknown as Element;
}

/**
 * A write in progress is observable, not unavailable. Keeping the button
 * enabled preserves the focused element through both success and failure;
 * callers reject duplicate clicks while this state is true.
 */
export function pluginActionButtonState({
  busy,
  offline,
  blocked = false,
}: {
  busy: boolean;
  offline: boolean;
  /** A sibling mutation is in progress, so this action must not replace it. */
  blocked?: boolean;
}): { disabled: boolean; ariaBusy: true | undefined } {
  return { disabled: offline || blocked, ariaBusy: busy || undefined };
}

export function isWorkspaceAdmin(role: MembershipRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

export function pluginRoleState({
  isPending,
  isError,
  role,
}: {
  isPending: boolean;
  isError: boolean;
  role: MembershipRole | undefined;
}): PluginRoleState {
  if (isPending) return "checking";
  if (isError || role === undefined) return "unknown";
  return "known";
}

export function riskLabel(risk: string): string {
  if (risk === "read") return "읽기";
  if (risk === "write") return "쓰기";
  if (risk === "admin") return "관리자";
  return "정보 없음";
}

export function approvalLabel(tier: string | undefined): string | null {
  if (tier === "read_only") return "읽기 전용";
  if (tier === "workspace_write") return "워크스페이스 쓰기";
  if (tier === "network_write") return "네트워크 쓰기";
  return null;
}

/** Turns a manifest identifier into a short sentence; the exact id is separate metadata. */
export function scopeSentence(scope: string): string {
  const [resource, action] = scope.split(":", 2);
  if (!resource || !action) return "사용 권한";
  const name = resource.replaceAll("_", " ");
  if (action === "read") return `${name} 읽기 권한`;
  if (action === "write") return `${name} 쓰기 권한`;
  if (action === "admin") return `${name} 관리 권한`;
  if (action === "comment") return `${name} 댓글 권한`;
  const managed = action.match(/^manage_(.+)_permissions$/);
  if (managed) return `${name} ${managed[1].replaceAll("_", " ")} 관리 권한`;
  return `${name} ${action.replaceAll("_", " ")} 권한`;
}

/**
 * Compact summaries do not have the dialog's separate monospace id row.
 * Preserve malformed or delimiter-free identifiers there so two unknown
 * scopes never collapse into the same unreportable "사용 권한" label.
 */
export function identifiableScopeSentence(scope: string): string {
  const sentence = scopeSentence(scope);
  return sentence === "사용 권한" ? `${sentence} (${scope})` : sentence;
}

/** Manifest order is product order: it is the order the publisher declared. */
export function declaredPluginScopes(tools: readonly PluginManifestTool[]): string[] {
  return [...new Set(tools.flatMap((tool) => tool.scopes))];
}

/**
 * The catalog only projects tools that the calling member can actually use.
 * Joining those tool names back to manifest scope declarations gives the UI a
 * scope-level view without inventing a new read endpoint.
 */
export function activePluginScopes(
  tools: readonly PluginManifestTool[],
  policyTools: readonly PluginPolicyTool[]
): string[] {
  const activeToolNames = new Set(policyTools.map((tool) => tool.name));
  return declaredPluginScopes(tools).filter((scope) => tools.some(
    (tool) => activeToolNames.has(tool.name) && tool.scopes.includes(scope)
  ));
}

export function remainingPluginScopes(
  declaredScopes: readonly string[],
  activeScopes: readonly string[]
): string[] {
  const active = new Set(activeScopes);
  return declaredScopes.filter((scope) => !active.has(scope));
}

/**
 * A scope POST has exactly one construction path: an open consent surface
 * must have been explicitly confirmed, and its selection is intersected with
 * the manifest before it can become a mutation action.
 */
export function pluginConsentScopeAction({
  kind,
  pluginId,
  pluginName,
  declaredScopes,
  selectedScopes,
  confirmed,
}: {
  kind: PluginScopeChangeKind;
  pluginId: string;
  pluginName: string;
  declaredScopes: readonly string[];
  selectedScopes: readonly string[];
  confirmed: boolean;
}): Extract<PluginAction, { kind: "grantScopes" | "revokeScopes" }> | null {
  if (!confirmed) return null;
  const selected = new Set(selectedScopes);
  const scopes = declaredScopes.filter((scope) => selected.has(scope));
  if (scopes.length === 0) return null;
  return kind === "grant"
    ? { kind: "grantScopes", pluginId, pluginName, scopes }
    : { kind: "revokeScopes", pluginId, pluginName, scopes };
}

/**
 * The server accepts one scope per request. Continue after a failure so the
 * receipt names every confirmed server response instead of collapsing a
 * partial result into a misleading all-or-nothing state.
 */
export async function settlePluginScopeChanges(
  scopes: readonly string[],
  changeScope: (scope: string) => Promise<unknown>
): Promise<PluginScopeChangeOutcome[]> {
  const outcomes: PluginScopeChangeOutcome[] = [];
  for (const scope of new Set(scopes)) {
    try {
      await changeScope(scope);
      outcomes.push({ scope, succeeded: true });
    } catch (error) {
      outcomes.push({ scope, succeeded: false, error });
    }
  }
  return outcomes;
}

export type PluginScopeConsentFailure = {
  /** The one sentence that names what failed. Always the banner's message. */
  error: string;
  /** One entry per distinct cause, and empty when a single cause fits `error`. */
  causes: string[];
};

export type PluginScopeConsentCompletion =
  | { dismissDialog: true }
  | ({ dismissDialog: false } & PluginScopeConsentFailure);

/**
 * A scope POST settles independently, so a transport success can still contain
 * only failures. Keep that selection in the dialog when every request failed:
 * retrying the same checked scopes is the next useful action. Report every
 * distinct actionable cause: a mixed 403/404 batch must not sound as if all
 * requests failed for the first scope's reason.
 *
 * Both shapes group BY CAUSE, one cause once, with the scopes it hit listed
 * under it. The per-scope shape this replaced repeated a whole sentence of
 * remedy for every scope, so a four-scope failure ran 281px inside a 272px
 * scrollbox at 760x480 and lost its bottom padding (MOMO-642 5). Grouping is
 * also what the reader needs: the cause is the thing they can act on, and the
 * scopes are the set it applies to.
 *
 * What each shape returns is now the shape itself, not typography (MOMO-676
 * M-4). One cause is one sentence and stays prose; several causes are a LIST
 * and are handed over as one, for the banner to render as `ul`/`li`. The
 * previous version composed `"• " + sentence` and joined with `\n`, which gave
 * the reader a bullet drawn in text with no hanging indent and gave a screen
 * reader one long sentence inside a `role="alert"`. This function does not
 * decide how a list looks; it decides that there is one.
 */
export function pluginScopeConsentCompletion(
  formatMessage: MessageService["formatMessage"],
  outcomes: readonly PluginScopeChangeOutcome[]
): PluginScopeConsentCompletion {
  const failed = outcomes.filter((outcome) => !outcome.succeeded);
  if (outcomes.length > 0 && failed.length === outcomes.length) {
    const causes = [...new Set(failed.map((outcome) =>
      pluginActionErrorMessage(formatMessage, outcome.error)
    ))];
    const affectedBy = (cause: string) => failed
      .filter((outcome) => pluginActionErrorMessage(formatMessage, outcome.error) === cause)
      .map((outcome) => `${scopeSentence(outcome.scope)} (${outcome.scope})`)
      .join(", ");
    // A list of one is not a list: a lone bullet under a headline is a marker
    // pointing at nothing. The single-cause report stays one paragraph.
    if (causes.length === 1) {
      return {
        dismissDialog: false,
        error: `선택한 권한을 변경하지 못했어요. 원인: ${causes[0]} 영향받은 권한: ${affectedBy(causes[0])}`,
        causes: [],
      };
    }
    return {
      dismissDialog: false,
      error: `선택한 권한을 변경하지 못했어요. 원인 ${causes.length}가지를 확인하세요.`,
      causes: causes.map((cause) => `${cause} 영향받은 권한: ${affectedBy(cause)}`),
    };
  }
  return { dismissDialog: true };
}

export function pluginScopeChangeMessage(
  kind: PluginScopeChangeKind,
  outcomes: readonly PluginScopeChangeOutcome[]
): string {
  const completed = outcomes.filter((outcome) => outcome.succeeded);
  const failed = outcomes.filter((outcome) => !outcome.succeeded);
  const verb = kind === "grant" ? "허용" : "회수";
  const completedNames = completed.map((outcome) => scopeSentence(outcome.scope)).join(", ");
  if (failed.length === 0) {
    return `선택한 ${completed.length}개 권한을 ${verb}했어요: ${completedNames}`;
  }
  if (completed.length === 0) {
    return `선택한 권한을 ${verb}하지 못했어요. 현재 권한을 다시 확인하세요.`;
  }
  return `${completed.length}개 권한을 ${verb}했어요: ${completedNames}. ${failed.length}개는 변경하지 못했어요: ${failed.map((outcome) => scopeSentence(outcome.scope)).join(", ")}`;
}

export function pluginScopeChangeTone(
  outcomes: readonly PluginScopeChangeOutcome[]
): "error" | "neutral" {
  return outcomes.some((outcome) => !outcome.succeeded) ? "error" : "neutral";
}

export function toolsForPluginScope(
  tools: readonly PluginManifestTool[],
  scope: string
): PluginManifestTool[] {
  return tools.filter((tool) => tool.scopes.includes(scope));
}

/**
 * 목록 한 줄이 말하는 「내가 허용한 도구」. 위험도는 상세의 도구 줄이 칩으로 말한다.
 * 목록에서 위험도를 또 말하면 같은 사실이 두 곳에서 다른 모양이 된다.
 */
export function callerPolicySummary(
  tools: readonly { risk: string }[] | undefined
): string {
  if (!tools?.length) return "허용한 도구 없음";
  return `허용한 도구 ${tools.length}개`;
}

/**
 * 목록 줄과 상세 머리의 연결 상태 칩. 네 칸 가운데 이 티켓이 재는 1·2칸과 「허용함」 읽기를
 * 코어의 한 함수(`pluginConnectionLabel`)에서 가져온다. 화면이 「설치됐나」와 「허용했나」를
 * 따로 계산하지 않는다.
 */
export function pluginConnectionChipLabel(
  plugin: { installed: boolean; enabled: boolean },
  allowedToolCount: number
): string {
  return pluginConnectionLabel({ ...plugin, allowedToolCount });
}

/** 설치할 사람이 하나도 없을 때의 문장. 이 문장은 그대로 화면에 선다(이슈 #3943 수용기준). */
export const NO_INSTALLER_SENTENCE =
  "이 워크스페이스에 앱을 설치할 사람이 없어요. 소유자 계정을 확인해 주세요.";

/**
 * 「설치할 수 있는 사람」: 서버 멤버 목록에서 활성 상태의 **사람** 관리자(owner·admin).
 * 에이전트는 설치 버튼을 누를 수 없으니 부탁할 대상이 아니다. 같은 이름이 둘이면 핸들을 붙여
 * 구별한다.
 */
export function administratorNames(
  members: readonly {
    displayName: string;
    handle: string;
    kind?: "human" | "agent";
    role?: MembershipRole;
    status: string;
  }[]
): string[] {
  const admins = members.filter(
    (member) => member.status === "active" && member.kind !== "agent" && isWorkspaceAdmin(member.role)
  );
  const plain = admins.map((member) => member.displayName.trim() || `@${member.handle}`);
  return admins.map((member, index) =>
    plain.filter((name) => name === plain[index]).length > 1
      ? `${plain[index]} (@${member.handle})`
      : plain[index]
  );
}

/**
 * 설치 권한이 없는 사람에게 말하는 안내. 관리자가 있으면 「○○님(관리자)에게 설치를 요청하세요」,
 * 활성 관리자가 하나도 없으면 부탁할 사람이 없다고 사실대로 말한다(`NO_INSTALLER_SENTENCE`).
 */
export function nonAdminInstallGuidance(names: readonly string[]): string {
  if (names.length === 0) return NO_INSTALLER_SENTENCE;
  const shown = names.slice(0, 2).map((name) => `${name}님`).join(", ");
  const people = names.length > 2 ? `${shown} 외 ${names.length - 2}명` : shown;
  return `${people}(관리자)에게 설치를 요청하세요.`;
}

export function pluginActionErrorMessage(
  formatMessage: MessageService["formatMessage"],
  error: unknown
): string {
  if (error instanceof NetworkError) return networkErrorMessage(formatMessage, error);
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400:
        return "앱이 선언하지 않은 권한은 변경할 수 없어요. 앱 정보를 다시 불러온 뒤 다시 시도하세요.";
      case 403:
        return "이 앱은 워크스페이스 정책이나 내 역할상 변경할 수 없어요. 관리자에게 정책과 권한을 확인하세요.";
      case 404:
        return "앱 또는 내 권한을 찾지 못했어요. 앱 목록을 다시 불러온 뒤 다시 시도하세요.";
      case 409:
        return "이 앱이 설치되어 활성화된 상태가 아니에요. 앱 목록을 다시 불러온 뒤 다시 시도하세요.";
      default:
        return "앱 변경을 완료하지 못했어요. 잠시 뒤에 다시 시도하세요.";
    }
  }
  return "앱 변경을 완료하지 못했어요. 잠시 뒤에 다시 시도하세요.";
}

/** An error stays with the plugin whose mutation produced it, even after the
 * person selects another catalog row. Showing GitHub's failure under Linear's
 * actions would make a failed change look like a problem with the wrong app. */
export function actionErrorForPlugin(
  formatMessage: MessageService["formatMessage"],
  action: PluginAction | undefined,
  selectedPluginId: string,
  error: unknown
): string | null {
  if (!action || action.pluginId !== selectedPluginId) return null;
  return pluginActionErrorMessage(formatMessage, error);
}

export function pluginDetailErrorMessage(
  formatMessage: MessageService["formatMessage"],
  error: unknown
): string {
  if (error instanceof NetworkError) return networkErrorMessage(formatMessage, error);
  if (error instanceof ApiError) {
    if (error.status === 403) {
      return "이 앱의 상세 정보를 볼 권한이 없어요. 워크스페이스 관리자에게 권한을 확인하세요.";
    }
    if (error.status === 404) {
      return "이 앱을 찾지 못했어요. 앱 목록을 다시 불러온 뒤 다시 선택하세요.";
    }
  }
  return "앱 상세 정보를 읽지 못했어요. 잠시 뒤에 다시 시도하세요.";
}

export function pluginActionConfirmation(action: Extract<PluginAction, {
  kind: "uninstall";
}>): { title: string; description: string; confirmLabel: string } {
  return {
    title: `${action.pluginName} 설치를 해제할까요?`,
    description: `${action.pluginName} 앱의 모든 멤버 권한이 함께 회수돼요.`,
    confirmLabel: "설치 해제",
  };
}

// ---- 읽기 전용 카탈로그 (#3860, ADR-0113 증보 P-U1) ---------------------------------
//
// 서버가 설치·권한 경로를 싣지 않는 동안(`pluginInstall`) 「앱」 화면은 읽기만 한다. 아래는
// 그 화면이 말하는 문장들이다. 문장은 사실만 옮긴다: 매니페스트와 서버 답에 있는 것만
// 쓰고, 서버가 아직 하지 않는 일(에이전트가 이 앱을 실제로 부른다는 약속)은 말하지 않는다.
// 설치 화면이 열리면 같은 문장이 그대로 맞아야 한다. 토큰이 어디에 있는지는 이 카탈로그가 아니라
// 허용 동의 창이 ADR-0113 D1-A를 근거로 말한다(`PLUGIN_CONSENT_CUSTODY_LINES`).

/**
 * 이름의 머리글자로는 서로 같아지는 공식 앱의 타일 글자(#3949). 「GitHub」와 「Gmail」은 둘 다 「G」였다.
 * 두 글자를 서로 다르게 고정한다. 서버가 `iconText`를 주면 그것이 이긴다(아래 `given`). 이 표를 바꾸면
 * 폰의 같은 표(`phoneApps.ts`)도 바꾼다: 시험이 둘을 맞춘다.
 */
const OFFICIAL_APP_ICON_TEXT: Readonly<Record<string, string>> = {
  "com.momo.plugins.github": "GH",
  "com.momo.plugins.gmail": "Gm",
};

/**
 * 서버가 주는 `iconText`가 없을 때 쓰는 타일 글자: 공식 앱 표, 없으면 이름의 머리글자 둘까지
 * ("Google Drive"는 "GD"). `pluginId`를 넘기는 쪽만 표를 쓴다.
 */
export function pluginIconText(
  plugin: { name: string; iconText?: string; pluginId?: string }
): string {
  const given = plugin.iconText?.trim();
  if (given) return given;
  const official = plugin.pluginId ? OFFICIAL_APP_ICON_TEXT[plugin.pluginId.toLowerCase()] : undefined;
  if (official) return official;
  const initials = plugin.name
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "")
    .slice(0, 2)
    .map((word) => [...word][0]?.toLocaleUpperCase() ?? "")
    .join("");
  return initials === "" ? "?" : initials;
}

/**
 * 공식 앱의 한 줄 소개. 서버가 주는 `description`은 영어 매니페스트 문구
 * ("Official GitHub hosted MCP integration")라서 한국어 목록에 그대로 서면 읽는 사람이
 * 영어와 내부 약어를 먼저 만난다. 이 표는 **서비스가 무엇인지**만 말하고 oort가 그것으로
 * 무엇을 하는지는 말하지 않는다(그건 아래 「할 수 있는 일」이 매니페스트에서 읽는다).
 * 그래서 도구가 늘어도 이 문장은 틀리지 않는다. 표에 없는 앱은 서버 문구로 돌아간다.
 */
const OFFICIAL_APP_SUBTITLE: Readonly<Record<string, string>> = {
  "com.momo.plugins.github": "코드 저장소와 이슈",
  "com.momo.plugins.notion": "문서와 페이지",
  "com.momo.plugins.linear": "이슈와 작업 추적",
  "com.momo.plugins.drive": "공유 드라이브의 파일",
  // migration 142 (#3944): the three Google apps (the full app screen is U-S1, #3949).
  "com.momo.plugins.gmail": "메일 읽기와 초안",
  "com.momo.plugins.google-calendar": "일정과 초대",
  "com.momo.plugins.google-drive": "내 드라이브의 파일",
};

export function pluginSubtitle(plugin: { pluginId: string; description: string }): string {
  return OFFICIAL_APP_SUBTITLE[plugin.pluginId.toLowerCase()] ?? plugin.description;
}

/**
 * 목록을 걸러 보는 컨트롤(검색, 보기)이 서는 최소 개수. 공식 앱은 한눈에 읽혀서 걸러 볼 것이 없고,
 * 컨트롤이 있으면 오히려 이 목록이 더 큰 마켓인 것처럼 말한다. v1 공식 카탈로그는 아홉 앱
 * (ADR-0113 증보 2 E2: Google 셋, 팀 공유 드라이브, GitHub, Atlassian, Slack, Notion, Linear)이라
 * 아홉까지는 컨트롤 없이 둔다. 아홉을 넘으면(커뮤니티 앱이 들어오는 날) 컨트롤이 돌아온다.
 * 값은 여섯이었다가 시드가 일곱이 된 #3949에서 올렸다: 목록 칼럼 안에서 스크롤 한두 번이면 읽히고,
 * 「설치됨」·「내 권한」 보기는 줄마다 달린 연결 상태 칩이 이미 말한다.
 */
export const PLUGIN_CONTROLS_MAX_GLANCEABLE = 9;

export function pluginControlsVisible(catalogSize: number): boolean {
  return catalogSize > PLUGIN_CONTROLS_MAX_GLANCEABLE;
}

/** 서버가 허용한 라이선스 표기(`ALLOWED_SPDX`) 가운데 SPDX가 아닌 하나는 읽을 수 있는 이름으로 보인다. */
const LICENSE_LABEL: Readonly<Record<string, string>> = {
  "LicenseRef-Linear-Hosted-Service": "Linear 호스팅 서비스 약관",
};

export function pluginLicenseLabel(spdx: string): string {
  return LICENSE_LABEL[spdx] ?? spdx;
}

/** 이 워크스페이스에서의 설치 상태. 사람의 권한(`myGrantSentence`)과 따로 말한다. */
export function workspaceInstallSentence({
  installed,
  enabled,
}: {
  installed: boolean;
  enabled: boolean;
}): string {
  if (!installed) return "설치하지 않았어요";
  // 목록 칩(「워크스페이스 비활성」)과 같은 말이고, 설치가 열리면 돌아오는 「다시 활성화」 단추와도 짝이다.
  return enabled ? "설치돼 있어요" : "설치했지만 비활성이에요";
}

/**
 * 내가 허용한 권한. 서버의 실효 정책(`toolPolicy`)이 말하는 것만 옮긴다. 설치가 아니라 정책에서
 * 읽으므로 설치돼 있어도 비어 있을 수 있다.
 *
 * **비활성인 설치는 따로 말한다.** 서버의 정책 질의는 grant를 설치가 켜져 있을 때만 센다
 * (`POLICY_SQL`: `wpi.enabled AND wpi.revoked_at IS NULL`). 그래서 꺼진 앱에서 비어 있는 정책은
 * 「허용한 적 없다」가 아니라 「지금 적용되는 것이 없다」다. 앞의 말은 이 화면이 모르는 사실이다.
 * 괄호 안은 「허용한 도구」로 쓴다: 「할 수 있는 일」 위의 「이 앱의 도구는 N개」(선언된 수)와
 * 같은 낱말이 다른 수를 가리키면 둘이 어긋나는 날 한쪽이 거짓으로 읽힌다.
 */
export function myGrantSentence(
  activeScopes: readonly string[],
  toolCount: number,
  plugin: { installed: boolean; enabled: boolean } = { installed: true, enabled: true }
): string {
  if (activeScopes.length === 0 && toolCount === 0) {
    return plugin.installed && !plugin.enabled
      ? "비활성인 동안은 적용되는 권한이 없어요"
      : "허용한 권한이 없어요";
  }
  if (activeScopes.length === 0) return `허용한 도구 ${toolCount}개`;
  return `${activeScopes.map(identifiableScopeSentence).join(", ")} (허용한 도구 ${toolCount}개)`;
}

/** 매니페스트의 도구를 한 줄로: 몇 개이고 어떤 종류인가. 도구가 없으면 줄 자체가 없다. */
export function pluginToolsSummary(tools: readonly { risk?: string }[]): string | null {
  if (tools.length === 0) return null;
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const label = riskLabel(tool.risk ?? "");
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  if (counts.size === 1 && counts.has(riskLabel("read"))) {
    return `이 앱의 도구는 ${tools.length}개이고, 모두 읽기 도구예요.`;
  }
  const parts = [...counts].map(([label, count]) => `${label} ${count}개`);
  return `이 앱의 도구는 ${tools.length}개예요: ${parts.join(", ")}.`;
}

/**
 * 허용 동의 창의 두 줄 (이슈 #3943, ADR-0113 D1-A·증보 2 E1). 내 허용은 oort에 토큰을 맡기는 일이
 * 아니다: 앱의 로그인 토큰은 도구를 돌리는 실행 장소에만 있고 oort는 「누가 무엇을 허용했나」
 * 기록만 가진다. 로그인은 허용할 때가 아니라 그 실행 장소에서 처음 쓸 때 한다.
 *
 * **oort 서버가 직접 연결을 들고 있는 앱(`hosted`, 팀 공유 드라이브)에는 두 줄 모두 맞지 않아서
 * 말하지 않는다.** 그 앱의 연결 문장은 앱 화면 v2(#3949)가 가진다.
 */
export const PLUGIN_CONSENT_CUSTODY_LINES = [
  "토큰은 oort에 없어요",
  "처음 쓸 때 실행 장소에서 로그인해요",
] as const;

export function pluginConsentCustodyLines(plugin: { hosted?: boolean }): readonly string[] {
  return plugin.hosted === true ? [] : PLUGIN_CONSENT_CUSTODY_LINES;
}

// ---- 앱 화면 v2 (#3949, ADR-0113 증보 2 E1·E2·E4) -----------------------------------------

/** 매니페스트 `momo.preview`가 참인 앱의 칩. 공급자가 아직 미리보기로 내놓은 앱이라는 사실이다. */
export const PLUGIN_PREVIEW_CHIP = "미리보기";

/**
 * 미리보기 앱이 선택됐을 때 상세에 서는 한 줄. 약관의 구체(누가 쓸 수 있나)는 이 화면이 모르는 사실이라
 * 말하지 않고, 아는 것만 말한다: 공급자가 정식으로 내놓기 전이고, 그래서 제한이 있을 수 있다.
 */
export const PLUGIN_PREVIEW_NOTE =
  "만든 회사가 아직 정식으로 내놓지 않은 앱이에요. 정식 공지 전에는 쓸 수 있는 사람이 제한될 수 있어요.";

export const DRIVE_TEAM_PLUGIN_ID = "com.momo.plugins.drive";
export const DRIVE_MINE_PLUGIN_ID = "com.momo.plugins.google-drive";

export type PluginRouteChip = { label: string; tone: "muted" | "warn" };

/**
 * 두 Drive 앱을 가르는 칩 (E2). 이름이 비슷한 두 앱은 **누가 읽는가**가 다르다: 팀 공유 드라이브는 oort
 * 서버가 서비스 계정으로 읽고(경로 C), 내 드라이브는 내 에이전트가 내 로그인으로 읽는다(경로 A). 둘은
 * 서로를 대신하지 못해서 칩이 이름보다 먼저 구별을 말한다. 그 밖의 앱은 칩이 없다(`null`).
 *
 * **팀 공유 드라이브의 칩은 서버가 그 경로를 싣고 있을 때만 선다**(`pluginDriveTeam`). 경로가 없거나
 * 서비스 계정이 비어 있으면 「팀 전체 · oort가 읽어요」는 거짓이므로 칩을 숨기고, 그 자리에 무엇을
 * 해야 하는지 말한다.
 */
export function pluginRouteChip(pluginId: string): PluginRouteChip | null {
  const id = pluginId.toLowerCase();
  if (id === DRIVE_MINE_PLUGIN_ID) {
    return { label: "내 드라이브 · 내 에이전트가 읽어요", tone: "muted" };
  }
  if (id === DRIVE_TEAM_PLUGIN_ID) {
    return isSurfaceProvided("pluginDriveTeam")
      ? { label: "팀 전체 · oort가 읽어요", tone: "muted" }
      : { label: "관리자 설정이 필요해요", tone: "warn" };
  }
  return null;
}

/**
 * 이 앱은 관리자의 설정이 먼저다(팀 공유 드라이브가 서버 경로를 못 가졌을 때). 칩이 「관리자 설정이
 * 필요해요」라고 말하는 앱 곁에 **설치** 단추가 서 있으면 한 화면이 두 말을 한다. 이 판정은 설치 단추만
 * 접는 데 쓴다(이미 설치된 앱의 허용·회수·해제는 접지 않는다).
 */
export function pluginNeedsAdminSetup(pluginId: string): boolean {
  return pluginId.toLowerCase() === DRIVE_TEAM_PLUGIN_ID && !isSurfaceProvided("pluginDriveTeam");
}

export const PLUGIN_ADMIN_SETUP_NOTE = "관리자가 서버 설정을 끝내면 설치할 수 있어요.";

/**
 * 내 맥에서 앱을 쓰는 길(M-S1, #3957)이 서 있는가. 서지 않은 동안 「기기가 막아요」는 아직 아무것도
 * 막지 않는 기기를 두고 하는 말이라 하지 않는다. #3957이 머지되면 이 값만 뒤집는다.
 */
export const PLUGIN_MAC_APP_USE_READY = false;

export type PluginRunPlace = { place: string; enforcement: string };

/**
 * 실행 장소 줄 (E1·E3): 앱은 요청한 사람 본인의 에이전트가 쓰고, **oort가 얼마나 막을 수 있는지가
 * 곳마다 다르다.** 강제 수준을 숨기면 그록봇에서도 oort가 막아 주는 것처럼 읽히므로 세 줄을 다 말한다.
 * 연결을 oort 서버가 들고 있는 앱(`hosted`, 팀 공유 드라이브)은 실행 장소가 하나(oort 서버)라서 이
 * 세 줄이 맞지 않는다 — 그 앱의 연결은 칩이 말한다.
 */
export function pluginRunPlaces(
  plugin: { hosted?: boolean },
  macReady: boolean = PLUGIN_MAC_APP_USE_READY
): readonly PluginRunPlace[] {
  if (plugin.hosted === true) return [];
  return [
    {
      place: "내 맥",
      enforcement: macReady
        ? "기기가 막아요"
        : "내 맥에서 앱 쓰기는 준비 중이에요",
    },
    { place: "Hermes 시험", enforcement: "나만 써요" },
    {
      place: "그록봇",
      enforcement: "앱 권한은 그록봇이 관리해요. oort는 허용 기록만 남겨요",
    },
  ];
}

export const PLUGIN_READONLY_COPY = {
  tools: {
    heading: "할 수 있는 일",
    none: "서버가 표시할 도구 정보를 보내지 않았어요.",
    // 허용의 방향은 사람이 앱에 맡기는 쪽이다(설치가 열리면 돌아오는 「내 사용 허용」·「내 권한 회수」 단추와 같다).
    // 「내게 허용됨」은 거꾸로 읽혀서 쓰지 않는다.
    allowed: "내가 허용함",
  },
  egress: {
    heading: "연결하는 곳",
    // 괄호 바로 뒤에 조사를 두지 않는다: `)` 뒤는 keep-all에서도 줄바꿈이 허용돼 900px에서 「이」가
    // 줄 머리에 홀로 남았다(독립 design-review #3860 M1). 조사 고아는 `latin_particle`이 못 잡는다.
    lead: "이 앱을 쓰면 아래 주소로 요청이 나가요. 에이전트가 도구에 넘긴 검색어 같은 내용은 그 요청에 담기고, 돌아온 내용은 에이전트가 읽어요.",
    none: "이 앱이 연결하는 주소를 서버가 알려 주지 않았어요.",
  },
  publisher: {
    // 이용약관·개인정보 링크는 매니페스트가 줄 때만 선다. 네 앱 모두 주지 않는 오늘 「약관」을 제목에 두면 거짓이다.
    heading: "배포자 정보",
  },
  status: {
    workspace: "이 워크스페이스",
    mine: "내 권한",
  },
  runPlaces: {
    heading: "실행하는 곳",
    // 「요청한 사람 본인」은 E1의 규칙이다(남의 grant, 남의 실행 장소, 팀 공용 실행기는 쓰지 않는다).
    lead: "앱은 요청한 사람 본인의 에이전트가 써요. 어디서 쓰느냐에 따라 oort가 막을 수 있는 정도가 달라요.",
  },
  empty: {
    // 서버에 앱이 하나도 없을 때. 「아직」은 시간의 말이라 걸러서 빈 경우에는 쓰지 않는다.
    headline: "보여 줄 앱이 아직 없어요.",
    noneRegistered: "서버에 등록된 공식 앱이 생기면 여기에 나타나요.",
    // 앱은 있는데 검색·보기가 다 걸러 낸 경우(목록이 아홉을 넘어 컨트롤이 설 때만 생긴다).
    filteredHeadline: "맞는 앱이 없어요.",
    filtered: "검색어나 보기를 바꿔 다른 앱을 확인하세요.",
  },
} as const;
