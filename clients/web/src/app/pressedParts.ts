// 채널이 선 뒤 셸이 한가할 때 미리 받는 것 (#8029). 모두 처음 누를 때 받는 판과 창이라 채널을 여는 묶음에는 없다. 받아 둔 것은 누르는 즉시
// 서고, 망이 끊긴 뒤에도 열린다. 하나씩 차례로 받으므로(`preloadWhenIdle`) 대화 안에서 늘 쓰는 것이 앞, 가끔 여는 창이 화면들 뒤다.
//
// 떠 있는 허들 줄은 여기 없다: 통화 중에 마이크와 나가기가 그 줄에만 있어서, 받지 못하면 소리를 끌 길이 없다. 셸과 함께 받는다.

// 서비스 워커가 이 파일의 직접 의존에서 동적 가져오기를 전부 모은다. 화면 목록은 별도 파일에서 합친다.
import { AgentWorkPanel } from "@/features/agents/LazyAgentWorkPanel";
import { ImageLightbox } from "@/features/attachments/LazyImageLightbox";
import { imageSanitizer } from "@/features/attachments/lazyImageSanitize";
import {
  AgentCard, ArtifactCard, AttachmentList, MemoryReceiptChip, MissedSummary,
  RunProposalCards, StartCards, UnfurlCard, UnfurlCards,
} from "@/features/timeline/lazyRowCards";
import { ChannelBrowseDialog, ChannelMemberDialog, CreateChannelDialog, NewDmDialog } from "@/features/channels/LazyChannelDialogs";
import { AiConnectCard, CommandSuggestion } from "@/features/chat/lazyCards";
import { DecisionStage } from "@/features/decisionStage/LazyDecisionStage";
import { EmojiPickerDialog } from "@/features/emoji/LazyEmojiPickerDialog";
import { RemindDialog } from "@/features/reminders/LazyRemindDialog";
import { AgentProfileDialog } from "@/features/routing/LazyAgentProfileDialog";
import { ScheduleDialog } from "@/features/scheduled/LazyScheduleDialog";
import { LeaveWorkspaceDialog } from "@/features/settings/LazyLeaveWorkspaceDialog";
import { PresenceDndDialog } from "@/features/sidebar/LazyPresenceDndDialog";
import { SetStatusDialog } from "@/features/sidebar/LazySetStatusDialog";
import { ThreadPanel } from "@/features/timeline/LazyThreadPanel";
import { AddWorkspaceDialog } from "@/features/workspace/LazyAddWorkspaceDialog";

/** 대화를 읽고 쓰다가 바로 닿는 것. */
export const TALK_PARTS = [
  AttachmentList, UnfurlCards, AgentCard, ArtifactCard, StartCards,
  ThreadPanel, CommandSuggestion, EmojiPickerDialog, ImageLightbox, imageSanitizer,
  UnfurlCard, MemoryReceiptChip, RunProposalCards, MissedSummary,
];

/** 가끔 여는 판과 창. */
export const RARE_PARTS = [
  AgentWorkPanel,
  ChannelMemberDialog,
  ChannelBrowseDialog,
  CreateChannelDialog,
  NewDmDialog,
  DecisionStage,
  RemindDialog,
  ScheduleDialog,
  AiConnectCard,
  SetStatusDialog,
  PresenceDndDialog,
  AgentProfileDialog,
  AddWorkspaceDialog,
  LeaveWorkspaceDialog,
];
