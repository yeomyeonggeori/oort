import { useEffect, useRef, useState } from "react";
import { comettoDoingOf, comettoEndOf, comettoHanded, comettoPlan, comettoPlanTurnsIn } from "@momo/core/features/cometto/doing";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { ComettoSprite } from "@/design/brand/ComettoSprite";
import { COMETTO_WORK_ART } from "@/design/brand/comettoMotionArt";
import { useComettoFloor, type ComettoPlace } from "./comettoFloor";
import type { ComettoTurn } from "./ComettoSpot";

// =============================================================================
// 일하는 코메토 (#8097, 확정 시안 「일하는 코메토」 A 톡톡 + C 굴리기). 무엇을 몇 바퀴 하는지는 코어의 규칙(`features/cometto/doing`)이 정한다.
//
// **첫 묶음에 싣지 않는다.** 코메토가 처음 일할 때 `ComettoSpot` 이 받아 세운다. 그림이 오기 전과 받지 못했을 때는 원래 얼굴이 그 자리에 선다.
// =============================================================================

/** 끝나는 순간에 쓸 그림을 미리 받아 두는 때. 금방 끝나는 답은 받지 않는다. */
const GLAD_READY_MS = 1_200;

export function ComettoAtWork({
  turn,
  end,
  place,
  onShown,
  onEnd,
}: {
  /** 지금 열린 턴. 끝났으면 `null`. */
  turn: ComettoTurn | null;
  /** 끝난 턴의 결과. */
  end: string | undefined;
  place: ComettoPlace;
  /** 첫 그림이 섰다 · 내려갔다. */
  onShown: (shown: boolean) => void;
  /** 원래 얼굴로 돌아갈 때. */
  onEnd: () => void;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const reduced = usePrefersReducedMotion();
  const first = useComettoFloor(box, place);
  const doing = turn ? comettoDoingOf(turn) : comettoEndOf(end) ?? "done";
  const handed = turn !== null && comettoHanded(turn);

  // 시작한 때를 모르는 턴은 처음 본 때부터 센다.
  const began = useRef({ doing, at: Date.now() });
  if (began.current.doing !== doing) began.current = { doing, at: Date.now() };
  const facts = { doing, handed, forMs: Math.max(0, Date.now() - (turn?.startedAtMs ?? began.current.at)) };
  const plan = comettoPlan(facts);
  const turnsAt = comettoPlanTurnsIn(facts);
  const [, look] = useState(0);
  useEffect(() => {
    if (turnsAt === null) return;
    const timer = window.setTimeout(() => look((n) => n + 1), turnsAt + 20);
    return () => window.clearTimeout(timer);
  });

  const over = turn === null;
  const told = useRef({ onShown, onEnd });
  told.current = { onShown, onEnd };
  // 움직이지 않는 자리에서는 마지막 모습도 없다.
  useEffect(() => {
    if (over && (reduced || !first)) told.current.onEnd();
  }, [over, reduced, first]);
  useEffect(() => {
    if (reduced) told.current.onShown(true);
  }, [reduced]);
  useEffect(() => () => told.current.onShown(false), []);

  const art = COMETTO_WORK_ART[place === "card" ? "card" : "line"];
  useEffect(() => {
    if (reduced) return;
    const timer = window.setTimeout(() => void (new Image().src = art.excited ?? ""), GLAD_READY_MS);
    return () => window.clearTimeout(timer);
  }, [art, reduced]);

  return (
    <span ref={box} aria-hidden="true" className="cometto-at-work" data-cometto-at-work={place} data-doing={doing}>
      <ComettoSprite
        script={plan.steps}
        then={plan.then}
        art={art}
        seams="roll"
        prompt
        paused={!first}
        reduced={reduced}
        onStep={() => told.current.onShown(true)}
        onEnd={() => told.current.onEnd()}
        className="absolute inset-0"
      />
    </span>
  );
}
