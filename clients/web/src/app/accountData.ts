import { AI_DEFAULTS_LOCAL_SLOT } from "@momo/core/features/settings/aiDefaults";
import { forgetQuota } from "@momo/core/features/settings/quotaModel";
import { forgetUsage } from "@momo/core/features/settings/usageModel";
import { slotScopedName } from "@momo/core/lib/accountSet";
import { clearWorkspaceDrafts } from "@/features/chat/draftStore";
import { forgetExpressionSuggestion } from "@/features/expressions/suggestSetting";
import { forgetCohostedPrompts } from "@/features/settings/cohostedPrompt";
import { REMINDER_WATERMARK_STORAGE_KEY } from "@/features/reminders/watermark";
import { DM_CLOSURE_CACHE_KEY } from "@/features/sidebar/dmClosureModel";
import { forgetClosedDms } from "@/features/sidebar/sidebarDmClosure";
import { forgetChannelChoices } from "@/features/workbench/local/share/repoChannelStore";
import { phoneLinkCardKey } from "@/features/welcome/phoneLinkCardStore";
import { firstAgentMarkerKey } from "@/features/welcome/firstAgentStore";
import { welcomeShownKey } from "@/features/welcome/welcomeKickoff";
import { subscribeAccountErased } from "@/lib/session";

// =============================================================================
// An account's things go with it (ADR-0227 D5 · I-5, #6176).
//
// The account-owned data that lives outside the query cache and is keyed by
// workspace — drafts and unsent messages, the last known usage and quota — is
// dropped for the erased account's workspace only, so another account's stays.
// Stage 1 is one server, and one account per place (D1), so a workspace names
// one account. The slot's AI defaults record goes here too, whether or not the
// settings store was ever loaded in this run (the store drops its memory copy
// itself). The query cache and the attachment previews listen for themselves.
// =============================================================================

let installed = false;

function forgetWorkspaceEntry(key: string, workspaceId: string): void {
  const raw = localStorage.getItem(key);
  if (!raw) return;
  try {
    const entries = JSON.parse(raw);
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
    for (const workspace of Object.keys(entries)) {
      if (workspace.toLowerCase() !== workspaceId.toLowerCase()) continue;
      delete entries[workspace];
      if (Object.keys(entries).length) localStorage.setItem(key, JSON.stringify(entries));
      else localStorage.removeItem(key);
    }
  } catch {
    // An unreadable map cannot identify which workspace to remove.
  }
}

export function installAccountDataEraser(): void {
  if (installed) return;
  installed = true;
  subscribeAccountErased((account) => {
    const { slot, workspaceId, memberId, retainDrafts } = account;
    try {
      if (!retainDrafts) localStorage.removeItem(slotScopedName(AI_DEFAULTS_LOCAL_SLOT, slot));
      if (workspaceId) {
        forgetChannelChoices(account);
        forgetClosedDms(workspaceId);
        forgetWorkspaceEntry(DM_CLOSURE_CACHE_KEY, workspaceId);
        forgetWorkspaceEntry(REMINDER_WATERMARK_STORAGE_KEY, workspaceId);
        localStorage.removeItem(phoneLinkCardKey(workspaceId));
        localStorage.removeItem(firstAgentMarkerKey(workspaceId));
        if (memberId) {
          localStorage.removeItem(welcomeShownKey(workspaceId, memberId));
          localStorage.removeItem(`oort.expressions.usage:${workspaceId}:${memberId}`);
          localStorage.removeItem(`oort.expressions.favorites:${workspaceId}:${memberId}`);
          forgetExpressionSuggestion(workspaceId, memberId);
          forgetCohostedPrompts(workspaceId, memberId);
        }
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith(`momo.firstMention.v1:${workspaceId.toLowerCase()}:`) ||
              (memberId && key.endsWith(`@${workspaceId.toLowerCase()}:${memberId.toLowerCase()}`))) localStorage.removeItem(key);
        }
      }
    } catch {
      // No storage: nothing kept to erase.
    }
    if (!workspaceId) return;
    if (!retainDrafts) clearWorkspaceDrafts(workspaceId);
    forgetUsage(workspaceId);
    forgetQuota(workspaceId);
  });
}

installAccountDataEraser();
