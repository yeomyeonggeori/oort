import { AI_DEFAULTS_LOCAL_SLOT } from "@momo/core/features/settings/aiDefaults";
import { forgetQuota } from "@momo/core/features/settings/quotaModel";
import { forgetUsage } from "@momo/core/features/settings/usageModel";
import { FIRST_SLOT, slotScopedName } from "@momo/core/lib/accountSet";
import { forgetCommandUsage } from "@/app/commandUsageStore";
import { resetAdeDrawer } from "@/features/ade/adeDrawerStore";
import { resetRunProgress } from "@/features/agents/agentRunProgressStore";
import { resetWakeCooldowns } from "@/features/agents/wakeCooldownStore";
import { resetWorkLogs } from "@/features/agents/workLogStore";
import { forgetSignedOutServers } from "@/features/appRuns/appRuns";
import { clearAllAttachmentTrays } from "@/features/attachments/draftStore";
import { clearOpenDraftChannel, closeDraftsForSignOut } from "@/features/chat/draftStore";
import { forgetHeaderReserveHints } from "@/features/chat/headerReserveStore";
import { resetTyping } from "@/features/chat/typingStore";
import { forgetDownloadsForSlot } from "@/features/downloads/downloadsStore";
import { forgetExpressionLocalState } from "@/features/expressions/ExpressionStore";
import { bumpSessionGeneration, readSessionGeneration } from "@/features/expressions/disk/generation";
import { destroyExpressionDisksForSlot } from "@/features/expressions/disk/idb";
import { forgetExpressionSuggestion } from "@/features/expressions/suggestSetting";
import { forgetFirstMentionRecords } from "@/features/hostedAgents/firstMentionStore";
import { forgetHidden } from "@/features/moderation/hiddenStore";
import { forgetDesktopNotificationKinds } from "@/features/notifications/preference";
import { forgetDurableForAccount } from "@/features/onboarding/durableSlot";
import { resetOwnerOnboardingLoadState } from "@/features/onboarding/ownerOnboardingStore";
import { forgetProjectMemory } from "@/features/projects/projectMemory";
import { forgetAskAgent } from "@/features/quickAsk/askAgentStore";
import { forgetReminderWatermark } from "@/features/reminders/watermark";
import { forgetHiddenDefaults } from "@/features/settings/aiMyAccountsModel";
import { forgetCohostedPrompts } from "@/features/settings/cohostedPrompt";
import { forgetDeviceLinkLive } from "@/features/settings/deviceLinkLive";
import { resetRemoteWorkView } from "@/features/settings/remoteWorkStore";
import { forgetDmClosureCache } from "@/features/sidebar/dmClosureCache";
import { resetDmLeaveStore } from "@/features/sidebar/dmLeaveStore";
import { forgetClosedDms } from "@/features/sidebar/sidebarDmClosure";
import { forgetSidebarSectionPreference } from "@/features/sidebar/sidebarSectionPreference";
import { clearApprovalAvatarPreviews } from "@/features/timeline/useApprovalAvatarPreview";
import { forgetFirstAgentStore, resetFirstAgentPendingMemory } from "@/features/welcome/firstAgentStore";
import { resetKickoffHold } from "@/features/welcome/firstRunGate";
import { forgetPhoneLinkCard } from "@/features/welcome/phoneLinkCardStore";
import { forgetStartCards } from "@/features/welcome/startCardsStore";
import { forgetWelcomeKickoff } from "@/features/welcome/welcomeKickoff";
import { forgetAgentPanes } from "@/features/workbench/agent/agentPanes";
import { forgetChannelChoices } from "@/features/workbench/local/share/repoChannelStore";
import { clearEntryDrafts } from "@/lib/entryDrafts";
import { getAccountLedger, getCurrentSlot, subscribeAccountErased, subscribeAccountSwitch } from "@/lib/session";
import { clearSessionNotices } from "@/lib/sessionNotice";

// =============================================================================
// 계정에 딸린 자료와 전환 때 비울 메모리의 한 곳 (ADR-0227 D5 · I-5, #6176 · #6368).
//
// 1. 계정을 바꿀 때(`subscribeAccountSwitch`): 지금 화면에 떠 있던 일회성 메모리(대화상자 입력,
//    본인 전용 아바타 미리보기, 타이핑·진행·작업 로그·깨우기 쿨다운·DM 나가기 확인창·원격 작업
//    안내·온보딩 불러오기 상태·세션 안내 등)를 비운다. 각 계정의 초안·첨부 트레이·쿼리 캐시·
//    계정별 저장값은 칸별로 나뉘어 그대로 남는다.
// 2. 계정을 지울 때(`subscribeAccountErased`): 그 칸(slot)의 계정 저장값과 메모리를 0으로 만들고,
//    다른 칸의 계정 자료와 기기 설정(테마·언어·단축키·창 배치 등)은 건드리지 않는다.
//    만료(`retainDrafts=true`)일 때만 같은 계정의 재로그인을 위해 초안과 AI 기본값을 남긴다.
// =============================================================================

