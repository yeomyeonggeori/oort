import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { fetchMyBlocks, hiddenAuthors, myBlocksKey, type MemberBlock } from "@momo/core/features/moderation/blocks";
import { deskKey } from "@momo/core/features/moderation/deskList";
import { DM_UNAVAILABLE } from "@momo/core/features/moderation/dmUnavailable";
import { fetchMyReports, isModerationChanged, myReportsKey, reportedMessageIds } from "@momo/core/features/moderation/mine";
import { subscribeRestOutcome } from "@momo/core/lib/http";
import { useSession } from "@/app/session";
import { DM_DELIVERY, dmDeliveryQueryKey } from "@/features/chat/dmDeliveryKey";
import { useDirectory } from "@/features/workspace/useWorkspace";
import { getCurrentSlot } from "@/lib/session";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { HiddenContext, NOTHING_HIDDEN, type HiddenReports } from "./hiddenContext";
import { preloadHiddenParts } from "./hiddenParts";
import { readStoredHidden, storeHidden } from "./hiddenStore";
import { ReportCard } from "./LazyReportCard";
import type { ReportRequest } from "./ReportCard";
import { useRequesters } from "./useRequesters";

// =============================================================================
// 내가 한 신고와 내가 차단한 사람의 목록을 앱에서 한 벌만 읽는다 (ADR-0241 D5 · D6). 두 목록은 저마다다: 한쪽을 못 읽거나 한쪽 길이 없어도 다른
// 쪽은 그대로 가린다.
//
//   저장된 목록이 있다      그것으로 바로 가리고, 뒤에서 새로 읽는다. 못 읽으면 그대로 쓴다.
//   한 번도 못 읽었다       답을 1초까지만 기다린다(`book`이 비어 글을 그리지 않는다). 그 뒤이거나 읽기가 실패했으면 글을 보이고, 답이 오면 그때 가린다.
//   404                    그 길이 없는 옛 서버다: 가릴 것이 없고, 저장된 것도 지운다.
//
// 다른 기기에서 신고하거나 차단하면 개인 통로의 신호로, 켜고 처음 이어지거나 끊겼다 이어지면 이어진 때에 다시 읽는다. 관리자의 처리함도 같은 신호로 온다.
// =============================================================================

/** 기기에 둔 목록이 없을 때 답을 기다리는 시간. 신고해 본 적 없는 사람도 처음 한 번은 여기를 지난다. */
export const FIRST_ANSWER_MS = 1_000;

const idsOf = (answer: unknown) => (answer === null ? null : reportedMessageIds(answer));
const NO_BLOCKS: readonly MemberBlock[] = [];

/** 마지막으로 아는 답: 받은 것, 없으면 저장된 것. `null`은 옛 서버, `undefined`는 한 번도 못 읽었다. */
function useKnown<T>(data: T | null | undefined, stored: () => T | undefined): T | null | undefined {
  const [first] = useState(stored);
  const known = useRef<T | null | undefined>(first);
  if (data !== undefined) known.current = data;
  return known.current;
}

