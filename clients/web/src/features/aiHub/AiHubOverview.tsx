import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Bot, Brain, ChevronRight, KeyRound, Plug, Sparkles, Terminal } from "lucide-react";
import type { AiPillTone } from "@momo/core/features/settings/aiLinkPill";
import type { RosterMember } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { CardHead } from "@/design/ui/card-head";
import { PermissionIndicator } from "@/design/ui/permission-indicator";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { AgentNameLinks } from "./AgentNameLinks";
import { StateWord } from "@/design/ui/state-word";
import type { ChipTone, HubCardId, HubCardView } from "./aiHubOverviewModel";
import { useAiHubOverview } from "./useAiHubOverview";

function stateTone(tone: ChipTone): AiPillTone {
  return tone === "ok" || tone === "warn" ? tone : "mute";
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

function MemberHeroCard({ agents }: { agents: readonly RosterMember[] }) {
  const formatMessage = useFormatMessage();
  const headingId = "ai-hub-hero-member-title";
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
      />
      {agents.length > 0 ? (
        <AgentNameLinks agents={agents} labelledBy={headingId} testId="ai-hub-hero-agents" />
      ) : (
        <p className="text-meta text-ink-muted">{formatMessage("aiHub.hero.noAgents")}</p>
      )}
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
      />
      <p className="break-keep text-label text-ink-muted">{card.meaning}</p>
      {card.agentPreviews && card.agentPreviews.length > 0 ? (
        <ul
          className="flex min-w-0 flex-col gap-1"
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
              <StateWord tone={stateTone(chip.tone)}>{chip.text}</StateWord>
            </li>
          ))}
        </ul>
      ) : null}
      {card.permission ? (
        <div className="flex items-center">
          <PermissionIndicator
            scope={card.permission}
            // 서버가 거절한 읽기일 때만 채워진다(`aiHubOverviewModel`).
            canChange={false}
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
              <StateWord tone={stateTone(chip.tone)}>{chip.text}</StateWord>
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
        <MemberHeroCard agents={overview.activeAgents ?? []} />
      ) : null}
      <div
        className="grid min-w-0 grid-cols-1 gap-4 @2xl:grid-cols-2"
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
