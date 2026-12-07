import {
  HUDDLE_PARTICIPANT_LIMIT,
  huddleIsFull as isHuddleCountFull,
  type HuddleRecord,
} from '@momo/core/features/huddles/huddleModel';
import {uuidEq, type Huddle} from '@momo/core/lib/api';
import type {MessageRef} from '@momo/core/i18n/keys';

// =============================================================================
// 폰 허들 통화의 순수 모델 (#2768, 시안 19 U2 · U4 · U5 · U8 · U9-6).
//
// 이 파일은 React도 통화 부품도 모른다. 세션(`huddleCallSession.tsx`)이 쥔 사실 몇 개를 받아 화면이 그릴 것을 정한다:
// 어떤 띠인가, 어디에 서는가, 참가자 칸은 어떻게 읽히는가, 끝난 기록 글 한 줄 문장은 무엇인가. 판정이 화면 여러 곳에
// 흩어지면 같은 통화가 곳마다 다르게 말한다.
// =============================================================================

/** 방 하나의 정원(ADR-0122 증보 2026-11-30 D-H14). 코어 `HUDDLE_PARTICIPANT_LIMIT`과 같은 값이다. */
export const HUDDLE_CAPACITY = HUDDLE_PARTICIPANT_LIMIT;

/** 끊긴 통화가 저절로 다시 붙기를 기다리는 시간(시안 19 U8, 정할 것 「가」). 지나면 「다시 참가」 단추가 선다. */
export const RECONNECT_WINDOW_MS = 15_000;

/** 띠에서 통화 화면이 자라며 올라오는 시간 · 접는 시간(시안 19 U4 움직임). 움직임 줄이기에서는 바로. */
export const CALL_OPEN_MS = 280;
export const CALL_CLOSE_MS = 200;

export type CallPhase = 'connecting' | 'joined' | 'reconnecting' | 'lost';

/** 소리 나갈 곳(시안 19 U4 「소리 나갈 곳 고르기」). iPhone = 시스템 기본, 스피커 = 강제 스피커, 블루투스 = 시스템 선택기. */
export type AudioRoute = 'iphone' | 'speaker' | 'bluetooth';

/** 지금 통화 한 건. 없으면 세션의 `call`이 `null`이다. */
export interface CallView {
  channelId: string;
  phase: CallPhase;
  /** 들어간 허들의 마지막 투영(참가자 얼굴 · 시작 시각). 연결 중에는 아직 없을 수 있다. */
  huddle: Huddle | null;
  muted: boolean;
  /** 마이크가 실리지 않았다(권한 거부 · 장치 없음) — 듣기만 한다. */
  listenOnly: boolean;
  route: AudioRoute;
}

/** 통화 서버가 보는 참가자 한 사람(웹 `HuddlePeerState`와 같은 이름 · 모양). `identity`는 서버가 토큰에 싣는 멤버 UUID다. */
export interface HuddlePeerState {
  identity: string;
  speaking: boolean;
  micOn: boolean;
}

// ---- 띠 ----------------------------------------------------------------------

export type BandKind =
  | 'connecting'
  | 'joined'
  | 'alone'
  | 'reconnecting'
  | 'lost'
  | 'listenOnly';

/**
 * 띠가 말하는 상태 하나(시안 19 U8). 누를 곳이 있는 상태가 먼저 읽힌다: 듣기만은 「마이크 허용」이 있어서 혼자 있어도 그것이다.
 */
export function bandKind(call: CallView): BandKind {
  if (call.phase === 'connecting') return 'connecting';
  if (call.phase === 'reconnecting') return 'reconnecting';
  if (call.phase === 'lost') return 'lost';
  if (call.listenOnly) return 'listenOnly';
  return participantCount(call) <= 1 ? 'alone' : 'joined';
}

export function participantCount(call: CallView): number {
  return call.huddle === null ? 0 : call.huddle.participants.length;
}

