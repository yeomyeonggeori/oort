import { createContext, type ComponentType } from "react";
import type { AppearanceSuggestionEnvelope, CommandSuggestCard, externalConnectSuggestion } from "@momo/core/features/timeline/commandSuggest";
import type { Directory } from "@momo/core/features/workspace/directory";

// =============================================================================
// 제안 카드의 자리 (#2948 GC-7).
//
// 행(`MessageRow`)은 카드 본체(`chat/AiConnectCard`)를 직접 import하지 않는다. 카드는
// 설정 부품·로그인 모달·구독 감지(온보딩 자산)까지 끌고 와서, 행 하나를 번들하는
// 하네스(Chromium 게이트)와 행을 빌려 쓰는 표면(디렉터리·설정 미리보기)에 그 그래프가
// 번진다. 그래서 채널 표면(`ChatShell`)이 이 컨텍스트로 카드 컴포넌트를 건네고, 없는
// 표면에서 행은 에이전트의 본문만 그린다(모르는 카드 = 본문 폴백과 같은 모양).
// =============================================================================

export type CommandSuggestSlotCard = CommandSuggestCard | AppearanceSuggestionEnvelope;
export interface CommandSuggestSlotProps {
  card: CommandSuggestSlotCard;
  /** 제안이 온 글. 같은 글의 카드가 대화와 스레드에 함께 서도 한 상태를 말하게 한다(#8095). */
  messageId: string;
  viewerMemberId: string | undefined;
  directory: Directory;
  channelId: string;
  /** 스레드 답글로 온 제안이면 그 스레드의 뿌리. 부탁 멘션은 그 스레드 입력창에 심는다. */
  rootId: string | undefined;
  /** 제안한 에이전트. 머리의 얼굴이 이 id의 단을 쓴다(#8107). */
  authorMemberId?: string;
}
export type CommandCardProps = Omit<CommandSuggestSlotProps, "card"> & { card: CommandSuggestCard };

/**
 * 행이 지금 그려진 스레드 패널의 뿌리. 스레드 패널 안의 행은 뿌리 행도(자기 `rootId`는
 * 비어 있다) 그 스레드 입력창을 쓴다: 입력창은 메시지의 소속이 아니라 **행이 서 있는
 * 표면**이 정한다(design-review #2948 B, 좁은 폭에서 채널 입력창은 서랍 뒤 `inert`다).
 */
export const ThreadSurfaceRoot = createContext<string | null>(null);

export const CommandSuggestSlot = createContext<ComponentType<CommandSuggestSlotProps> | null>(null);

/**
 * 코메토 카드 「바깥 에이전트 연결」의 자리(시안 E-4a, ADR-0162 증보 14 EN4). 코어 `commandSuggestCard`는 이 명령을
 * 모르고(본문 폴백) 전용 판독기 `externalConnectSuggestion`만 읽는다. 그래서 위 자리와 따로 둔다: 이 자리를 건네지
 * 않은 표면은 본문만 그린다(시안 E-4d).
 */
export interface ExternalConnectSlotProps {
  suggestion: NonNullable<ReturnType<typeof externalConnectSuggestion>>;
  viewerMemberId: string | undefined;
  directory: Directory;
  channelId: string;
  /** 제안한 에이전트(머리 「{에이전트}가 제안했어요」). 판독기가 에이전트 작성자만 통과시킨다. */
  authorMemberId: string;
}

export const ExternalConnectSlot = createContext<ComponentType<ExternalConnectSlotProps> | null>(null);
