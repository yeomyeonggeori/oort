import { Plug, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Message } from "@momo/core/lib/api";
import { COMMAND_SUGGEST_PROP_KEY } from "@momo/core/features/timeline/commandSuggest";
import { cn } from "@/design/lib/cn";
import { IconButton } from "@/design/ui/icon-button";
import { LoadFailed } from "@/features/common/LoadFailed";
import { lazyScreen } from "@/features/common/lazyScreen";
import { Skeleton } from "@/features/common/States";
import type { CommandSuggestSlotProps } from "@/features/timeline/commandSuggestSlot";
import { MESSAGE_AVATAR_GUTTER_CLASS } from "@/features/timeline/spacing";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { createLazyPart } from "@/lib/lazyPart";

// 대화 안에 서는 두 카드는 설정과 구독 연결의 부품을 끌고 온다. 제안이 있는 대화에서만 받는다(#8029).

const suggestion = createLazyPart(() => import("./SettingsOpenCard").then((m) => m.CommandSuggestion));

/** 에이전트의 제안 카드. 받는 동안은 글만 서고(카드를 모르는 화면과 같다), 못 받으면 카드 자리에서 다시 받을 수 있다. */
function SuggestionCard(props: CommandSuggestSlotProps) {
  const formatMessage = useFormatMessage();
  const state = useSyncExternalStore(suggestion.subscribe, suggestion.getState, suggestion.getState);
  useEffect(() => suggestion.need(), []);
  if (state.Part) return <state.Part {...props} />;
  if (state.status !== "failed") return null;
  return (
    <LoadFailed
      message={formatMessage("app.load.failed")}
      retryLabel={formatMessage("app.load.retry")}
      onRetry={() => void suggestion.retry()}
      busy={state.busy}
      className="px-0 pb-0"
    />
  );
}
export const CommandSuggestion = Object.assign(SuggestionCard, { preload: suggestion.preload });

/**
 * 카드를 기다리며 뼈대로 둘 수 있는 가장 긴 시간. 이 묶음(약 20KB)은 전에 채널 묶음에 들어 있어 글보다 먼저 받던 것이라, 아주 느린
 * 3G(왕복 0.4초 · 초당 50KB)에서 오는 1초 남짓을 기다려도 전보다 늦지 않다.
 */
const HOLD_MS = 4_000;

/**
 * 대화가 처음 설 때 제안 카드의 묶음이 아직 없으면 뼈대를 조금 더 둔다: 글이 먼저 서고 카드가 끼어들면 읽던 줄이 밀린다. 한 번 선 대화는 다시
 * 가리지 않고, 못 받았거나 4초를 넘기면 글부터 세운다.
 */
export function useHoldForSuggestions(messages: readonly Message[], ready: boolean): boolean {
  const { status } = useSyncExternalStore(suggestion.subscribe, suggestion.getState, suggestion.getState);
  // 글을 세운 대화. 빈 채로 선 대화는 채널을 모르므로 `""`다: 거기에 온 첫 제안이 대화를 다시 가리지 않는다.
  const stood = useRef<string | null>(null);
  const [gaveUp, setGaveUp] = useState<string | null>(null);
  const room = messages[0]?.channelId ?? "";
  const hold =
    ready &&
    status === "waiting" &&
    room !== "" &&
    stood.current !== room &&
    stood.current !== "" &&
    gaveUp !== room &&
    messages.some((message) => message.props?.[COMMAND_SUGGEST_PROP_KEY] !== undefined);
  useEffect(() => {
    if (!hold) {
      stood.current = ready ? room : null;
      return;
    }
    suggestion.need();
    const timer = window.setTimeout(() => setGaveUp(room), HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [hold, ready, room]);
  return hold;
}

/** `/연결`이 여는 나에게만 보이는 카드. 받는 동안에도 같은 자리에 같은 머리가 서고 닫을 수 있다. */
export const AiConnectCard = lazyScreen(() => import("./AiConnectCard").then((m) => m.AiConnectCard), {
  waiting: <Skeleton ready={false} rows={3} className="p-3" />,
  frame: (content, { onClose }) => <ConnectCardFrame onClose={onClose}>{content}</ConnectCardFrame>,
});

function ConnectCardFrame({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const formatMessage = useFormatMessage();
  return (
    <section
      aria-label={formatMessage("chat.aiCard.title")}
      className="flex gap-2 px-4 pb-3 pt-1"
      data-testid="ai-connect-card-loading"
    >
      <div className={cn("shrink-0", MESSAGE_AVATAR_GUTTER_CLASS)} aria-hidden="true" />
      <div className="ai-card min-w-0 flex-1 overflow-hidden rounded-2xl border border-dashed border-line-strong bg-surface">
        <div className="flex min-w-0 items-center gap-2 border-b border-line px-3 py-2">
          <Plug className="size-4 shrink-0 text-icon" aria-hidden="true" />
          <h3 className="shrink-0 text-body font-bold text-ink">{formatMessage("chat.aiCard.title")}</h3>
          <span className="flex-1" />
          <IconButton size="default" onClick={onClose} label={formatMessage("chat.aiCard.close")} className="tap-target text-icon">
            <X className="size-4" aria-hidden="true" />
          </IconButton>
        </div>
        {children}
      </div>
    </section>
  );
}