/**
 * 통화 띠가 서는가(시안 19 U9-6 「그 대화엔 칩, 다른 곳엔 띠」). 통화가 열린 그 대화에서는 머리의 칩이 같은 일을 하므로
 * 띠를 세우지 않는다 — 같은 통화를 한 화면에 두 번 보이지 않는다. 홈 · 받은함처럼 열린 대화가 없으면(`null`) 띠가 선다.
 */
export function bandShownFor(
  call: CallView | null,
  openChannelId: string | null
): boolean {
  if (call === null) return false;
  if (openChannelId === null) return true;
  return !uuidEq(call.channelId, openChannelId);
}

/** 지난 시간 「12:34」(한 시간이 넘으면 「1:02:03」). 시각은 호출자가 `now`로 준다 — 이 파일은 시계를 읽지 않는다. */
export function formatElapsed(startedAtMs: number, nowMs: number): string {
  const total = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const two = (value: number) => String(value).padStart(2, '0');
  return hours > 0
    ? `${hours}:${two(minutes)}:${two(seconds)}`
    : `${two(minutes)}:${two(seconds)}`;
}

// ---- 통화 화면의 참가자 칸 -----------------------------------------------------

export interface ParticipantTile {
  memberId: string;
  name: string;
  isSelf: boolean;
  speaking: boolean;
  /** 마이크가 꺼진 것을 **안** 칸만 참이다. 통화 서버가 아직 모르는 사람은 거짓(없는 것을 꺼졌다고 말하지 않는다). */
  micOff: boolean;
}

/**
 * 얼굴 격자의 칸들. 나는 맨 앞, 나머지는 들어온 순서다. 말하는 중 · 마이크 꺼짐은 통화 서버의 말(`peers`)이 정하고, 내 마이크는
 * 내가 아는 값(`call`)이 정한다 — 내 칸이 서버의 한 박자 늦은 말에 깜빡이지 않는다.
 */
export function participantTiles(
  call: CallView,
  peers: readonly HuddlePeerState[],
  selfMemberId: string
): ParticipantTile[] {
  const huddle = call.huddle;
  if (huddle === null) return [];
  const tiles = huddle.participants.map((participant): ParticipantTile => {
    const isSelf = uuidEq(participant.memberId, selfMemberId);
    const peer = peers.find(entry => uuidEq(entry.identity, participant.memberId));
    return {
      memberId: participant.memberId,
      name: participant.displayName.trim(),
      isSelf,
      speaking: isSelf ? (peer?.speaking ?? false) && !call.muted : (peer?.speaking ?? false),
      micOff: isSelf ? call.muted || call.listenOnly : peer !== undefined && !peer.micOn,
    };
  });
  const self = tiles.filter(tile => tile.isSelf);
  return [...self, ...tiles.filter(tile => !tile.isSelf)];
}

// ---- 정원 · 기록 글 · 홈 목록 ---------------------------------------------------

/** 정원이 찼는가 — 참가 단추를 미리 잠근다. 이미 들어 있는 사람은 서버가 정원과 상관없이 다시 받는다(참가 단추가 아니다). */
export function huddleIsFull(huddle: Huddle | null): boolean {
  return huddle !== null && isHuddleCountFull(huddle.participants.length);
}

/** 채널 목록이 싣는 진행 중 허들 한 줄(D-H6). 이름은 호출자가 멤버 명부로 풀어 넘긴다(최대 셋). */
export interface ChannelHuddleSummary {
  count: number;
  names: readonly string[];
}

type PreviewNamesKey = 'huddles.participants.one' | 'huddles.participants.two' | 'huddles.participants.many' | 'huddles.participants.waiting';

/**
 * 홈 목록 미리보기의 참가자 문장. 이름을 잇는 틀은 코어 사전의 `huddles.participants.*`가 맡는다(웹 머리 · 폰 머리와 같은 말).
 * 이름은 앞의 둘만 세우고 나머지는 **인원 수**로 말한다 — 목록 값이 얼굴을 셋까지만 실어도 「외 N명」이 맞다.
 */
