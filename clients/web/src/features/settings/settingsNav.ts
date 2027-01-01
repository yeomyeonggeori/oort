// =============================================================================
// 설정 전면 페이지의 목차 (#1867 → #3578 S1).
//
// 13행, 세 그룹. 그룹은 권한이 아니라 **범위**다: 개인(나와 이 기기), 워크스페이스
// (이 워크스페이스 전체), 앱·연결(이 앱과 바깥으로 가는 문). 각 운영 패널의 403은
// 섹션이 서버에 물어 답한다. 범위는 페이지 머리의 `ScopeChip`이 사람에게 말한다.
//
// 합친 페이지는 옛 id를 **별칭**으로 받는다(`LEGACY_SECTION_ALIAS`). 옛 딥링크
// (`?section=account` 같은 서버 안내·팔레트·결과 카드가 건네는 주소)는 계속 닿아야 한다.
// 판정은 `resolveSettingsSection` 한 곳이다: 별칭을 푸는 쪽이 둘로 갈리면 그중
// 하나가 먼저 낡는다(design-review #2540 R2 M-R2-1과 같은 교훈).
// =============================================================================

import { isSurfaceProvided, type SurfaceId } from "@momo/core/features/capabilities/serverSurfaces";
import { aiExternalRowFromSettings, aiHubSection } from "@momo/core/features/ai/aiHubModel";
import { isDesktop } from "@/lib/tauri";
import type { MessageArgs, MessageKey, MessageService } from "@momo/core/i18n";
import { RELEASE_NOTES_SETTINGS_PAGE } from "@momo/core/features/releaseNotes/model";
import { MEMORY_SETTINGS_PATH } from "@/features/memory/memorySettingsNavigation";

export type SettingsSectionId =
  | "profile"
  | "appearance"
  | "notifications"
  | "shortcuts"
  | "devices"
  | "aiConsent"
  | "security"
  | "myReports"
  | "blockedPeople"
  | "workspace"
  | "members"
  | "memory"
  | "usage"
  | "code"
  | "updates"
  | "releaseNotes"
  | "devTools"
  | "aiHub";

export type SettingsGroupId = "personal" | "workspace" | "app";

/** 페이지 머리 칩이 말하는 범위. 사전 키는 `SCOPE_LABEL_KEYS`에 있다. */
export type SettingsScope =
  | "workspace-member"
  | "device"
  | "account-device"
  | "account"
  | "workspace"
  | "workspace-mixed"
  | "workspace-readable";

/** 인자 없이 읽는 사전 키(`MessageArgs`가 빈 모양인 것). 섹션 이름처럼 값이 안 들어가는 문구가 쓴다. */
export type PlainMessageKey = {
  [K in MessageKey]: MessageArgs[K] extends Record<string, never> ? K : never;
}[MessageKey];

export const SCOPE_LABEL_KEYS: Record<SettingsScope, PlainMessageKey> = {
  "workspace-member": "settings.navD.scopeWorkspaceMember",
  device: "settings.navD.scopeDevice",
  "account-device": "settings.navD.scopeAccountDevice",
  account: "settings.navD.scopeAccount",
  workspace: "settings.navD.scopeWorkspace",
  "workspace-mixed": "settings.navD.scopeWorkspaceMixed",
  "workspace-readable": "settings.navD.scopeWorkspaceReadable",
};

export function settingsScopeLabel(
  scope: SettingsScope,
  messages: Pick<MessageService, "formatMessage">
): string {
  return messages.formatMessage(SCOPE_LABEL_KEYS[scope]);
}

export const SETTINGS_GROUP_KEYS: Record<SettingsGroupId, PlainMessageKey> = {
  personal: "settings.navD.groupPersonal",
  workspace: "settings.navD.groupWorkspace",
  app: "settings.navD.groupApp",
};

