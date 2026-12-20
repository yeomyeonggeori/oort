import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Bot, Brain, ChevronRight, KeyRound, Plug, Sparkles, Terminal } from "lucide-react";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { PermissionIndicator } from "@/design/ui/permission-indicator";
import { StatusChip, type StatusChipTone } from "@/design/ui/status-chip";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { ChipTone, HubCardId, HubCardView, RespondingAgentItem } from "./aiHubOverviewModel";
import { useAiHubOverview } from "./useAiHubOverview";

/** `AiExternalPane`이 함께 쓰는 칩 톤 표. 개요는 공용 `StatusChip` 한 꼴을 쓴다. */
export const HUB_CHIP_TONE: Record<ChipTone, string> = {
  ok: "bg-ok-soft text-ok",
  warn: "bg-warn-soft text-warn",
  signal: "bg-muted-soft text-ink",
  neutral: "bg-muted-soft text-ink-muted",
};

function statusTone(tone: ChipTone): StatusChipTone {
  if (tone === "ok" || tone === "warn") return tone;
  return "neutral";
}

function sectionIcon(id: HubCardId): ReactNode {
  switch (id) {
    case "agents":
      return <Bot aria-hidden="true" />;
    case "teamKeys":
      return <KeyRound aria-hidden="true" />;
    case "external":
      return <Plug aria-hidden="true" />;
    case "memory":
      return <Brain aria-hidden="true" />;
    case "accounts":
      return <Terminal aria-hidden="true" />;
  }
}

function MemberHeroCard({
  agents,
  count,
}: {
  agents: readonly RespondingAgentItem[];
  count: number | null;
}) {
  const formatMessage = useFormatMessage();
  const headingId = "ai-hub-hero-member-title";
  const countText =
    count !== null ? formatMessage("aiHub.overview.countPeople", { count }) : null;
  return (
    <Card
      role="group"
      aria-labelledby={headingId}
      data-testid="ai-hub-hero-member"
      className="flex min-w-0 flex-col gap-admin-card-gap p-card"
    >
      <CardHead
        icon={<Sparkles aria-hidden="true" />}
        title={formatMessage("aiHub.hero.answeringTitle")}
        titleId={headingId}
        count={countText}
      />
      {agents.length > 0 ? (
        <div
          className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-label text-ink"
          data-testid="ai-hub-hero-agents"
        >
          {agents.map((item) => (
            <span key={item.member.id} className="inline-flex min-w-0 items-center gap-2">
              <MemberAvatar member={item.member} size="sm" />
              <span className="truncate">{item.label}</span>
            </span>
          ))}
        </div>
      ) : (
        <p className="text-meta text-ink-muted">{formatMessage("aiHub.hero.noAgents")}</p>
      )}
      <p className="break-keep text-meta text-ink-muted" data-testid="ai-hub-hero-operator-note">
        {formatMessage("aiHub.hero.operatorDecides")}
      </p>
    </Card>
  );
}

