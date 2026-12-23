import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { uuidEq } from "@momo/core/lib/api";
import { idKey } from "@momo/core/features/workspace/directory";
import { useOptionalSession } from "@/app/session";
import { ChatShell } from "@/features/chat/ChatShell";
import { useChannels } from "@/features/workspace/useWorkspace";
import { ChannelPreviewScreen } from "./ChannelPreviewScreen";
import { useArchivedChannels } from "./useChannelArchive";

// =============================================================================
// `/` 와 `/c/{id}` 의 자리를 함께 맡는 얇은 길 (ADR-0224 D5 #5844, #6377).
// `/` 와 내 채널 목록에 있는 `/c/{id}` 는 대화(`ChatShell`), 목록에 없는 `/c/{id}` 는 미리 보기다.
// 두 경로가 같은 컴포넌트를 써야 로그인 직후 `/` 에서 같은 채널(`/c/{id}`)을 다시 눌러도 `ChatShell` 이
// 언마운트·재마운트되지 않고 글 · 반응 · 고정 목록을 한 번 더 읽지 않는다(#6377).
//
// 미리 보기를 `ChatShell` 안에서 가르지 않은 까닭: `ChatShell` 은 마운트되는 순간 이력 읽기 · 실시간 구독 · 읽음 알림 · 보고 있음
// 신호를 건다. 참여하지 않은 채널에서 그것들이 돌면 403 이 나고 구독이 열린다 — 이 길은 그것들이 **아예 돌지 않게** 길 밖에서 고른다.
//
// 「내 목록에 없다」가 「멤버가 아니다」는 아니다. 목록은 주기적으로 다시 읽지 않아(30초 지나 다시 붙을 때만) 새로 추가된 채널이나 알림
// 링크가 낡은 목록과 만날 수 있다. 그래서 모르는 id 를 만나면 목록을 **한 번 새로 읽고**(그동안 골격) 그래도 없을 때만 미리 보기로 간다.
// 보관된 채널은 기본 목록에 없어 보관 목록에서도 찾는다(#8100). 내가 멤버면 `ChatShell` 이 읽기 전용으로 연다.
// =============================================================================

/** 목록을 방금(이 시간 안에) 읽었으면 한 번 더 읽지 않는다 — 처음 열 때 목록 읽기와 겹치는 요청을 없앤다. */
const FRESH_LIST_MS = 3000;

function ChannelRouteWithSession({ workspaceId }: { workspaceId: string }) {
  const { channelId } = useParams();
  const channels = useChannels(workspaceId);
  const archived = useArchivedChannels(workspaceId);
  const { refetch, dataUpdatedAt, isFetching } = channels;
  // 모르는 id 에 대해 목록을 새로 읽는 확인이 끝난 id(소문자 정규화). 확인은 id 마다 한 번이다.
  const [checked, setChecked] = useState<string | null>(null);
  const attempted = useRef<string | null>(null);
  const channelKey = channelId === undefined ? null : idKey(channelId);

  const listed = channels.data !== undefined;
  const archivedChannel = channelId === undefined ? undefined : archived.channels.find((c) => uuidEq(c.id, channelId));
  const known = channelId === undefined || archivedChannel !== undefined || (listed && channels.data.some((c) => uuidEq(c.id, channelId)));
  const awaitingCheck =
    listed && !known && checked !== channelKey && (isFetching || Date.now() - dataUpdatedAt >= FRESH_LIST_MS);

  useEffect(() => {
    if (!listed || known || channelKey === null || checked === channelKey) return;
    // 이미 다시 읽는 중이면(낡은 목록은 마운트가 먼저 다시 읽는다) 그 답을 기다린다 — 같은 읽기를 두 번 보내지 않는다.
    if (isFetching) return;
    if (Date.now() - dataUpdatedAt < FRESH_LIST_MS || attempted.current === channelKey) {
      setChecked(channelKey);
      return;
    }
    attempted.current = channelKey;
    let live = true;
    void refetch().finally(() => {
      if (live) setChecked(channelKey);
    });
    return () => {
      live = false;
    };
  }, [listed, known, channelKey, checked, dataUpdatedAt, isFetching, refetch]);

  // 목록을 못 읽었으면(오프라인 · 실패) 예전처럼 `ChatShell` 이 자기 상태로 말한다.
  if (channels.isError && !listed) return <ChatShell />;
  if (known || channelId === undefined) return <ChatShell archivedChannel={archivedChannel} />;
  // 목록을 기다리거나 새로 읽는 동안은 골격만 서고 미리 보기 요청은 나가지 않는다.
  return <ChannelPreviewScreen channelId={channelId} loadingOnly={!listed || awaitingCheck || archived.pending} />;
}

export function ChannelRoute() {
  const session = useOptionalSession();
  // 셸을 스텁한 라우트 단위 시험처럼 세션 공급자 밖에서는 목록 조회 없이 대화 셸로 넘긴다.
  if (session === null) return <ChatShell />;
  return <ChannelRouteWithSession workspaceId={session.workspaceId} />;
}
