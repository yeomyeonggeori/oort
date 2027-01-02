import {
  comettoDoingOf,
  comettoEndOf,
  comettoHanded,
  comettoPlan,
  comettoPlanTurnsIn,
} from '@momo/core/features/cometto/doing';
import type {AgentWorkingSignal} from '@momo/core/features/agents/workingSignal';
import type {RosterMember} from '@momo/core/lib/api';
import {avatarIdentity, defaultIdentityFace} from '@momo/core/features/workspace/avatar';
import React, {useEffect, useRef, useState} from 'react';
import {StyleSheet, View} from 'react-native';

import {COMETTO_SMALL_ART} from '../../design/brand/comettoMotion';
import {ComettoSprite} from '../../design/brand/ComettoSprite';
import {useReduceMotion} from '../../lib/useReduceMotion';
import {useComettoFloor, type ComettoPlace, type ComettoPullPlace} from './comettoFloor';
import {endedRunResult} from './endedRuns';

// =============================================================================
// 코메토가 일하는 동안만 열리는 얼굴 자리 (#8097, 확정 시안 「일하는 코메토」 A 톡톡 + C 굴리기). 폰의 자리는 셋이다(ADR-0179 증보 2026-12-26 §1 표 D):
// 대화의 하는 일 줄 48 · 홈 줄의 얼굴 자리 62 · 내 업무의 하고 있음 카드 96. 다른 에이전트와, 사진을 올린 코메토는 원래 얼굴 그대로다.
//
// 무엇을 몇 바퀴 하는지는 코어의 규칙(`features/cometto/doing`)이 정한다. 턴이 끝나면 마지막 모습(신남 · 놀람)을 한 번 하고 원래 얼굴로 돌아간다. 무엇으로 끝났는지
// 모르거나, 그 순간에 이 자리가 움직이지 않고 있으면 곧바로 원래 얼굴이다.
// =============================================================================

/** 자리가 턴에서 읽는 것. */
export type ComettoTurn = Pick<AgentWorkingSignal, 'state' | 'server' | 'startedAtMs' | 'runId'>;

/** 코메토의 얼굴로 서는 멤버인가. */
export const wearsCometto = (member: RosterMember | null | undefined): boolean => defaultIdentityFace(member, avatarIdentity(member), 0) !== null;

interface SpotProps {
  place: Exclude<ComettoPlace, 'ask' | ComettoPullPlace>;
  /** 그림 칸의 한 변. */
  size: number;
  /** 이 자리가 보이는가. 덮였거나 꺼진 화면에서는 줄도 서지 않는다. */
  live: boolean;
}

export function ComettoSpot({turn, was = turn, face = null, room, onOver, onShown, stays = false, ...work}: SpotProps & {
  turn: ComettoTurn | null;
  /** 이 자리가 새로 서기 전에 하던 턴. 서는 순간 이미 끝나 있어도 마지막 모습을 한다. */
  was?: ComettoTurn | null;
  /** 일하지 않을 때와, 그림이 풀리기 전의 얼굴. */
  face?: React.ReactElement | null;
  /** 줄에서 차지하는 한 변. 그림은 그 가운데에 넘쳐 선다. */
  room: number;
  /** 마지막 모습까지 마쳤다. */
  onOver?: () => void;
  /** 온몸이 섰다(첫 그림이 풀렸다). */
  onShown?: () => void;
  /** 마지막 모습을 마쳐도 얼굴로 돌아가지 않고 그대로 선다. 부르는 쪽이 자리를 접으며 걷는다. */
  stays?: boolean;
}): React.JSX.Element | null {
  const [before, keep] = useState<{turn: ComettoTurn | null; end?: string}>({turn: was});
  const kept = before.turn === turn ? before : {turn, end: turn === null ? endedRunResult(before.turn?.runId) : undefined};
  if (kept !== before) keep(kept);
  const on = turn !== null || kept.end !== undefined;
  const [shown, setShown] = useState(false);
  if (!on && shown) setShown(false);
  if (!on) return face;
  const pull = (room - work.size) / 2;
  return (
    <View style={{width: room, height: room}} testID={`cometto-spot-${work.place}`}>
      {shown ? null : face}
      <View pointerEvents="none" style={[layout.over, {left: pull, top: pull}, !shown && face !== null && layout.waiting]}>
        <AtWork
          {...work}
          turn={turn}
          end={kept.end}
          onReady={() => {
            setShown(true);
            onShown?.();
          }}
          onEnd={() => {
            if (!stays) keep({turn: null});
            onOver?.();
          }}
        />
      </View>
    </View>
  );
}

function AtWork({turn, end, place, size, live, onReady, onEnd}: SpotProps & {
  turn: ComettoTurn | null;
  end: string | undefined;
  onReady: () => void;
  onEnd: () => void;
}): React.JSX.Element {
  const first = useComettoFloor(place, live);
  const reduceMotion = useReduceMotion();
  const doing = turn ? comettoDoingOf(turn) : comettoEndOf(end) ?? 'done';
  // 시작한 때를 모르는 턴은 처음 본 때부터 센다.
  const began = useRef({doing, at: Date.now()});
  if (began.current.doing !== doing) began.current = {doing, at: Date.now()};
  const facts = {doing, handed: turn !== null && comettoHanded(turn), forMs: Math.max(0, Date.now() - (turn?.startedAtMs ?? began.current.at))};
  const turnsIn = comettoPlanTurnsIn(facts);
  const [, look] = useState(0);
  useEffect(() => {
    if (turnsIn === null) return undefined;
    const timer = setTimeout(() => look(times => times + 1), turnsIn + 20);
    return () => clearTimeout(timer);
  });
  const over = turn === null && (reduceMotion || first === false);
  const told = useRef(onEnd);
  told.current = onEnd;
  useEffect(() => {
    if (over) told.current();
  }, [over]);
  return (
    <ComettoSprite
      size={size}
      pad={0}
      plan={comettoPlan(facts)}
      art={place === 'card' ? undefined : COMETTO_SMALL_ART}
      onPlanEnd={onEnd}
      onReady={onReady}
      paused={first !== true}
    />
  );
}

const layout = StyleSheet.create({over: {position: 'absolute'}, waiting: {opacity: 0}});