export function settingsGroupLabel(
  group: SettingsGroupId,
  messages: Pick<MessageService, "formatMessage">
): string {
  return messages.formatMessage(SETTINGS_GROUP_KEYS[group]);
}

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  /** 화면에 서는 이름. 사전으로 옮긴 섹션은 이 칸이 없고 `labelKey`가 말한다(`settingsSectionLabel`). */
  label?: string;
  /** 사전 키(#4937). 있으면 언어에 맞춰 읽는다. 새 섹션은 직접 문구 대신 이것을 쓴다(직접 문구 장부). */
  labelKey?: PlainMessageKey;
  group: SettingsGroupId;
  /** 페이지 머리 칩. 링크 행(`link`)은 칩이 없다. */
  scope?: SettingsScope;
  /**
   * `false` 면 칩을 눈에는 그리지 않고 낭독(sr-only)으로만 말한다. 프로필의 「이 워크스페이스에서
   * 보여요」는 화면에서 군더더기라(owner 0.1.32 실기, #4109) 눈에서 뺐고, 보조기술 사용자에게는
   * 범위가 계속 읽힌다. 값(`scope`)은 그대로 있어 「모든 행은 범위를 가진다」 계약이 유지된다.
   */
  scopeVisible?: boolean;
  /**
   * 설정 안의 화면이 아니라 다른 화면으로 가는 행. 목차에서는 행으로 서되 눌러도
   * 설정 페이지가 바뀌지 않는다(끝 아이콘이 그 사실을 말한다).
   */
  link?: "ai-hub" | "memory-settings";
  /** Only in the desktop shell: a browser tab has no app bundle to update. */
  desktopOnly?: boolean;
  /** Hide the nav row unless this server surface is provided (#2166). */
  surface?: SurfaceId;
  /**
   * In the desktop shell the row stands whatever `surface` says (#2778 planner
   * decision; kept by S4 #3578): 「실행 호스트」 is the workspace's registry of hosts
   * and its default resume policy. Registering THIS Mac moved to 「기기」 (personal),
   * which is always on the desktop, so the row no longer hides a first door; it
   * stays so that a desktop member can still read the registry before any host is online.
   */
  desktopAlways?: boolean;
  /** 신고를 받는 서버에서만 선다(ADR-0241 D11). 옛 서버면 신고하는 메뉴도, 이 줄도 없다. */
  reporting?: boolean;
  /** 차단이 있는 서버에서만 선다(ADR-0241 D11). */
  blocking?: boolean;
}

const updatesRow: SettingsSectionMeta = {
  id: "updates",
  labelKey: "settings.navD.sectionUpdates",
  group: "app",
  scope: "device",
  desktopOnly: true,
};

// 업데이트 소식(#4937, owner 10-31): 버전별로 바뀐 점과 써 보는 방법. 「업데이트」 바로 다음 줄이고 같은 그룹·범위를
// 쓴다(그 행에서 뽑아 만든다: 이 파일의 낱말 하나짜리 문자열은 직접 문구 장부가 문구로 세므로 새 줄이 문자열을
// 더하지 않게 한다). 앱 번들에 묶인 글이라 브라우저 탭에서도 읽는다(앱 버전이 없으면 「지금 쓰는 버전」 표지만
// 빠진다). 이 페이지에는 저장되는 설정이 없어서 범위 칩은 눈에서 뺀다(프로필과 같은 이유: 읽는 쪽에는 군더더기다,
// #4109). 값(`device`)은 「봤다」 기록이 이 기기에만 산다는 사실이다.
const releaseNotesRow: SettingsSectionMeta = {
  ...updatesRow,
  id: RELEASE_NOTES_SETTINGS_PAGE,
  labelKey: "releaseNotes.page.title",
  desktopOnly: undefined,
  scopeVisible: false,
};

