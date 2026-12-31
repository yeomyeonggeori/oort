// =============================================================================
// Messenger Map deterministic builder (ADR-0230 D1-D3, #6369).
//
// Consumes extracted closed-registry snapshots and builds a read-only TOC,
// search index, entry list, unresolved-source list, and canonical revision.
// Pure TypeScript: zero platform APIs, zero UI, zero handwritten product copy.
// =============================================================================

import {
  MESSENGER_MAP_CATEGORY_ORDER,
  type ExtractedRegistries,
  type MessengerMapCategory,
  type MessengerMapDocument,
  type MessengerMapEntry,
  type MessengerMapIndexItem,
  type MessengerMapRegistryRef,
  type MessengerMapSourceRef,
  type MessengerMapTocCategory,
  type UnresolvedSourceItem,
} from "./types";
import { NEWS_ALIASES } from "./help/newsAliases";
import { computeMapRevision } from "./verify";

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSortedStrings(values: readonly string[]): string[] {
  const set = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length > 0) set.add(trimmed);
  }
  return [...set].sort(compareAscii);
}

function sortSources(sources: readonly MessengerMapSourceRef[]): MessengerMapSourceRef[] {
  return [...sources].sort(
    (a, b) => compareAscii(a.file, b.file) || compareAscii(a.symbol, b.symbol)
  );
}

function sortRegistries(registries: readonly MessengerMapRegistryRef[]): MessengerMapRegistryRef[] {
  const map = new Map<string, MessengerMapRegistryRef>();
  for (const ref of registries) {
    map.set(`${ref.file}#${ref.symbol}`, ref);
  }
  return [...map.values()].sort(
    (a, b) => compareAscii(a.file, b.file) || compareAscii(a.symbol, b.symbol)
  );
}

function entryKeywords(entry: MessengerMapEntry): string[] {
  const words: string[] = [entry.id, entry.title, entry.category];
  const d = entry.details;
  switch (d.origin) {
    case "client_command":
      words.push(...d.keywords, d.group, d.kind);
      if (d.targetRoute) words.push(d.targetRoute);
      if (d.slash) {
        words.push(`/${d.slash.name}`, d.slash.name, ...d.slash.aliases);
        for (const arg of d.slash.args) {
          words.push(arg.value, ...arg.aliases);
        }
      }
      break;
    case "workspace_action":
      words.push(d.risk);
      if (d.requiredRole) words.push(d.requiredRole);
      if (d.requiredRoleLabel) words.push(d.requiredRoleLabel);
      if (d.proposers) words.push(d.proposers);
      break;
    case "customize_map":
      if (d.section) words.push(d.section);
      if (d.card) words.push(d.card);
      if (d.shape) {
        words.push(d.shape.kind);
        if (d.shape.kind === "choice") words.push(...d.shape.options);
      }
      break;
    case "notification_prefs":
      words.push(d.section, d.field, d.unit, ...d.shape.options.map(String));
      break;
    case "agent_port_tool":
      words.push(d.toolName, d.requiredScope, ...d.roles);
      break;
    case "help_topic":
      words.push(d.en.title);
      break;
    case "release_note":
      words.push(d.version);
      break;
    case "app_nav":
    case "settings_nav":
    case "ai_hub":
    case "ai_external":
      if (d.route) words.push(d.route);
      if (d.group) words.push(d.group);
      if (d.scope) words.push(d.scope);
      words.push(...d.legacyAliases);
      break;
  }
  return uniqueSortedStrings(words);
}