function SectionCard({ card }: { card: HubCardView }) {
  const formatMessage = useFormatMessage();
  const headingId = `ai-hub-card-${card.id}`;
  return (
    <Card
      role="group"
      aria-labelledby={headingId}
      data-testid={`ai-hub-card-${card.id}`}
      className="flex min-w-0 flex-col gap-admin-card-gap p-card"
    >
      <CardHead
        icon={sectionIcon(card.id)}
        title={card.title}
        titleId={headingId}
        count={card.badge}
      />
      <p className="break-keep text-label text-ink-muted">{card.meaning}</p>
      {card.agentPreviews && card.agentPreviews.length > 0 ? (
        <ul
          className="flex min-w-0 flex-col gap-1.5"
          aria-label={formatMessage("aiHub.overview.agentsPreviewLabel")}
          data-testid="ai-hub-agents-preview"
        >
          {card.agentPreviews.map((item) => (
            <li
              key={item.member.id}
              data-testid={`ai-hub-agents-preview-item-${item.member.handle}`}
              data-agent-id={item.member.id}
              data-overview-group={item.group}
              className="flex min-w-0 items-center gap-2 text-label text-ink"
            >
              <MemberAvatar member={item.member} size="sm" />
              <span className="truncate font-medium">{item.member.displayName}</span>
              <span className="truncate text-meta text-ink-muted">@{item.member.handle}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {card.chips.length > 0 ? (
        <ul
          className="flex flex-wrap items-center gap-2"
          aria-label={formatMessage("aiHub.overview.statusListLabel", { title: card.title })}
        >
          {card.chips.map((chip) => (
            <li key={chip.text} className="inline-flex">
              <StatusChip tone={statusTone(chip.tone)} numeric>
                {chip.text}
              </StatusChip>
            </li>
          ))}
        </ul>
      ) : null}
      {card.permission ? (
        <div className="flex items-center">
          <PermissionIndicator
            scope={card.permission}
            testId={`ai-hub-permission-${card.id}`}
          />
        </div>
      ) : card.note ? (
        <p className="break-keep text-meta text-ink-muted">{card.note}</p>
      ) : null}
      <div className="mt-auto flex items-center justify-end">
        <Button asChild size="sm" variant="ghost" data-testid={`ai-hub-open-${card.id}`}>
          <Link
            to={card.to}
            aria-label={formatMessage("aiHub.overview.openSection", { title: card.title })}
          >
            {formatMessage("aiHub.overview.open")}
            <ChevronRight aria-hidden="true" />
          </Link>
        </Button>
      </div>
    </Card>
  );
}

/**
 * 격자 아래 한 줄 「내 도구」 카드. 로그인이 풀린 도구를 알리는 띠는 개요 맨 위 「챙길 것」 카드로 옮겼다
 * (시안 10 H2 — 이 카드에는 칩만 선다).
 */
function PersonalToolsRow({ card }: { card: HubCardView }) {
  const formatMessage = useFormatMessage();
  const headingId = `ai-hub-card-${card.id}`;
  return (
    <Card
      role="group"
      aria-labelledby={headingId}
      data-testid={`ai-hub-card-${card.id}`}
      className="flex min-w-0 flex-col gap-admin-card-gap p-card"
    >
      <CardHead
        icon={sectionIcon(card.id)}
        iconTone="agent"
        title={card.title}
        titleId={headingId}
        chip={
          card.badge ? (
            <StatusChip tone="agent" testId="ai-hub-personal-chip">
              {card.badge}
            </StatusChip>
          ) : null
        }
        trailing={
          <Button asChild size="sm" variant="ghost" data-testid={`ai-hub-open-${card.id}`}>
            <Link
              to={card.to}
              aria-label={formatMessage("aiHub.overview.openSection", { title: card.title })}
            >
              {card.linkLabel}
              <ChevronRight aria-hidden="true" />
            </Link>
          </Button>
        }
      />
      <p className="break-keep text-label text-ink-muted">{card.meaning}</p>
      {card.chips.length > 0 ? (
        <ul
          className="flex flex-wrap items-center gap-2"
          aria-label={formatMessage("aiHub.overview.statusListLabel", { title: card.title })}
        >
          {card.chips.map((chip) => (
            <li key={chip.text} className="inline-flex">
              <StatusChip tone={statusTone(chip.tone)} numeric>
                {chip.text}
              </StatusChip>
            </li>
          ))}
        </ul>
      ) : null}
    </Card>
  );
}

export function AiHubOverview() {
  const overview = useAiHubOverview();
  const gridCards =
    overview.gridCards ?? overview.cards.filter((card) => card.id !== "accounts");
  const accounts =
    overview.accounts ?? overview.cards.find((card) => card.id === "accounts") ?? null;
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="ai-hub-overview">
      {overview.showMemberHero ? (
        <MemberHeroCard
          agents={overview.answeringAgents ?? []}
          count={overview.answeringCount ?? null}
        />
      ) : null}
      <div
        className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2"
        data-testid="ai-hub-section-grid"
      >
        {gridCards.map((card) => (
          <SectionCard key={card.id} card={card} />
        ))}
      </div>
      {accounts ? <PersonalToolsRow card={accounts} /> : null}
    </div>
  );
}
