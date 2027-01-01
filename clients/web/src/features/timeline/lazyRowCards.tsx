import { useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import type { Message } from "@momo/core/lib/api";
import { unfurlsFor, type UnfurlMap } from "@momo/core/features/timeline/unfurl";
import { rowPresentation } from "@momo/core/features/timeline/rowModel";
import { LoadFailed } from "@/features/common/LoadFailed";
import { Skeleton } from "@/features/common/States";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { createLazyPart } from "@/lib/lazyPart";

// 대화의 초점을 가로채지 않고 실패한 카드 자리에서만 다시 받는다.
function rowCard<P extends object>(load: () => Promise<ComponentType<P>>, silent = false) {
  const part = createLazyPart(load);
  function Card(props: P) {
    const t = useFormatMessage();
    const state = useSyncExternalStore(part.subscribe, part.getState, part.getState);
    useEffect(() => part.need(), []);
    if (state.Part) return <state.Part {...props} />;
    if (state.status === "waiting") return silent ? null : <Skeleton ready={false} rows={2} />;
    return <LoadFailed message={t("app.load.failed")} retryLabel={t("app.load.retry")} busy={state.busy} onRetry={() => void part.retry()} />;
  }
  return Object.assign(Card, part);
}

// 조회 결과가 없을 때는 원래도 자리를 차지하지 않는 부가 정보다.
export const MemoryReceiptChip = rowCard(() => import("@/features/memory/MemoryReceiptChip").then((m) => m.MemoryReceiptChip), true);
export const RunProposalCards = rowCard(() => import("@/features/memory/ProposalCard").then((m) => m.RunProposalCards), true);
export const MissedSummary = rowCard(() => import("@/features/memory/MissedSummary").then((m) => m.MissedSummary), true);
export const StartCards = rowCard(() => import("@/features/welcome/StartCards").then((m) => m.StartCards), true);
export const AgentCard = rowCard(() => import("./AgentCard").then((m) => m.AgentCard));
export const AttachmentList = rowCard(() => import("./AttachmentList").then((m) => m.AttachmentList));
export const UnfurlCard = rowCard(() => import("./UnfurlCards").then((m) => m.UnfurlCard));
export const UnfurlCards = rowCard(() => import("./UnfurlCards").then((m) => m.UnfurlCards));
export const ArtifactCard = rowCard(() => import("./ArtifactCard").then((m) => m.ArtifactCard));

// 처음 세울 때만 해당 카드가 글과 함께 오도록 한다. 이미 읽던 대화는 다시 가리지 않는다.
export function useHoldForRowCards(
  messages: readonly Message[],
  ready: boolean,
  directory: Directory,
  unfurls?: UnfurlMap,
  showStartCards = false
) {
  const start = useSyncExternalStore(StartCards.subscribe, StartCards.getState, StartCards.getState);
  const attachments = useSyncExternalStore(AttachmentList.subscribe, AttachmentList.getState, AttachmentList.getState);
  const links = useSyncExternalStore(UnfurlCards.subscribe, UnfurlCards.getState, UnfurlCards.getState);
  const agent = useSyncExternalStore(AgentCard.subscribe, AgentCard.getState, AgentCard.getState);
  const artifact = useSyncExternalStore(ArtifactCard.subscribe, ArtifactCard.getState, ArtifactCard.getState);
  const room = messages[0]?.channelId ?? "";
  const stood = useRef<string | null>(null);
  const [gaveUp, setGaveUp] = useState<string | null>(null);
  let needAgent = false;
  let needArtifact = false;
  let needAttachments = false;
  let needLinks = false;
  const first = ready && room !== "" && stood.current !== room && stood.current !== "" && gaveUp !== room;
  // 시작 카드는 글 목록 위에 이미 마운트되어 스스로 받는다.
  const needStart = first && showStartCards && start.status === "waiting";
  if (first) {
    needAttachments = attachments.status === "waiting" && messages.some((m) => m.state !== "deleted" && m.attachments?.length);
    needLinks = links.status === "waiting" && !!unfurls && messages.some((m) => m.state !== "deleted" && unfurlsFor(unfurls, m.id).length);
    for (const message of messages) {
      if ((needAgent || agent.status !== "waiting") && (needArtifact || artifact.status !== "waiting")) break;
      const row = rowPresentation(message, memberFor(directory, message.authorMemberId)?.kind);
      if (row.card) needAgent = agent.status === "waiting";
      if (row.artifact) needArtifact = artifact.status === "waiting";
    }
  }
  const hold = needStart || needAgent || needArtifact || needAttachments || needLinks;
  useEffect(() => {
    if (needAttachments) AttachmentList.need();
    if (needLinks) UnfurlCards.need();
    if (needAgent) AgentCard.need();
    if (needArtifact) ArtifactCard.need();
  }, [needAgent, needArtifact, needAttachments, needLinks]);
  useEffect(() => {
    if (!hold) {
      stood.current = ready ? room : null;
      return;
    }
    const timer = window.setTimeout(() => setGaveUp(room), 4000);
    return () => window.clearTimeout(timer);
  }, [hold, ready, room]);
  return hold;
}