export function buildMessengerMap(extracted: ExtractedRegistries): MessengerMapDocument {
  const entries: MessengerMapEntry[] = [];
  const unresolved: UnresolvedSourceItem[] = [];
  const keywordsByPath = new Map<string, readonly string[]>();

  // 1. Commands — client static commands (dynamic per-agent commands excluded)
  for (const cmd of extracted.clientCommands) {
    const path = `commands/client/${cmd.id}`;
    const isUnavailable = cmd.surfaceProvided === false && cmd.surfaceId !== null;
    const status = isUnavailable ? "unavailable" : "live";
    const summary = cmd.slash ? cmd.slash.hint : cmd.targetRoute ?? cmd.title;

    entries.push({
      path,
      category: "commands",
      id: cmd.id,
      title: cmd.title,
      summary,
      status,
      available: status === "live",
      sources: sortSources([cmd.source]),
      details: {
        origin: "client_command",
        group: cmd.group,
        kind: cmd.kind,
        targetRoute: cmd.targetRoute,
        shortcutId: cmd.shortcutId,
        keywords: [...cmd.keywords],
        slash: cmd.slash,
        agentSuggestable: cmd.agentSuggestable,
        surfaceId: cmd.surfaceId,
        surfaceProvided: cmd.surfaceProvided,
        slashOnPhone: cmd.slashOnPhone,
        paletteHidden: cmd.paletteHidden,
      },
    });
  }

  // 2. Commands — server workspace actions (ACTIONS + DECLARED_NOT_EXECUTABLE)
  for (const act of extracted.workspaceActions) {
    const path = `commands/action/${act.id}`;
    const status = act.status;
    entries.push({
      path,
      category: "commands",
      id: act.id,
      title: act.title,
      summary: act.summary,
      status,
      available: status === "live",
      sources: sortSources([act.source]),
      details: {
        origin: "workspace_action",
        risk: act.risk,
        requiresApproval: act.risk === "approval",
        requiredRole: act.requiredRole,
        requiredRoleLabel: act.requiredRoleLabel,
        proposers: act.proposers,
        secretDelivery: act.secretDelivery,
        initiative: act.initiative,
        teamAiAllowed: act.teamAiAllowed,
        serverRaised: act.serverRaised,
        effect: act.effect,
        unavailableReason: act.unavailableReason,
      },
    });
  }

  // 3. Settings — customizeMap (CUSTOMIZE_MAP, live + reserved strictly distinguished)
  for (const setting of extracted.customizeSettings) {
    const path = `settings/customize/${setting.id}`;
    const status = setting.status;
    const summaryParts = [setting.section ?? "unassigned", setting.shape?.kind ?? "unshaped", status];
    entries.push({
      path,
      category: "settings",
      id: setting.id,
      title: setting.id,
      summary: summaryParts.join(" / "),
      status,
      available: status === "live",
      sources: sortSources([setting.source]),
      details: {
        origin: "customize_map",
        section: setting.section,
        card: setting.card,
        anchors: [...setting.anchors],
        shape: setting.shape,
        scope: setting.scope,
        agent: setting.agent,
        reservedIssue: setting.reservedIssue,
      },
    });
  }

  // 4. Settings — notification preferences (PHONE_DELAY_OPTIONS)
  for (const pref of extracted.notificationPrefs) {
    const path = `settings/notifications/${pref.id}`;
    entries.push({
      path,
      category: "settings",
      id: pref.id,
      title: pref.field,
      summary: `${pref.field}:${pref.options.join(",")}:${pref.unit}`,
      status: "live",
      available: true,
      sources: sortSources([pref.source]),
      details: {
        origin: "notification_prefs",
        section: "notifications",
        field: pref.field,
        shape: {
          kind: "choice",
          options: [...pref.options],
        },
        defaultValue: pref.defaultValue,
        unit: pref.unit,
      },
    });
  }

  // Record settings sections whose value registries are not defined in ADR-0230
  const coveredSections = new Set(extracted.settingsSectionIdsWithValueRegistry);
  for (const sectionId of extracted.allSettingsSectionIds) {
    if (!coveredSections.has(sectionId)) {
      unresolved.push({
        id: `settings.section.${sectionId}`,
        category: "settings",
        reason: "value_registry_not_in_adr_0230",
        expectedSource: `settings/${sectionId}`,
        relatedPath: `screens/settings/${sectionId}`,
      });
    }
  }

  // 5. Tools & Permissions — ADR-0230 D1: omit entire category until ADR-0229 D2
  // permission matrix exists; even then include only verified rows matching TOOL_CATALOG.
  if (extracted.permissionMatrix === null) {
    unresolved.push({
      id: "tools.permission_matrix",
      category: "tools",
      reason: "permission_matrix_missing",
      expectedSource: "ADR-0229-D2:permission-matrix",
      relatedPath: null,
    });
  } else {
    const toolByName = new Map(extracted.agentPortTools.map((tool) => [tool.name, tool]));
    for (const row of extracted.permissionMatrix.rows) {
      if (row.verified !== true) {
        unresolved.push({
          id: `tools.unverified.${row.id}`,
          category: "tools",
          reason: "permission_matrix_row_unverified",
          expectedSource: `${extracted.permissionMatrix.file}#${row.id}`,
          relatedPath: null,
        });
        continue;
      }
      const tool = toolByName.get(row.toolName);
      if (!tool) {
        unresolved.push({
          id: `tools.unknown.${row.id}`,
          category: "tools",
          reason: "permission_matrix_tool_not_in_catalog",
          expectedSource: `TOOL_CATALOG:${row.toolName}`,
          relatedPath: null,
        });
        continue;
      }
      const path = `tools/agent-port/${tool.name}`;
      const matrixSource: MessengerMapSourceRef = {
        file: extracted.permissionMatrix.file,
        symbol: row.id,
      };
      entries.push({
        path,
        category: "tools",
        id: tool.name,
        title: tool.title,
        summary: tool.description,
        status: "live",
        available: true,
        sources: sortSources([tool.source, matrixSource]),
        details: {
          origin: "agent_port_tool",
          toolName: tool.name,
          requiredScope: tool.requiredScope,
          roles: [...row.roles],
          target: row.target,
          approvalCondition: row.approvalCondition,
          matrixRowId: row.id,
          matrixVerified: true,
        },
      });
    }
  }

  // 6. Screens — app nav, settings sections, AI hub & external sub-screens
  for (const screen of extracted.screens) {
    keywordsByPath.set(screen.path, screen.keywords);
    entries.push({
      path: screen.path,
      category: "screens",
      id: screen.id,
      title: screen.title,
      summary: screen.summary,
      status: screen.status,
      available: screen.status === "live",
      sources: sortSources(screen.sources),
      details: {
        origin: screen.origin,
        parentPath: screen.parentPath,
        route: screen.route,
        group: screen.group,
        scope: screen.scope,
        scopeLabel: screen.scopeLabel,
        desktopOnly: screen.desktopOnly,
        surfaceId: screen.surfaceId,
        surfaceProvided: screen.surfaceProvided,
        desktopAlways: screen.desktopAlways,
        isLink: screen.isLink,
        linkTarget: screen.linkTarget,
        legacyAliases: [...screen.legacyAliases],
      },
    });
  }

  // 7. Help — how people do the basics of a conversation (ADR-0230 증보 2026-12-30)
  for (const topic of extracted.helpTopics) {
    entries.push({
      path: `help/${topic.id}`,
      category: "help",
      id: topic.id,
      title: topic.ko.title,
      summary: topic.ko.what,
      status: "live",
      available: true,
      sources: sortSources([topic.source]),
      details: {
        origin: "help_topic",
        ko: topic.ko,
        en: topic.en,
        aliases: [...topic.aliases],
        evidence: [...topic.evidence],
        related: [...topic.related],
        requires: [...topic.requires],
      },
    });
  }

  // 8. News — one page per version, from the notes the apps show. The titles of its items are its summary;
  // the server writes that line anew without the items whose switch is off.
  for (const note of extracted.releaseNotes) {
    entries.push({
      path: `news/${note.version}`,
      category: "news",
      id: note.version,
      title: note.title,
      summary: note.items.map((item) => item.title).join(" · "),
      status: "live",
      available: true,
      sources: sortSources([note.source]),
      details: {
        origin: "release_note",
        aliases: [...NEWS_ALIASES],
        version: note.version,
        releasedOn: note.releasedOn,
        items: note.items.map((item) => ({
          ...item,
          surfaces: [...item.surfaces],
          requires: [...item.requires],
        })),
      },
    });
  }

  // Deterministic ordering by path
  entries.sort((a, b) => compareAscii(a.path, b.path));
  unresolved.sort(
    (a, b) =>
      compareAscii(a.category, b.category) ||
      compareAscii(a.id, b.id) ||
      compareAscii(a.reason, b.reason)
  );

  // Present categories in fixed canonical order (tools absent when 0 entries)
  const countByCategory = new Map<MessengerMapCategory, number>();
  for (const entry of entries) {
    countByCategory.set(entry.category, (countByCategory.get(entry.category) ?? 0) + 1);
  }
  const categories = MESSENGER_MAP_CATEGORY_ORDER.filter((cat) => (countByCategory.get(cat) ?? 0) > 0);
  const tocCategories: MessengerMapTocCategory[] = categories.map((category) => ({
    category,
    entryPoint: category,
    count: countByCategory.get(category) ?? 0,
  }));

  const indexItems: MessengerMapIndexItem[] = entries.map((entry) => ({
    path: entry.path,
    category: entry.category,
    title: entry.title,
    summary: entry.summary,
    status: entry.status,
    available: entry.available,
    keywords: uniqueSortedStrings([
      ...entryKeywords(entry),
      ...(keywordsByPath.get(entry.path) ?? []),
    ]),
  }));

  const registries = sortRegistries(extracted.registries);

  const revision = computeMapRevision({
    schemaVersion: 1,
    sourceType: "product_guide",
    categories,
    registries,
    tocCategories,
    indexItems,
    entries,
    unresolvedSources: unresolved,
  });

  return {
    schemaVersion: 1,
    sourceType: "product_guide",
    revision,
    categories,
    registries,
    toc: {
      revision,
      categories: tocCategories,
    },
    index: {
      revision,
      items: indexItems,
    },
    entries,
    unresolvedSources: unresolved,
  };
}