export const SETTINGS_SECTIONS: SettingsSectionMeta[] = [
  { id: "profile", labelKey: "settings.navD.sectionProfile", group: "personal", scope: "workspace-member", scopeVisible: false },
  { id: "appearance", labelKey: "settings.navD.sectionAppearance", group: "personal", scope: "device" },
  { id: "notifications", labelKey: "settings.navD.sectionNotifications", group: "personal", scope: "account-device" },
  { id: "shortcuts", labelKey: "settings.shortcuts.title", group: "personal", scope: "device" },
  { id: "devices", labelKey: "settings.navD.sectionDevices", group: "personal", scope: "account" },
  { id: "security", labelKey: "settings.navD.sectionSecurity", group: "personal", scope: "workspace-mixed" },
  { id: "aiConsent", labelKey: "teamAi.consent.title", group: "personal", scope: "workspace-member", scopeVisible: false },
  { id: "myReports", labelKey: "settings.navD.sectionMyReports", group: "personal", scope: "account", scopeVisible: false, reporting: true },
  { id: "blockedPeople", labelKey: "settings.navD.sectionBlocked", group: "personal", scope: "account", scopeVisible: false, blocking: true },
  { id: "workspace", labelKey: "settings.navD.sectionWorkspace", group: "workspace", scope: "workspace" },
  { id: "members", labelKey: "settings.navD.sectionMembers", group: "workspace", scope: "workspace" },
  // 팀 기억(ADR-0196 D9 · QA 시안 12-09 Q6, #6679): 기억 설정은 기억 화면의 하위 화면
  // (`/memory/settings`)이다. 설정 목차에는 「기억 열기」 링크 한 줄만 남고, 거기서 들어온
  // 사람은 기억 설정 머리의 「← 설정」으로 온 곳으로 돌아간다. 서버가 싣지 않으면 목차에서 접힌다.
  {
    id: "memory",
    labelKey: "settings.memory.openRow",
    group: "workspace",
    link: "memory-settings",
    surface: "teamMemory",
  },
  { id: "usage", labelKey: "settings.navD.sectionUsage", group: "workspace", scope: "workspace-readable" },
  {
    id: "code",
    labelKey: "settings.navD.sectionCode",
    group: "workspace",
    scope: "workspace",
    surface: "work",
    desktopAlways: true,
  },
  updatesRow,
  releaseNotesRow,
  // 명령줄·AI 도구(#4663, ADR-0216): 터미널과 Claude Code·Codex가 내 계정으로 들어오는 연결 값을
  // 만들고 지우는 화면이다. AI 허브가 아니다: 개발자 토큰은 사람이 자기 도구에 쥐여 주는 「내 도구」
  // (ADR-0198)이고 에이전트 멤버의 자격이 아니다. 설정 안의 페이지라 링크 행(`aiHub`)보다 앞에 두어,
  // 그룹의 끝은 계속 바깥으로 나가는 문이다.
  { id: "devTools", labelKey: "settings.navD.sectionDevTools", group: "app", scope: "account" },
  // AI 설정은 AI 허브 한 곳이다(#4141). 목차의 「AI」 행은 화면이 아니라 허브로 가는 문이다.
  // 옛 「AI 연결」 화면(`?section=ai`)과 그 묘비 줄(「AI 화면으로 옮겼어요」)은 걷었다.
  { id: "aiHub", labelKey: "settings.navD.sectionAiHub", group: "app", link: "ai-hub" },
];

export const SETTINGS_GROUPS: SettingsGroupId[] = ["personal", "workspace", "app"];

export const DEFAULT_SETTINGS_SECTION: SettingsSectionId = "profile";

/**
 * 합쳐진 옛 구획 → 지금 있는 구획. S2~S5가 본문을 다시 짤 때까지 합친 페이지는
 * 옛 구획 본문을 그 아래에 이어 붙인다(`SettingsRoute`의 `MERGED_PAGES`).
 */
export const LEGACY_SECTION_ALIAS: Readonly<Record<string, SettingsSectionId>> = {
  account: "profile",
  "link-previews": "appearance",
  terminal: "shortcuts",
  vault: "security",
};

export type SettingsSectionResolution =
  | { kind: "section"; id: SettingsSectionId; alias: string | null }
  | { kind: "ai-hub"; path: string }
  | { kind: "memory-settings"; path: string }
  | { kind: "unknown" };

/**
 * `?section=` 값이 무엇을 뜻하는지 푼다. 별칭은 합쳐진 페이지로, AI 허브로 옮겨 간
 * 옛 구획(`agents`·`plugins`·`webhooks`·`events`·`ai`)은 그 허브 경로로 간다.
 * 기억 설정(`memory`·`memory-settings`)은 기억 화면의 하위 화면(`/memory/settings`)으로 간다(#6679).
 * 목차에 서는지(서버 표면·셸 종류)는 이 함수가 묻지 않는다 — `reachableSettingsSections`가 안다.
 */
