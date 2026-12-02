import { AI_DEFAULTS_LOCAL_SLOT } from "@momo/core/features/settings/aiDefaults";
import { forgetQuota } from "@momo/core/features/settings/quotaModel";
import { forgetUsage } from "@momo/core/features/settings/usageModel";
import { slotScopedName } from "@momo/core/lib/accountSet";
import { clearWorkspaceDrafts } from "@/features/chat/draftStore";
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

export function installAccountDataEraser(): void {
  if (installed) return;
  installed = true;
  subscribeAccountErased(({ slot, workspaceId }) => {
    try {
      localStorage.removeItem(slotScopedName(AI_DEFAULTS_LOCAL_SLOT, slot));
    } catch {
      // No storage: nothing kept to erase.
    }
    if (!workspaceId) return;
    clearWorkspaceDrafts(workspaceId);
    forgetUsage(workspaceId);
    forgetQuota(workspaceId);
  });
}

installAccountDataEraser();
