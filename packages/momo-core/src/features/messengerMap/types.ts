// =============================================================================
// Messenger Map domain types (ADR-0230, #6369).
//
// Pure TypeScript schema shared by the generator, verifier, and future map
// consumers (지2). No UI, no platform APIs, no hardcoded product copy.
// =============================================================================

export type MessengerMapCategory = "commands" | "settings" | "tools" | "screens";

export const MESSENGER_MAP_CATEGORY_ORDER: readonly MessengerMapCategory[] = [
  "commands",
  "settings",
  "tools",
  "screens",
];

export type MessengerMapStatus = "live" | "reserved" | "unavailable";

export interface MessengerMapSourceRef {
  readonly file: string;
  readonly symbol: string;
}

export interface MessengerMapRegistryRef {
  readonly file: string;
  readonly symbol: string;
}

// ---- Entry detail shapes (closed by ADR-0230 D1) ----------------------------

export interface ClientCommandSlashArgDetails {
  readonly value: string;
  readonly aliases: readonly string[];
  readonly hint: string;
}

export interface ClientCommandSlashDetails {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly hint: string;
  readonly fallbackHint: string;
  readonly args: readonly ClientCommandSlashArgDetails[];
}

export interface ClientCommandDetails {
  readonly origin: "client_command";
  readonly group: string;
  readonly kind: string;
  readonly targetRoute: string | null;
  readonly shortcutId: string | null;
  readonly keywords: readonly string[];
  readonly slash: ClientCommandSlashDetails | null;
  readonly agentSuggestable: boolean;
  readonly surfaceId: string | null;
  readonly surfaceProvided: boolean | null;
  readonly slashOnPhone: boolean | null;
  readonly paletteHidden: boolean;
}

export interface WorkspaceActionDetails {
  readonly origin: "workspace_action";
  readonly risk: string;
  readonly requiresApproval: boolean;
  readonly requiredRole: string | null;
  readonly requiredRoleLabel: string | null;
  readonly proposers: string | null;
  readonly secretDelivery: string | null;
  readonly initiative: boolean;
  readonly teamAiAllowed: boolean;
  readonly serverRaised: boolean;
  readonly effect: string | null;
  readonly unavailableReason: string | null;
}

export type CustomizeShapeDetails =
  | { readonly kind: "choice"; readonly options: readonly string[] }
  | { readonly kind: "toggle"; readonly options: readonly [true, false] }
  | {
      readonly kind: "percent";
      readonly min: number;
      readonly max: number;
      readonly step: number;
      readonly unit: "percent";
    }
  | {
      readonly kind: "themeRef";
      readonly firstPartyIds: readonly string[];
      readonly catalogIds: readonly string[];
      readonly excludesUserThemes: true;
    }
  | {
      readonly kind: "wallpaper";
      readonly solids: readonly string[];
      readonly presets: readonly string[];
      readonly deviceOnly: readonly string[];
      readonly excludesDeviceMedia: true;
    }
  | {
      readonly kind: "fontName";
      readonly pattern: string;
      readonly max: number;
      readonly excludesInstalledFonts: true;
    }
  | { readonly kind: "keyCombo"; readonly codePattern: string }
  | { readonly kind: "hexColor"; readonly pattern: string }
  | {
      readonly kind: "userTheme";
      readonly allowedKeys: readonly string[];
      readonly excludesUserValues: true;
    };

export interface CustomizeSettingDetails {
  readonly origin: "customize_map";
  readonly section: string | null;
  readonly card: string | null;
  readonly anchors: readonly string[];
  readonly shape: CustomizeShapeDetails | null;
  readonly scope: {
    readonly me: string;
    readonly teamDefault: string;
    readonly share: string;
  };
  readonly agent: string;
  readonly reservedIssue: number | null;
}

export interface NotificationPrefSettingDetails {
  readonly origin: "notification_prefs";
  readonly section: "notifications";
  readonly field: string;
  readonly shape: {
    readonly kind: "choice";
    readonly options: readonly number[];
  };
  readonly defaultValue: number;
  readonly unit: "seconds";
}

export interface AgentPortToolDetails {
  readonly origin: "agent_port_tool";
  readonly toolName: string;
  readonly requiredScope: string;
  readonly roles: readonly string[];
  readonly target: string;
  readonly approvalCondition: string;
  readonly matrixRowId: string;
  readonly matrixVerified: true;
}

