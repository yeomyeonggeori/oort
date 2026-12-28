import { useId } from "react";
import { Lock } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import {
  EXTERNAL_PICKER_COPY as COPY,
  externalPresetCards,
  type ExternalDetection,
  type ExternalPresetCard,
  type ExternalPresetCardId,
} from "@momo/core/features/hostedAgents/externalPresets";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { GROK_HOSTED_AGENT_ID, hostedAgentFound } from "@momo/core/features/hostedAgents/detect";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useHostedAgentProbe } from "@/features/hostedAgents/useHostedAgentProbe";

// =============================================================================
// 「다른 곳에서 도는 에이전트」를 고른 뒤, 위저드 앞의 프리셋 고르기 (#3523).
// 감지는 데스크탑에서만 있고, 웹에서는 추천 없이 같은 프리셋을 그대로 보여 준다.
// 지원 전 줄은 숨기지 않고 aria-disabled + 사유로 세운다. 닷츠는 서버가 로그인으로 붙는
// 문을 열었을 때 풀린다(#8092). 뮤즈는 서버가 초대를 받을 때만 선다.
// =============================================================================

function PresetRow({
  card,
  onChoose,
}: {
  card: ExternalPresetCard;
  onChoose: (id: ExternalPresetCardId) => void;
}) {
  const noteId = useId();
  const soon = card.state === "soon";
  return (
    <li className="border-b border-line last:border-b-0">
      <button
        type="button"
        aria-disabled={soon || undefined}
        aria-describedby={noteId}
        onClick={() => {
          if (!soon) onChoose(card.id);
        }}
        data-testid={`external-preset-${card.id}`}
        data-state={card.state}
        data-recommended={card.recommended || undefined}
        className={cn(
          "tap-target flex w-full min-w-0 flex-col gap-1 px-1 py-3 text-left focus-visible:focus-ring",
          soon ? "cursor-not-allowed" : "row-wash row-wash-bleed"
        )}
      >
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className={cn("break-keep text-body font-semibold", soon ? "text-ink-muted" : "text-ink")}>
            {card.title}
          </span>
          {soon && <Lock aria-hidden="true" className="size-3 shrink-0 text-ink-muted" />}
          {/* 지원 전 줄은 자물쇠와 아래 까닭이 말한다. 회색 표지를 겹치지 않는다(#8108). */}
          {card.badge && card.recommended && (
            <span
              className={cn(
                "rounded-sm px-1 py-px text-timestamp font-semibold",
                card.recommended ? "bg-accent-soft text-ink" : "bg-muted-soft text-ink-muted"
              )}
              data-testid={`external-preset-${card.id}-badge`}
            >
              {card.badge}
            </span>
          )}
        </span>
        <span
          id={noteId}
          className={cn("break-keep text-meta", "text-ink-muted")}
        >
          {card.note}
        </span>
      </button>
    </li>
  );
}

export function ExternalPresetPicker({
  open,
  onOpenChange,
  onChoose,
  opener,
  dotsOpen = false,
  muse = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChoose: (id: ExternalPresetCardId) => void;
  opener?: HTMLElement | null;
  /** 서버가 로그인으로 붙는 문을 열었다. */
  dotsOpen?: boolean;
  /** 서버가 초대를 받는다. `blocked`는 초대할 채널이 없는 까닭이다. */
  muse?: { blocked: PlainMessageKey | null } | null;
}) {
  const formatMessage = useFormatMessage();
  const { desktop, ready, probes } = useHostedAgentProbe();
  const detection: ExternalDetection =
    !desktop || !ready ? "unavailable" : hostedAgentFound(probes, GROK_HOSTED_AGENT_ID) ? "detected" : "not-found";
  const cards = externalPresetCards(detection, dotsOpen ? { formatMessage } : null, muse && { formatMessage, ...muse });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent opener={opener} data-testid="external-preset-picker">
        <DialogHeader title={COPY.title} description={COPY.description} />
        <DialogBody>
          <ul aria-label={COPY.listLabel} className="flex min-w-0 flex-col border-t border-line">
            {cards.map((card) => (
              <PresetRow key={card.id} card={card} onChoose={onChoose} />
            ))}
          </ul>
        </DialogBody>
        <DialogFooter cancelLabel={COPY.cancel} onCancel={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
