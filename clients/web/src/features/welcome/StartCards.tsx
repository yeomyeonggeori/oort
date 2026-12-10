import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { fetchProviderLink } from "@momo/core/features/settings/api";
import { Check, X } from "lucide-react";
import type { MembershipRole } from "@momo/core/lib/api";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { StatusChip } from "@/design/ui/status-chip";
import { ObjetSlot } from "@/design/objet/ObjetSlot";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { openAiConnectReentry } from "./aiConnectReentry";
import { PhoneLinkChannelCard } from "./PhoneLinkChannelCard";
import { readPhoneLinkCard, subscribePhoneLinkCard } from "./phoneLinkCardStore";
import {
  START_CARD_AI_PERSONAL_PATH,
  START_CARD_AI_TEAM_PATH,
  START_CARD_COPY,
  START_CARD_INVITE_HREF,
  startCardsView,
  type StartCardEntry,
  type StartCardId,
} from "./startCardsModel";
import {
  markStartCard,
  readStartCards,
  readStartCardsSnapshot,
  subscribeStartCards,
} from "./startCardsStore";

// Reading this as: first-conversation start cards for internal team users on
// web+Tauri, density 6/10, motion 1/10.

// =============================================================================
// 첫 대화의 「시작 카드」 묶음 (#6840, ADR-0193 D26, 시안 O6).
//
// 첫 대화 채널의 글 목록 **위**에 선다(차례: 카드 묶음 → 글 → 킥오프 띠 → 입력창). 그래서 킥오프
// 띠와 함께 서도 겹치지 않는다. 어느 카드가 서는지는 `startCardsView` 한 곳이 정한다.
//
// - 권한이 없는 카드는 서지 않는다. 0장이면 머리 줄도 없다(묶음 전체가 없다).
// - 명부를 읽는 중이면 아무것도 그리지 않는다(자리 비움 — 골격이 섰다가 사라지며 글 목록을 흔들지
//   않게). 못 읽으면 카드를 세우지 않고 오류 띠도 두지 않는다(카드는 꼭 필요한 것이 아니다).
// - 끝낸 카드는 접힌 꼴(파선 · 흐린 제목 · 끝남 칩)로 남고, 닫으면 다시 서지 않는다. 닫는 순간 그
//   자리에 다시 여는 곳 한 줄이 서고 초점이 그 줄로 간다(닫기 단추가 사라져도 초점이 몸으로 떨어지지 않게).
// - 「폰에서도」는 지금 카드(`PhoneLinkChannelCard`)를 그대로 쓴다(같은 저장소 · 같은 동작 · 같은 문장). 겉모양만
//   다른 시작 카드와 같은 테두리 카드에 폰 오브제다(`look="card"`, ADR-0193 D22: 코메토는 환영 장 · 킥오프 띠에만).
// =============================================================================

const CARD_CLASS = "flex flex-wrap items-center gap-3 rounded-lg border py-2 pl-2 pr-2";

/**
 * 「AI 붙이기」의 여는 단추. 팀 AI(모델과 키)를 정할 수 있는지는 역할만으로 모른다: 서버는 그 화면의 값을
 * 인스턴스 운영자(관리자 역할 + 운영자 메일)에게만 연다(`GET /v1/provider/link` 200 / 403). AI 화면 · 팀 키 화면과
 * 같은 쿼리 키를 읽어(새 요청 0이거나 한 번) 운영자면 팀 AI 길, 아니면(대답 전 포함) 내 에이전트의 길로 간다.
 * 이 물음은 소유자 · 관리자에게만 간다 — 멤버는 묻지 않고 내 에이전트의 길이다.
 */
function AiCardAction({
  teamCandidate,
  label,
  onOpen,
}: {
  teamCandidate: boolean;
  label: string;
  onOpen: (path: string) => void;
}) {
  const operator = useQuery({
    queryKey: ["settings", "provider-link"],
    queryFn: fetchProviderLink,
    retry: false,
    enabled: teamCandidate,
  });
  const path = teamCandidate && operator.isSuccess ? START_CARD_AI_TEAM_PATH : START_CARD_AI_PERSONAL_PATH;
  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      onClick={() => onOpen(path)}
      data-testid="start-card-ai-action"
      data-path={path}
    >
      {label}
    </Button>
  );
}