export function previewNamesRef(
  summary: ChannelHuddleSummary
): MessageRef<PreviewNamesKey> {
  const [first, second] = summary.names.map(name => name.trim()).filter(Boolean);
  if (first === undefined) return {key: 'huddles.participants.waiting'};
  if (summary.count <= 1 || second === undefined) {
    return {key: 'huddles.participants.one', values: {first}};
  }
  if (summary.count === 2) {
    return {key: 'huddles.participants.two', values: {first, second}};
  }
  return {
    key: 'huddles.participants.many',
    values: {first, second, others: summary.count - 2},
  };
}

/** 끝난 기록 글 한 줄의 문장(「허들 · 32분」, 1분 아래는 「1분 미만」). 기록 글의 해석은 코어(`huddleRecordOf`)가 한다. */
export function endedLineRef(
  record: Pick<HuddleRecord, 'durationSeconds'>
):
  | {key: 'mobile.huddleRecord.endedMinutes'; values: {minutes: number}}
  | {key: 'mobile.huddleRecord.endedShort'; values?: undefined} {
  const seconds = record.durationSeconds ?? 0;
  if (seconds < 60) return {key: 'mobile.huddleRecord.endedShort'};
  return {
    key: 'mobile.huddleRecord.endedMinutes',
    values: {minutes: Math.floor(seconds / 60)},
  };
}

// ---- 머리가 받을 값(#6423 인계 ⑥) ------------------------------------------------

export type HuddleLink = 'connected' | 'connecting' | 'reconnecting' | 'listenOnly';

interface HuddleHeaderJoinedBase {
  state: 'joined';
  count: number;
  label: string;
  announce?: string;
  onOpen: () => void;
  menu: {
    muteLabel: string;
    leaveLabel: string;
    onToggleMute: () => void;
    onLeave: () => void;
  };
}

/**
 * 대화 머리의 허들 자리가 받는 1단계 임시 모양(아직 머리에 연결하지 않음).
 *
 * 이 브랜치는 #6423(`design/HuddleChip.tsx` · `ConversationHeader.tsx`의 `HuddleSlot`)이 트랙에 오르기 전 기준이라
 * 트랙 타입을 직접 가져오지 못한다. `joined`의 `link`/`micOff`/`speaking` 판별 유니온은 트랙의 `HuddleJoined`와 맞췄지만,
 * 트랙 `HuddleJoined.menu`의 필수 `title` · `closeLabel`과 `open`에 `full`이 없는 점은 다르다.
 * 2단계에서 트랙을 맞춘 뒤 이 정의를 지우고 `ConversationHeader`의 `HuddleSlot`으로 교체하며,
 * **머리 연결을 먼저 끝낸 뒤 런타임을 켠다** (안 그러면 통화 열린 대화에 띠도 칩도 0개가 된다).
 */
export type HuddleHeaderSlot =
  | {state: 'idle'; label: string; onPress: () => void; busy?: boolean; disabled?: boolean}
  | {state: 'open'; label: string; onPress: () => void; count: number; value?: string; full?: boolean}
  | (HuddleHeaderJoinedBase & {
      link: 'connected' | 'reconnecting';
      micOff: false;
      speaking: boolean;
    })
  | (HuddleHeaderJoinedBase & {
      link: 'connected' | 'reconnecting';
      micOff: true;
      speaking: false;
    })
  | (HuddleHeaderJoinedBase & {
      link: 'connecting' | 'listenOnly';
      micOff: boolean;
      speaking: false;
    });

export function linkOf(call: CallView): HuddleLink {
  if (call.phase === 'connecting') return 'connecting';
  if (call.phase === 'reconnecting') return 'reconnecting';
  return call.listenOnly ? 'listenOnly' : 'connected';
}

/** 통화가 `channelId` 대화에서 `joined` 칩으로 말해야 하는 통화인가. 끊겨 「다시 참가」를 기다리는 통화는 칩이 아니다. */
export function callIsHereAndLive(call: CallView | null, channelId: string): call is CallView {
  return call !== null && call.phase !== 'lost' && uuidEq(call.channelId, channelId);
}
