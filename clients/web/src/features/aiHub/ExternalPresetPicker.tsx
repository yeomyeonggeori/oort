import { useId } from "react";
import { Lock } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import {
  externalPresetCards,
  type DotsDoorState,
  type ExternalDetection,
  type ExternalPresetCard,
  type ExternalPresetCardId,
} from "@momo/core/features/hostedAgents/externalPresets";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { GROK_HOSTED_AGENT_ID, hostedAgentFound } from "@momo/core/features/hostedAgents/detect";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { AgentBrandTile } from "@/features/hostedAgents/AgentBrandTile";
import { useHostedAgentProbe } from "@/features/hostedAgents/useHostedAgentProbe";

// =============================================================================
// 「다른 곳에서 도는 에이전트」를 고른 뒤, 위저드 앞의 프리셋 고르기 (#3523).
// 감지는 데스크탑에서만 있고, 웹에서는 추천 없이 같은 프리셋을 그대로 보여 준다.
// 차례는 닷츠 · 그록봇 · 그 밖이고, 열어 둔 동안에만 답하는 뮤즈가 끝이다. 지원 전 줄은 숨기지 않고 aria-disabled + 사유로 세운다. 닷츠는 서버가 로그인으로 붙는
// 문을 열었을 때 풀린다(#8092). 뮤즈는 서버가 초대를 받을 때만 선다.
// =============================================================================

function PresetRow({
  card,
  onChoose,
}: {
  card: ExternalPresetCard;
  onChoose: (id: ExternalPresetCardId) => void;
}) {
  const formatMessage = useFormatMessage();
  const noteId = useId();
  const soon = card.state === "soon";
  return (
    <li className="border-b border-line last:border-b-0">
      <button
        type="button"
        aria-disabled={soon || undefined}
        aria-describedby={card.note === null ? undefined : noteId}
        onClick={() => {
          if (!soon) onChoose(card.id);
        }}
        data-testid={`external-preset-${card.id}`}
        data-state={card.state}
        data-recommended={card.recommended || undefined}
        className={cn(
          "tap-target flex w-full min-w-0 items-center gap-3 px-1 py-3 text-left focus-visible:focus-ring",
          soon ? "cursor-not-allowed" : "row-wash row-wash-bleed"
        )}
      >
        <AgentBrandTile verifiedBrandBadge={card.id === "grok" ? "grokbot" : card.id === "generic" ? null : card.id} size="sm" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className={cn("break-keep text-body font-semibold", soon ? "text-ink-muted" : "text-ink")}>
              {card.title}
            </span>
            {soon && <Lock aria-hidden="true" className="size-3 shrink-0 text-ink-muted" />}
            {card.recommended && (
              <span
                className="rounded-sm bg-accent-soft px-1 py-px text-timestamp font-semibold text-ink"
                data-testid={`external-preset-${card.id}-badge`}
              >
                {formatMessage("hostedAgents.picker.recommended")}
              </span>
            )}
          </span>
          {card.note !== null && (
            <span id={noteId} className="break-keep text-meta text-ink-muted">
              {card.note}
            </span>
          )}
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
  dots = "closed",
  muse = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChoose: (id: ExternalPresetCardId) => void;
  opener?: HTMLElement | null;
  /** 서버의 로그인 문. 읽는 동안에는 잠긴 채 읽는 중이라고 말한다. */
  dots?: DotsDoorState;
  /** 서버가 초대를 받는다. `blocked`는 초대할 채널이 없는 까닭이다. */
  muse?: { blocked: PlainMessageKey | null } | null;
}) {
  const formatMessage = useFormatMessage();
  const { desktop, ready, probes } = useHostedAgentProbe();
  const detection: ExternalDetection =
    !desktop || !ready ? "unavailable" : hostedAgentFound(probes, GROK_HOSTED_AGENT_ID) ? "detected" : "not-found";
  const cards = externalPresetCards({ detection, formatMessage, dots, muse });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent opener={opener} aria-describedby={undefined} data-testid="external-preset-picker">
        <DialogHeader title={formatMessage("hostedAgents.picker.title")} />
        <DialogBody>
          <ul aria-label={formatMessage("hostedAgents.picker.title")} className="flex min-w-0 flex-col border-t border-line">
            {cards.map((card) => (
              <PresetRow key={card.id} card={card} onChoose={onChoose} />
            ))}
          </ul>
        </DialogBody>
        <DialogFooter cancelLabel={formatMessage("common.action.close")} onCancel={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