export function StartCards({
  workspaceId,
  roster,
  role,
  hasPersonalAgent,
  offline = false,
  onPhoneDismissed,
}: {
  workspaceId: string;
  roster: "pending" | "error" | "ready";
  role: MembershipRole | undefined;
  hasPersonalAgent: boolean;
  offline?: boolean;
  /** 폰 카드를 끝까지 닫은 뒤 초점을 돌려줄 자리(입력창). */
  onPhoneDismissed?: () => void;
}) {
  const formatMessage = useFormatMessage();
  const navigate = useNavigate();
  const headingId = useId();
  // 구독 값은 한 줄 글자(같은 문서면 같은 값)이고, 판정은 그때마다 저장소를 다시 읽는다.
  useSyncExternalStore(
    subscribeStartCards,
    () => readStartCardsSnapshot(workspaceId),
    () => readStartCardsSnapshot(workspaceId)
  );
  const phone = useSyncExternalStore(
    subscribePhoneLinkCard,
    () => readPhoneLinkCard(workspaceId),
    () => readPhoneLinkCard(workspaceId)
  );
  const view = startCardsView({
    roster,
    role,
    hasPersonalAgent,
    phone,
    doc: readStartCards(workspaceId),
  });

  // 이번에 닫은 카드: 다시 여는 곳 한 줄로 이번 화면에만 남는다.
  const [closed, setClosed] = useState<readonly StartCardId[]>([]);
  // 폰 카드는 연결이 끝나도 [닫기]까지 기쁨 띠로 남는다(지금 카드 그대로). 저장소는 그 순간
  // dismissed 라 판정에서는 빠지므로, 이번 화면에서 한 번 선 폰 카드는 카드가 스스로 닫힐 때까지 둔다.
  const [phoneAlive, setPhoneAlive] = useState(false);
  const phoneInView = view.cards.some((card) => card.id === "phone");
  useEffect(() => {
    if (phoneInView) setPhoneAlive(true);
  }, [phoneInView]);

  const focusLineRef = useRef<StartCardId | null>(null);
  const lineRefs = useRef<Partial<Record<StartCardId, HTMLParagraphElement | null>>>({});
  useEffect(() => {
    const target = focusLineRef.current;
    if (target === null) return;
    focusLineRef.current = null;
    lineRefs.current[target]?.focus();
  });

  const cards: StartCardEntry[] = [...view.cards];
  if (phoneAlive && !phoneInView) {
    // 순서 자리(초대 · AI 다음)에 그대로 둔다.
    const at = cards.findIndex((card) => card.id === "agent");
    cards.splice(at === -1 ? cards.length : at, 0, { id: "phone", status: "todo" });
  }
  const rows: StartCardId[] = [];
  for (const id of ["invite", "ai", "phone", "agent"] as const) {
    if (cards.some((card) => card.id === id) || closed.includes(id)) rows.push(id);
  }
  if (rows.length === 0) return null;

  const close = (id: Exclude<StartCardId, "phone">) => {
    focusLineRef.current = id;
    setClosed((prev) => (prev.includes(id) ? prev : [...prev, id]));
    markStartCard(workspaceId, id, "dismissed");
  };

  const openAi = (path: string) => {
    markStartCard(workspaceId, "ai", "done");
    navigate(path);
  };

  const act = (id: Exclude<StartCardId, "phone" | "ai">) => {
    if (id === "invite") {
      navigate(START_CARD_INVITE_HREF);
      return;
    }
    openAiConnectReentry("agents");
  };

  return (
    <section
      aria-labelledby={headingId}
      // 묶음은 대화 판 높이의 2/5까지만 차지하고 그보다 길면 안에서 스크롤한다: 글 목록(아래 `flex-1`)이
      // 카드에 밀려 사라지지 않게(Acceptance 「글 목록을 가리지 않아요」, StartCards.browser.test가 잰다).
      className="start-cards flex max-h-2/5 min-h-0 shrink-0 flex-col gap-2 overflow-y-auto px-4 pb-2 pt-3"
      data-testid="start-cards"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={headingId} className="text-meta font-semibold text-ink-muted">
          {formatMessage("onboarding.startCards.heading")}
        </h2>
        <StatusChip tone="neutral" testId="start-cards-fold-note">
          {formatMessage("onboarding.startCards.foldNote")}
        </StatusChip>
      </div>
      <ul className="flex min-w-0 flex-col gap-2">
        {rows.map((id) => {
          if (id === "phone") {
            return (
              <li key={id} data-testid="start-card-phone">
                <PhoneLinkChannelCard
                  workspaceId={workspaceId}
                  offline={offline}
                  look="card"
                  onDismissed={() => {
                    setPhoneAlive(false);
                    onPhoneDismissed?.();
                  }}
                />
              </li>
            );
          }
          const copy = START_CARD_COPY[id];
          if (closed.includes(id)) {
            return (
              <li key={id}>
                <p
                  ref={(node) => {
                    lineRefs.current[id] = node;
                  }}
                  role="status"
                  tabIndex={-1}
                  className="break-keep rounded-md px-2 py-1 text-meta text-ink-muted focus-visible:focus-ring"
                  data-testid={`start-card-${id}-reentry`}
                >
                  {formatMessage(copy.reentry)}
                </p>
              </li>
            );
          }
          const entry = cards.find((card) => card.id === id);
          const done = entry?.status === "done";
          return (
            <li key={id}>
              <div
                className={cn(
                  CARD_CLASS,
                  done ? "border-dashed border-line bg-transparent" : "border-line bg-surface"
                )}
                data-testid={`start-card-${id}`}
                data-status={done ? "done" : "todo"}
              >
                <ObjetSlot name={copy.objet} size="small" />
                <div className="min-w-0 flex-1 break-keep">
                  <p
                    className={cn(
                      "text-body",
                      done ? "font-medium text-ink-muted" : "font-semibold text-ink"
                    )}
                  >
                    {formatMessage(copy.title)}
                  </p>
                  {!done && <p className="text-meta text-ink-muted">{formatMessage(copy.detail)}</p>}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {done && copy.done ? (
                    <StatusChip
                      tone="ok"
                      icon={<Check aria-hidden="true" />}
                      testId={`start-card-${id}-done`}
                    >
                      {formatMessage(copy.done)}
                    </StatusChip>
                  ) : id === "ai" ? (
                    <AiCardAction
                      teamCandidate={view.aiTeamCandidate}
                      label={formatMessage(copy.action)}
                      onOpen={openAi}
                    />
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => act(id)}
                      data-testid={`start-card-${id}-action`}
                    >
                      {formatMessage(copy.action)}
                    </Button>
                  )}
                  <IconButton
                    size="sm"
                    label={formatMessage("onboarding.startCards.close", {
                      title: formatMessage(copy.title),
                    })}
                    onClick={() => close(id)}
                    data-testid={`start-card-${id}-close`}
                    className="text-ink-muted"
                  >
                    <X aria-hidden="true" />
                  </IconButton>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