export function HiddenProvider({ enabled = true, children }: { enabled?: boolean; children: ReactNode }) {
  const { workspaceId, session, realtime } = useSession();
  const memberId = session.member.id;
  const owner = `${workspaceId}:${memberId}`.toLowerCase();
  const client = useQueryClient();
  // 계정을 바꾸면 이 공급자가 새로 선다(`AccountQueryProvider`). 칸은 선 때의 것으로 잡는다: 바뀌는 순간에 앞 계정의 목록을 새 칸에 적지 않게.
  const [slot] = useState(getCurrentSlot);
  const reports = useGuardedCachedQuery({
    queryKey: myReportsKey(workspaceId, memberId),
    queryFn: () => fetchMyReports(workspaceId),
    select: idsOf,
    enabled,
  });
  const blockList = useGuardedCachedQuery({
    queryKey: myBlocksKey(workspaceId, memberId),
    queryFn: () => fetchMyBlocks(workspaceId),
    enabled,
  });
  // 저장된 목록은 그리기 전에 읽는다: 가린 것이 있는 기기는 첫 그림부터 가려져 있다.
  const ids = useKnown<readonly string[]>(reports.data, () => readStoredHidden(slot, owner));
  const blocks = useKnown<readonly MemberBlock[]>(blockList.data, () =>
    readStoredHidden(slot, owner, "blocked")?.map((id) => ({ memberId: id, blockedAtMs: 0 }))
  );
  // 이 앱에서 방금 신고한 글. 신고는 물릴 수 없으므로, 신고보다 먼저 떠난 읽기의 답이 늦게 와도 다시 비치지 않게 늘 더한다.
  const [added, setAdded] = useState<readonly string[]>([]);
  // 신고 창은 줄이 아니라 여기서 연다: 보내면 그 줄은 가린 글로 바뀌고, 결과는 그 뒤에도 서 있어야 한다.
  const [request, setRequest] = useState<ReportRequest | null>(null);
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), FIRST_ANSWER_MS);
    return () => clearTimeout(timer);
  }, []);

  // 그린 그 순간에 적는다. 뒤로 미루면(`useEffect`) 그 사이의 로그아웃이 지운 자리에 다시 적힌다.
  useLayoutEffect(() => {
    if (!enabled || ids === undefined) return;
    storeHidden(slot, owner, ids && [...new Set([...ids, ...added])]);
    if (ids?.length || added.length) preloadHiddenParts();
  }, [enabled, slot, owner, ids, added]);
  useLayoutEffect(() => {
    if (!enabled || blocks === undefined) return;
    storeHidden(slot, owner, blocks && blocks.map((block) => block.memberId), "blocked");
    if (blocks?.length) preloadHiddenParts();
  }, [enabled, slot, owner, blocks]);

  // 풀었으면(다른 기기에서 했어도) 열려 있지 않은 1:1의 옛 답은 버린다: 다음에 열 때 잠긴 채 시작하지 않게. 열려 있는 방은 스스로 다시 묻는다.
  const people = useRef<readonly string[]>([]);
  useEffect(() => {
    const now = (blocks ?? NO_BLOCKS).map((block) => block.memberId);
    if (people.current.some((id) => !now.includes(id))) client.removeQueries({ queryKey: [DM_DELIVERY, workspaceId], type: "inactive" });
    people.current = now;
  }, [blocks, client, workspaceId]);

  // 켤 때의 읽기가 아직 오는 중이면 `refetchQueries`는 새로 읽지 않고 그 읽기에 얹힌다. 신고보다 먼저 떠난 읽기이고 실패할 수도 있어서, 끝난 뒤에 한 번 더 읽는다.
  const reread = useCallback(
    async (queryKey: readonly unknown[]) => {
      const mine = { queryKey, type: "active" } as const;
      const now = client.getQueryState(queryKey);
      if (now?.fetchStatus === "fetching" && now.data === undefined) await client.refetchQueries(mine);
      await client.refetchQueries(mine);
    },
    [client]
  );

  const { requesters, askRequester, askAgain } = useRequesters(workspaceId);
  useEffect(() => {
    if (!enabled || !realtime?.subscribePersonal) return;
    const again = () => {
      void reread(myReportsKey(workspaceId, memberId));
      void reread(myBlocksKey(workspaceId, memberId));
      // 처리함은 지금 화면에 있는 것만 읽는다. 관리자가 아니면 읽을 것이 없다.
      void client.invalidateQueries({ queryKey: deskKey(workspaceId, memberId) });
    };
    return realtime.subscribePersonal(memberId, {
      onFrame: (frame) => {
        if (isModerationChanged(frame)) again();
      },
      // 처음 이어진 것도 다시 읽는다: 켤 때의 읽기가 실패했거나, 읽고 나서 이어지기까지의 신고를 놓쳤을 수 있다.
      onResync() {
        again();
        askAgain();
      },
    });
  }, [enabled, realtime, workspaceId, memberId, client, reread, askAgain]);

  // 무엇을 하다가든 「새 말을 받지 않는다」는 거절을 받으면 그 방의 칸을 잠그고 다시 묻는다(D6).
  useEffect(() => {
    if (!enabled) return;
    return subscribeRestOutcome((outcome) => {
      if (outcome.kind !== "response" || outcome.status !== 409 || outcome.code !== DM_UNAVAILABLE) return;
      const room = /\/channels\/([^/]+)\//.exec(outcome.target)?.[1];
      if (room !== undefined) {
        client.setQueryData(dmDeliveryQueryKey(workspaceId, room), (now: object | null | undefined) => ({ agentMemberId: null, ownerMemberId: null, state: null, ...now, canSend: false }));
      }
      void client.invalidateQueries({ queryKey: [DM_DELIVERY, workspaceId] });
    });
  }, [enabled, client, workspaceId]);

  // 차단한 사람의 개인 에이전트를 알려면 명부가 있어야 한다. 명부도 첫 1초까지는 기다린다.
  const roster = useDirectory(workspaceId, enabled && !!blocks?.length);
  const members = roster.directory.members;
  // 명부는 접속 점 때문에 자주 바뀐다. 가릴 사람이 그대로면 목록을 다시 접지 않는다.
  const authors = useMemo(() => [...hiddenAuthors((blocks ?? NO_BLOCKS).map((block) => block.memberId), members)].join(), [blocks, members]);
  const waits = (list: unknown, failed: boolean) => list === undefined && !late && !failed;
  const waiting = waits(ids, reports.isError) || waits(blocks, blockList.isError) || (!!blocks?.length && members.length === 0 && !late && roster.error === null);
  const book = useMemo(() => {
    if (!enabled) return NOTHING_HIDDEN;
    if (waiting) return null;
    if (!ids && !authors) return NOTHING_HIDDEN;
    const reported = new Set(ids ? [...ids, ...added] : []);
    return authors ? { reported, blocked: new Set(authors.split(",")) } : { reported };
  }, [enabled, waiting, ids, added, authors]);

  const value = useMemo<HiddenReports>(
    () => ({
      book,
      canReport: enabled && !!ids,
      hide(messageId: string) {
        setAdded((now) => [...now, messageId.toLowerCase()]);
        void reread(myReportsKey(workspaceId, memberId));
      },
      report: setRequest,
      canBlock: enabled && !!blocks,
      blocks: blocks ?? NO_BLOCKS,
      setBlock(blocked, block) {
        const queryKey = myBlocksKey(workspaceId, memberId);
        const id = blocked.toLowerCase();
        // 차단보다 먼저 떠난 읽기의 답이 늦게 와서 되돌리지 않게 그 읽기는 버린다.
        void client.cancelQueries({ queryKey }).then(() => {
          client.setQueryData<MemberBlock[] | null>(queryKey, (now) => [...(block ? [block] : []), ...(now ?? []).filter((one) => one.memberId !== id)]);
          return reread(queryKey);
        });
      },
      requesters,
      askRequester,
    }),
    [enabled, book, ids, blocks, reread, client, workspaceId, memberId, requesters, askRequester]
  );
  return (
    <HiddenContext.Provider value={value}>
      {children}
      <ReportCard request={request} onClose={() => setRequest(null)} />
    </HiddenContext.Provider>
  );
}