export function resolveSettingsSection(raw: string | null | undefined): SettingsSectionResolution {
  if (raw === null || raw === undefined) return { kind: "unknown" };
  const moved = aiExternalRowFromSettings(raw)?.path;
  if (moved) return { kind: "ai-hub", path: moved };
  // 옛 「AI 연결」 화면: 같은 서버 Hermes 카드까지 허브가 품는다. 옛 주소는 허브로 보낸다(#4141).
  if (raw === "ai") return { kind: "ai-hub", path: aiHubSection("accounts").path };
  // 옛 「설정 › 기억」 주소(`?section=memory`): 기억 화면의 하위 화면으로 보낸다(#6679).
  if (raw === "memory" || raw === "memory-settings") {
    return { kind: "memory-settings", path: MEMORY_SETTINGS_PATH };
  }
  const alias = LEGACY_SECTION_ALIAS[raw];
  if (alias !== undefined) return { kind: "section", id: alias, alias: raw };
  // 링크 행(`aiHub` 등)은 가는 곳이지 `?section=` 값이 아니다.
  if (SETTINGS_SECTIONS.some((item) => item.id === raw && item.link === undefined)) {
    return { kind: "section", id: raw as SettingsSectionId, alias: null };
  }
  return { kind: "unknown" };
}

/**
 * **이 빌드에서 실제로 도착할 수 있는** 섹션 (design-review #2540 R2 M-R2-1).
 *
 * `SETTINGS_SECTIONS` 는 원표이고, 화면에 서는 목록은 그보다 짧다: `updates` 는
 * 데스크톱 셸에만 있고(`desktopOnly`), `code` 는 서버가 그 표면을 실었을 때만
 * 있다(`surface`). `SettingsRoute` 는 그 **걸러진 목록**으로 `?section=` 을
 * 판정하고, 목록 밖 이름은 조용히 기본 섹션(프로필)으로 접는다.
 *
 * 그래서 원표를 읽고 「이 섹션은 있다」고 답하는 쪽은 전부 틀린다. 결과 카드가
 * 문을 세우고, 누르면 아무 말 없이 프로필에 도착한다. 판정을 여기 한 곳에 둔다.
 * `SettingsRoute` 가 자기 목록을 만들 때, 결과 카드가 문을 세울지 정할 때, 팔레트가
 * 행동 줄을 열지 정할 때 — 셋이 같은 함수를 부른다.
 *
 * 런타임 사실을 읽으므로(셸 종류·서버 표면) 상수가 아니라 함수다.
 */
export function reachableSettingsSections(
  // #2780: 작업 표면은 런타임(온라인 호스트) 판정이다. 훅을 부를 수 있는 쪽
  // (`SettingsRoute`)은 `useSurfaceProvidedPredicate()`를 넘기고, 훅 밖에서 묻는
  // 쪽은 정적 표로 답한다.
  provided: (surface: SurfaceId) => boolean = isSurfaceProvided,
  // 신고 목록을 한 번이라도 읽었는지는 셸(`useHidden`)만 안다. 모르는 쪽은 서 있지 않다고 답한다.
  canReport = false,
  showConsent = false,
  // 차단 목록도 같다. 신고와 따로다: 한쪽만 있는 서버가 있다.
  canBlock = false
): SettingsSectionMeta[] {
  return SETTINGS_SECTIONS.filter(
    (item) =>
      (!item.desktopOnly || isDesktop()) &&
      (item.id !== "aiConsent" || showConsent) &&
      (!item.reporting || canReport) &&
      (!item.blocking || canBlock) &&
      (item.surface === undefined ||
        (item.desktopAlways === true && isDesktop()) ||
        provided(item.surface))
  );
}

/**
 * 이 빌드가 이 섹션 이름으로 도착할 수 있는가. 별칭은 그 별칭이 가리키는 페이지가
 * 서 있을 때, AI 허브로 옮겨 간 옛 이름은 라우트가 허브로 바꿔 보내므로 늘 참이다.
 */
export function isReachableSettingsSection(section: string): boolean {
  const resolved = resolveSettingsSection(section);
  if (resolved.kind === "ai-hub") return true;
  if (resolved.kind === "memory-settings") return isSurfaceProvided("teamMemory");
  if (resolved.kind === "unknown") return false;
  return reachableSettingsSections().some((item) => item.id === resolved.id);
}

/** 섹션 이름. 사전 키가 있으면 지금 언어로, 없으면 적힌 글자 그대로다. */
export function settingsSectionLabel(item: SettingsSectionMeta, messages: Pick<MessageService, "formatMessage">): string {
  return item.labelKey !== undefined ? messages.formatMessage(item.labelKey) : (item.label ?? "");
}