export interface ScreenDetails {
  readonly origin: "app_nav" | "settings_nav" | "ai_hub" | "ai_external";
  readonly parentPath: string | null;
  readonly route: string | null;
  readonly group: string | null;
  readonly scope: string | null;
  readonly scopeLabel: string | null;
  readonly desktopOnly: boolean;
  readonly surfaceId: string | null;
  readonly surfaceProvided: boolean | null;
  readonly desktopAlways: boolean;
  readonly isLink: boolean;
  readonly linkTarget: string | null;
  readonly legacyAliases: readonly string[];
}

export type MessengerMapEntryDetails =
  | ClientCommandDetails
  | WorkspaceActionDetails
  | CustomizeSettingDetails
  | NotificationPrefSettingDetails
  | AgentPortToolDetails
  | ScreenDetails;

// ---- Document structure -----------------------------------------------------

export interface MessengerMapEntry {
  readonly path: string;
  readonly category: MessengerMapCategory;
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly status: MessengerMapStatus;
  readonly available: boolean;
  readonly sources: readonly MessengerMapSourceRef[];
  readonly details: MessengerMapEntryDetails;
}

export interface MessengerMapTocCategory {
  readonly category: MessengerMapCategory;
  readonly entryPoint: string;
  readonly count: number;
}

export interface MessengerMapToc {
  readonly revision: string;
  readonly categories: readonly MessengerMapTocCategory[];
}

export interface MessengerMapIndexItem {
  readonly path: string;
  readonly category: MessengerMapCategory;
  readonly title: string;
  readonly summary: string;
  readonly status: MessengerMapStatus;
  readonly available: boolean;
  readonly keywords: readonly string[];
}

export interface MessengerMapIndex {
  readonly revision: string;
  readonly items: readonly MessengerMapIndexItem[];
}

export type UnresolvedSourceReason =
  | "permission_matrix_missing"
  | "permission_matrix_row_unverified"
  | "permission_matrix_tool_not_in_catalog"
  | "value_registry_not_in_adr_0230";

export interface UnresolvedSourceItem {
  readonly id: string;
  readonly category: MessengerMapCategory;
  readonly reason: UnresolvedSourceReason;
  readonly expectedSource: string;
  readonly relatedPath: string | null;
}

export interface MessengerMapDocument {
  readonly schemaVersion: 1;
  readonly sourceType: "product_guide";
  readonly revision: string;
  readonly categories: readonly MessengerMapCategory[];
  readonly registries: readonly MessengerMapRegistryRef[];
  readonly toc: MessengerMapToc;
  readonly index: MessengerMapIndex;
  readonly entries: readonly MessengerMapEntry[];
  readonly unresolvedSources: readonly UnresolvedSourceItem[];
}

// ---- Extractor -> Builder handoff records -----------------------------------

export interface ExtractedClientCommand {
  readonly id: string;
  readonly title: string;
  readonly group: string;
  readonly kind: string;
  readonly targetRoute: string | null;
  readonly shortcutId: string | null;
  readonly keywords: readonly string[];
  readonly slash: ClientCommandSlashDetails | null;
  readonly agentSuggestable: boolean;
  readonly surfaceId: string | null;
  readonly surfaceProvided: boolean | null;
  readonly slashOnPhone: boolean | null;
  readonly paletteHidden: boolean;
  readonly source: MessengerMapSourceRef;
}

export interface ExtractedWorkspaceAction {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly status: "live" | "unavailable";
  readonly risk: string;
  readonly requiredRole: string | null;
  readonly requiredRoleLabel: string | null;
  readonly proposers: string | null;
  readonly secretDelivery: string | null;
  readonly initiative: boolean;
  readonly teamAiAllowed: boolean;
  readonly serverRaised: boolean;
  readonly effect: string | null;
  readonly unavailableReason: string | null;
  readonly source: MessengerMapSourceRef;
}

export interface ExtractedCustomizeSetting {
  readonly id: string;
  readonly status: "live" | "reserved";
  readonly section: string | null;
  readonly card: string | null;
  readonly anchors: readonly string[];
  readonly shape: CustomizeShapeDetails | null;
  readonly scope: {
    readonly me: string;
    readonly teamDefault: string;
    readonly share: string;
  };
  readonly agent: string;
  readonly reservedIssue: number | null;
  readonly source: MessengerMapSourceRef;
}

