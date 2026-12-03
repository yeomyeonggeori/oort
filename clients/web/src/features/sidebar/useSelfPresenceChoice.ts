import { useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  setPresenceStatus,
  uuidEq,
  type PresenceStatus,
  type RosterMember,
} from "@momo/core/lib/api";
import { notificationRulesQueryKey } from "@/features/settings/notificationRulesKey";
import { paintPresence } from "./useSelfPresenceWrite";

// =============================================================================
// 프로필 메뉴 「상태 ›」의 고르기 (#6082, 2026-11-30 시안 3 S1 「안 가」).
//
// 하위 메뉴에는 잠기는 줄을 두지 않는다(README 「메뉴」 2번). 그래서 쓰기가 나가는 동안에도 줄은 잠기지 않고, 고르면
// 메뉴가 곧바로 닫힌다. 이 훅이 그 약속을 지는 자리다:
//
// - **곧바로 칠한다.** 고른 순간 명부의 내 행을 칠해서 머리 카드 · 사진의 점 · 「상태」 줄의 낱말이 함께 바뀐다
//   (`paintPresence`, 방해 금지 창의 쓰기와 같은 칠하기).
// - **마지막에 고른 것이 이긴다.** 쓰기는 한 번에 하나만 나간다. 나가는 동안 또 고르면 그 값을 기억했다가 앞의 쓰기가
//   끝난 뒤 보낸다(사이에 고른 값은 건너뛴다). 둘을 함께 보내면 서버가 받는 차례가 고른 차례와 같다는 보장이 없다.
// - **못 바꾸면 돌아간다.** 마지막 쓰기가 실패하면 서버가 받은 마지막 값(처음 값 또는 앞서 성공한 쓰기)으로 행을
//   되돌리고, 그 값을 `failed`로 내준다. 카드가 프로필 줄 위에 한 줄을 띄우고 「다시 시도」가 같은 값을 다시 고른다.
//   앞의 쓰기가 실패해도 뒤에 고른 값이 있으면 그것을 보낸다(앞의 실패는 지나간 값이라 말하지 않는다).
//
// 메뉴가 닫혀도 남는 카드(`ProfileCard`)가 이 훅을 쥔다: 판과 함께 사라지는 부품의 콜백은 응답을 받지 못한다.
// 방해 금지는 여기로 오지 않는다(기한 창이 `useSelfPresenceWrite`로 한 번 쓴다, ADR-0204 D2).
// =============================================================================

export type ChoosableStatus = Exclude<PresenceStatus, "dnd">;

export function useSelfPresenceChoice(workspaceId: string, selfMemberId: string) {
  const client = useQueryClient();
  const [failed, setFailed] = useState<ChoosableStatus | null>(null);
  /** 아직 서버가 받았다고 답하지 않은 마지막 고르기. */
  const wanted = useRef<ChoosableStatus | null>(null);
  const running = useRef(false);
  /** 서버가 받은 마지막 명부(고르기 직전 값, 쓰기가 성공할 때마다 그 값으로 옮긴다). 실패하면 이리로 돌아간다. */
  const confirmed = useRef<RosterMember[] | undefined>(undefined);

  const paint = useCallback(
    (rows: RosterMember[] | undefined, status: ChoosableStatus) =>
      rows?.map((row) =>
        uuidEq(row.id, selfMemberId) ? paintPresence(row, { status }) : row
      ),
    [selfMemberId]
  );

  const choose = useCallback(
    (status: ChoosableStatus) => {
      const rosterKey = ["roster", workspaceId];
      setFailed(null);
      if (!running.current) {
        confirmed.current = client.getQueryData<RosterMember[]>(rosterKey);
      }
      wanted.current = status;
      void client.cancelQueries({ queryKey: rosterKey });
      client.setQueryData<RosterMember[]>(rosterKey, (rows) => paint(rows, status));
      if (running.current) return;
      running.current = true;
      void (async () => {
        let sent: ChoosableStatus | null = null;
        let lastFailed = false;
        while (wanted.current !== null && wanted.current !== sent) {
          const next: ChoosableStatus = wanted.current;
          sent = next;
          try {
            await setPresenceStatus(workspaceId, { status: next });
            lastFailed = false;
            confirmed.current = paint(confirmed.current, next);
          } catch {
            lastFailed = true;
          }
          // 서버는 방해 금지에서 나올 때 알림 일시 중지를 되돌린다(ADR-0124 증보 2 D8). 성공이든 실패든 규칙은 다시
          // 읽는다: 실패해도 서버가 어디까지 적용했는지 이쪽은 모른다(`useSelfPresenceWrite`와 같다).
          void client.invalidateQueries({
            queryKey: notificationRulesQueryKey(workspaceId),
          });
        }
        running.current = false;
        wanted.current = null;
        if (lastFailed && sent !== null) {
          client.setQueryData(rosterKey, confirmed.current);
          setFailed(sent);
        }
        confirmed.current = undefined;
        // 서버의 방송이 같은 워크스페이스 사람들이 보는 진실이다: 다시 읽어 이 기기를 맞춘다.
        void client.invalidateQueries({ queryKey: rosterKey });
      })();
    },
    [client, paint, workspaceId]
  );

  const dismiss = useCallback(() => setFailed(null), []);

  return { choose, failed, dismiss };
}