let installed = false;

/** 탭의 지금 화면에 걸린 일회성 메모리를 비운다(다른 계정의 화면으로 새지 않게). */
function resetTransientTabMemory(options: { keepServerSwitchNotice?: boolean } = {}): void {
  clearEntryDrafts();
  clearApprovalAvatarPreviews();
  clearOpenDraftChannel();
  clearSessionNotices({ keepServerSwitch: options.keepServerSwitchNotice ?? true });
  resetAdeDrawer();
  resetTyping();
  resetWorkLogs();
  resetRunProgress();
  resetWakeCooldowns();
  resetDmLeaveStore();
  resetOwnerOnboardingLoadState();
  resetKickoffHold();
  resetFirstAgentPendingMemory();
  resetRemoteWorkView();
}

function installAccountDataEraser(): void {
  if (installed) return;
  installed = true;

  subscribeAccountSwitch(() => {
    resetTransientTabMemory({ keepServerSwitchNotice: true });
  });

  subscribeAccountErased((account) => {
    const { slot, workspaceId, memberId, retainDrafts } = account;
    try {
      if (!retainDrafts) localStorage.removeItem(slotScopedName(AI_DEFAULTS_LOCAL_SLOT, slot));
      forgetCommandUsage(slot);
      forgetDownloadsForSlot(slot);
      forgetHiddenDefaults(slot);
      forgetHidden(slot);
      forgetDeviceLinkLive(slot);
      forgetSidebarSectionPreference(slot);
      forgetDesktopNotificationKinds(slot);
      forgetAgentPanes(slot);
      forgetAskAgent(slot);
      forgetSignedOutServers();
      forgetDurableForAccount(account);
      forgetFirstMentionRecords(slot, workspaceId);
      forgetExpressionLocalState(slot, workspaceId, memberId);
      forgetDmClosureCache(slot, workspaceId);
      forgetHeaderReserveHints(slot, workspaceId);
      forgetReminderWatermark(slot, workspaceId);
      forgetProjectMemory(slot, workspaceId);
      forgetFirstAgentStore(slot, workspaceId);
      forgetPhoneLinkCard(slot, workspaceId);
      forgetStartCards(slot, workspaceId);
      forgetWelcomeKickoff(slot, workspaceId, memberId);
      if (workspaceId) {
        forgetChannelChoices(account);
        forgetClosedDms(workspaceId, slot);
        if (memberId) {
          forgetExpressionSuggestion(workspaceId, memberId, slot);
          forgetCohostedPrompts(workspaceId, memberId, slot);
        }
      }
      if (slot === FIRST_SLOT || workspaceId !== null || readSessionGeneration(slot) !== null) {
        bumpSessionGeneration(slot);
      }
      void destroyExpressionDisksForSlot(slot, workspaceId, memberId);
    } catch {
      // No storage: nothing kept to erase.
    }

    // 지우는 모든 길에서 이 칸의 초안 쓰기 문까지 닫는다(표지 교체 + 지움): 지운 뒤 늦게 내려가는 입력창이 작성자 없는 글을 남기지 못하게(#6368).
    if (!retainDrafts) closeDraftsForSignOut(slot);
    clearAllAttachmentTrays(slot);

    if (workspaceId) {
      const scopedWs = slotScopedName(workspaceId, slot);
      forgetUsage(scopedWs);
      forgetQuota(scopedWs);
      const otherSharesWorkspace = (getAccountLedger()?.rows ?? []).some(
        (row) => row.slot !== slot && !row.removing && row.workspaceId.toLowerCase() === workspaceId.toLowerCase()
      );
      if (slot !== FIRST_SLOT && !otherSharesWorkspace) {
        forgetUsage(workspaceId);
        forgetQuota(workspaceId);
      }
    }

    if (slot === getCurrentSlot()) {
      resetTransientTabMemory({ keepServerSwitchNotice: true });
    }
  });
}

installAccountDataEraser();