export interface ExtractedNotificationPref {
  readonly id: string;
  readonly field: string;
  readonly options: readonly number[];
  readonly defaultValue: number;
  readonly unit: "seconds";
  readonly source: MessengerMapSourceRef;
}

export interface ExtractedAgentPortTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly requiredScope: string;
  readonly source: MessengerMapSourceRef;
}

export interface PermissionMatrixRow {
  readonly id: string;
  readonly toolName: string;
  readonly roles: readonly string[];
  readonly target: string;
  readonly approvalCondition: string;
  readonly verified: boolean;
  readonly line?: number;
}

export interface PermissionMatrixInput {
  readonly file: string;
  readonly rows: readonly PermissionMatrixRow[];
}

export interface ExtractedScreen {
  readonly path: string;
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly status: MessengerMapStatus;
  readonly origin: "app_nav" | "settings_nav" | "ai_hub" | "ai_external";
  readonly parentPath: string | null;
  readonly route: string | null;
  readonly group: string | null;
  readonly scope: string | null;
  readonly scopeLabel: string | null;
  readonly desktopOnly: boolean;
  readonly surfaceId: string | null;
  readonly surfaceProvided: boolean | null;
  readonly desktopAlways: boolean;
  readonly isLink: boolean;
  readonly linkTarget: string | null;
  readonly legacyAliases: readonly string[];
  readonly keywords: readonly string[];
  readonly sources: readonly MessengerMapSourceRef[];
}

export interface ExtractedRegistries {
  readonly registries: readonly MessengerMapRegistryRef[];
  readonly clientCommands: readonly ExtractedClientCommand[];
  readonly workspaceActions: readonly ExtractedWorkspaceAction[];
  readonly customizeSettings: readonly ExtractedCustomizeSetting[];
  readonly notificationPrefs: readonly ExtractedNotificationPref[];
  readonly agentPortTools: readonly ExtractedAgentPortTool[];
  readonly permissionMatrix: PermissionMatrixInput | null;
  readonly screens: readonly ExtractedScreen[];
  readonly settingsSectionIdsWithValueRegistry: readonly string[];
  readonly allSettingsSectionIds: readonly string[];
}

// ---- Verification & Diff types ----------------------------------------------

export type MessengerMapValidationCode =
  | "invalid_schema_version"
  | "invalid_source_type"
  | "revision_mismatch"
  | "toc_revision_mismatch"
  | "index_revision_mismatch"
  | "unsafe_path"
  | "duplicate_path"
  | "toc_category_mismatch"
  | "toc_count_mismatch"
  | "index_entries_mismatch"
  | "index_item_mismatch"
  | "missing_source"
  | "unregistered_source_file"
  | "reserved_marked_available"
  | "unavailable_marked_available"
  | "live_marked_unavailable"
  | "tools_present_without_matrix"
  | "unverified_tool_entry"
  | "approval_condition_missing";

export interface MessengerMapValidationIssue {
  readonly code: MessengerMapValidationCode;
  readonly path: string | null;
  readonly actual: string;
  readonly location?: string;
}

export interface RedactedMessengerMapValidationIssue {
  readonly code: MessengerMapValidationCode;
  readonly path: string;
  readonly prefix: string;
  readonly length: number;
}

export interface MessengerMapValidationResult {
  readonly ok: boolean;
  readonly issues: readonly MessengerMapValidationIssue[];
}

export interface MessengerMapValidateOptions {
  readonly expectPermissionMatrix?: boolean;
  readonly allowedRegistryFiles?: ReadonlySet<string>;
}

export interface MessengerMapEntryDiff {
  readonly path: string;
  readonly fields: readonly string[];
}

export interface MessengerMapDiff {
  readonly ok: boolean;
  readonly revisionChanged: boolean;
  readonly addedPaths: readonly string[];
  readonly removedPaths: readonly string[];
  readonly changedEntries: readonly MessengerMapEntryDiff[];
  readonly indexDrift: boolean;
  readonly tocDrift: boolean;
  readonly unresolvedDrift: boolean;
  readonly registriesDrift: boolean;
}

export interface MessengerMapPatternHit {
  readonly kind: "absolute_path" | "secret_prefix" | "email";
  readonly path: string;
  readonly match: string;
}

export interface RedactedMessengerMapPatternHit {
  readonly kind: MessengerMapPatternHit["kind"];
  readonly path: string;
  readonly prefix: string;
  readonly length: number;
}
