import { Suspense, lazy, type ReactNode } from "react";
import type { MessageAttachment } from "@momo/core/features/attachments/model";

// =============================================================================
// 대화 안 세팅 카드의 자리 (#6244, 시안 20 S4 · S5, ADR-0186 C10-6 4 · C10-22 2 · 3).
//
// `AttachmentList`가 카드 후보(`themeFileCardIds`: 사람이 쓴 글 · `.oort-theme.json` · 메타데이터 8,192바이트 이하 · 처음 넷)로 고른
// 첨부만 여기 온다. 바이트 판정 · 견본은 파생 엔진을 끌고 오므로 **지연 청크**(`ThemeFileCardBody`)다. 청크와 바이트를 받는 동안은 카드와
// 같은 높이의 중립 틀이 선다(`ThemeFileCardFrame`) — 판정을 지나면 같은 자리에 카드가, 지면 평범한 파일 줄(`fallback`)이 선다.
// 청크를 받지 못해도 파일 줄이다(카드가 없어도 파일은 늘 내려받을 수 있다).
// =============================================================================

export interface ThemeFileCardProps {
  workspaceId: string;
  channelId: string;
  attachment: MessageAttachment;
  /** 카드 머리의 「○○ 님의 세팅」: 메시지를 쓴 사람의 표시 이름(서버가 아는 사실). 파일 속 이름 · 만든 이가 아니다. */
  authorName: string;
  /** 원글이 보내진 시각(UTC ms). 받은 출처의 날짜로 쓴다(#6245). */
  sentAtMs?: number;
  /** 보는 사람이 그 메시지를 쓴 사람이다: 「내가 건넨 세팅」, 단추 없음. */
  mine: boolean;
  /**
   * 그 채널이 파일 반출(내려받기 · 복사)을 막는다(ADR-0231 기밀 채널, C10-24 4): 적용 · 저장 단추 0개와 까닭 한 줄. 이 판에는 그 판정을
   * 내는 칸이 아직 없어 부르는 쪽이 늘 `false`를 넘긴다.
   */
  exportBlocked: boolean;
  /** 판정에 지거나 받지 못하면 그리는 평범한 파일 줄. */
  fallback: ReactNode;
}

const Body = lazy(() => import("./ThemeFileCardBody").catch(() => ({ default: (props: ThemeFileCardProps) => <>{props.fallback}</> })));

export function ThemeFileCard(props: ThemeFileCardProps) {
  return (
    <Suspense fallback={<ThemeFileCardFrame />}>
      <Body {...props} />
    </Suspense>
  );
}

/** 카드와 같은 층(머리 한 줄 · 견본과 이름 두 층 · 단추 줄)을 글자 없이 비워 둔 틀. 높이가 카드와 같다. */
export function ThemeFileCardFrame() {
  return (
    <div aria-hidden="true" data-testid="theme-file-card-frame" className={THEME_CARD_CLASS}>
      <span className="block text-meta">
        <span className="inline-block h-2 w-pane-sm max-w-full rounded-sm bg-surface-hover align-middle" />
      </span>
      <span className="flex min-w-0 items-center gap-3">
        <span className={THEME_CARD_SWATCH_CLASS}>
          <span className="theme-preview bg-surface-hover" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="block text-body">
            <span className="inline-block h-3 w-action-sm max-w-full rounded-sm bg-surface-hover align-middle" />
          </span>
          <span className="block text-meta">
            <span className="inline-block h-2 w-pane-sm max-w-full rounded-sm bg-surface-hover align-middle" />
          </span>
        </span>
      </span>
      <span className="block h-control" />
    </div>
  );
}

/** 카드 그릇: 파일 줄과 같은 폭 · 면 · 선이다(대화 안의 첨부 한 장). */
export const THEME_CARD_CLASS = "flex w-pane max-w-full flex-col gap-2 rounded-lg border border-line bg-surface-raised px-3 py-2";

/** 견본 칸: 폭 96(`action-sm`), 비율 3:2(`theme-preview`)라 높이 64가 정해진다. */
export const THEME_CARD_SWATCH_CLASS = "block w-action-sm shrink-0";
