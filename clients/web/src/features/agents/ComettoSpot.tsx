import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { avatarIdentity, defaultIdentityFace } from "@momo/core/features/workspace/avatar";
import type { AgentWorkingSignal } from "@momo/core/features/agents/workingSignal";
import type { RosterMember } from "@momo/core/lib/api";
import { createLazyPart } from "@/lib/lazyPart";
import type { ComettoPlace } from "./comettoFloor";
import { endedRunResult } from "./endedRuns";

// =============================================================================
// 코메토가 일하는 동안만 열리는 얼굴 자리 (#8097). 서는 자리는 닫힌 목록이다(ADR-0179 증보 2026-12-26 §1 표 D): 대화의 하는 일 줄 · 1:1 목록 ·
// 업무의 하고 있음 · ⌘K에서 기다리는 자리. 다른 에이전트와, 사진을 올린 코메토는 원래 얼굴 그대로다.
//
// 여기는 자리만 지킨다: 턴이 서면 재생기를 받아 세우고, 끝나면 마지막 모습(신남 · 놀람)을 한 번 하게 둔 뒤 원래 얼굴로 돌아간다. 받는 동안과 받지 못했을 때는
// 원래 얼굴이 같은 자리에 선다. 줄의 높이는 어느 때에도 바뀌지 않는다(`cometto.css`).
// =============================================================================

/** 자리가 턴에서 읽는 것. */
export type ComettoTurn = Pick<AgentWorkingSignal, "state" | "server" | "startedAtMs" | "runId">;

const player = createLazyPart(() => import("./ComettoAtWork").then(({ ComettoAtWork }) => ComettoAtWork));

/** 코메토의 얼굴로 서는 멤버인가. */
export const wearsCometto = (member: RosterMember | null | undefined): boolean =>
  defaultIdentityFace(member, avatarIdentity(member, typeof location === "undefined" ? null : location.origin), 0) !== null;

export function ComettoSpot({
  turn,
  place,
  face,
  ended,
  coming = false,
}: {
  turn: ComettoTurn | null;
  place: ComettoPlace;
  face: ReactNode;
  /** 줄이 따로 아는 결과. 끝났다는 프레임을 못 보고 읽어서 안 줄이 준다. */
  ended?: string;
  /** 곧 일할 것 같다: 아직 서지 않고 재생기만 받아 둔다. */
  coming?: boolean;
}) {
  const { Part } = useSyncExternalStore(player.subscribe, player.getState, player.getState);
  const [kept, keep] = useState<{ turn: ComettoTurn | null; end?: string }>({ turn });
  if (kept.turn !== turn) {
    keep({ turn, end: turn === null ? endedRunResult(kept.turn?.runId) ?? (ended === "cancelled" ? undefined : ended) : undefined });
  }
  const [shown, setShown] = useState(false);
  const up = turn !== null;
  useEffect(() => {
    if (up || coming) player.need();
  }, [up, coming]);
  const on = up || (kept.end !== undefined && shown);
  return (
    <span className="cometto-spot" data-cometto-spot={place} data-on={on || undefined}>
      <span className="cometto-spot-face" data-away={(on && shown) || undefined}>
        {face}
      </span>
      {on && Part && <Part turn={turn} end={kept.end} place={place} onShown={setShown} onEnd={() => keep({ turn: null })} />}
    </span>
  );
}
