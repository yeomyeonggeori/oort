import {CHANNEL_MUTE_FAILURE_KEY} from '@momo/core/features/channels/model';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import React, {useState} from 'react';
import {StyleSheet, TextInput, View, type GestureResponderEvent} from 'react-native';

import {ConversationHeader} from '../src/features/conversation/ConversationHeader';
import {ConversationMoreMenu} from '../src/features/conversation/ConversationMoreMenu';
import {headerMenuOrigin} from '../src/features/conversation/headerMenuOrigin';
import type {MenuOrigin} from '../src/features/conversation/MoreMenu';
import {useReduceMotionRef} from '../src/lib/useReduceMotion';
import {conversationMenuActionItems} from '../src/features/conversation/conversationMenu';
import type {ChannelRowTarget} from '../src/features/sidebar/channelRowActions';
import type {ChannelActionKey} from '@momo/core/features/channels/actionModel';
import {Screen, Sentence} from '../src/design/atoms';
import {useStyles} from '../src/design/theme';
import {font, line, radius, space, type Palette} from '../src/design/tokens';
import type {ChannelRowActions, DmLeaveStepView} from '../src/features/sidebar/useChannelRowActions';
import {useFormatMessage} from '../src/i18n/useFormatMessage';
import {Backdrop, dmLeaveStep} from './sheetKit';
import {catalog as koCatalog} from '@momo/core/i18n/generated/ko-KR';
import {createMessageService} from '@momo/core/i18n/service';

const koFormat = createMessageService({messageLocale: 'ko-KR', catalog: koCatalog}).formatMessage;

// =============================================================================
// 대화 머리 ⋮ 메뉴의 캡처 표면 (#4319 → #8126). 배송되는 `ConversationMoreMenu` 에 고정 데이터를 건넨다 — 항목은 화면과 같은 길(`conversationMenuActionItems`,
// 코어 표를 거른 답)로 만든다.
//
//   -momoMeasure CONVMENU-<이름>   (라이트: LIGHT-CONVMENU-<이름>)
//
//   live[-dm][-keyboard]  진짜 머리의 ⋮ 를 눌러 여닫는 장면(#8126, 녹화용)
//   dm             사람 DM(박서연) — 고정한 메시지 › · 알림 끄기 · 목록에서 숨기기. 정보 행은 없다(그 화면을 가진 호출자만 문을 단다)
//   agent          에이전트 DM(달무리 도우미) — 위에 작업 맡기기 › 가 더해진다
//   muted          알림이 꺼진 사람 DM — 알림 줄의 끝 표지가 빗금 종(bell-off)이다(#5776)
//   channel        채널(#디자인, 관리자) — 고정한 메시지 › · 알림 끄기 · 채널 나가기(위험색)
//   channel-leave  같은 채널의 나가기 확인 단계(「이 채널에서 나갈까요?」 + 취소 · 채널 나가기)
//   mute-failure   알림 끄기가 거절된 뒤 — 시트가 열린 채 그 자리에서 이유를 말한다
//   dm-leave       사람끼리 1:1 — 맨 아래 따로 선 카드에 「대화 나가기」(위험색, ADR-0177 증보 2026-11-14 D21)
//   dm-leave-confirm / -checking / -pending / -failed / -unavailable   그 확인 단계(예약 2개) · 확인 중 · 진행 중 · 실패 · 나갈 수 없음
//
// 시트는 `Modal` 이라 한 프레임에 하나만 선다 — 표면 하나가 시트 하나다. 모든 이름은 가상 인물이다(이도현·박서연, 에이전트 달무리 도우미,
// 회사 달무리 스튜디오).
// =============================================================================

const noop = () => {};

const CAUGHT_UP = {
  channelId: 'dm-seoyeon',
  lastReadSeq: 9,
  latestSeq: 9,
  unreadCount: 0,
  mentionCount: 0,
  markedUnreadBeforeSeq: null,
} as ChannelRowTarget['readState'];

// 관리자라서 「채널 나가기」까지 선다 — `canLeaveChannel` 은 소유자·관리자만 낸다.
const CHANNEL_TARGET: ChannelRowTarget = {
  channel: {id: 'ch-design', kind: 'public', topic: ''},
  title: '디자인',
  muted: false,
  selfRole: 'admin',
  readState: CAUGHT_UP,
};

const DM_TARGET: ChannelRowTarget = {
  channel: {id: 'dm-seoyeon', kind: 'dm', topic: ''},
  title: '박서연',
  muted: false,
  selfRole: 'member',
  readState: CAUGHT_UP,
  closeOffered: true,
};

const AGENT_TARGET: ChannelRowTarget = {
  ...DM_TARGET,
  channel: {id: 'dm-helper', kind: 'dm', topic: ''},
  title: '달무리 도우미',
};

function Sheet({
  target,
  delegate = false,
  confirmingLeave = false,
  error = null,
  dmLeave = null,
  rename = null,
  hideRename = false,
}: {
  target: ChannelRowTarget;
  delegate?: boolean;
  confirmingLeave?: boolean;
  error?: string | null;
  dmLeave?: DmLeaveStepView | null;
  rename?: ChannelRowActions['rename'];
  /** 이름 바꾸기 줄이 서기 전의 모양(#5835 캡처의 「전」). */
  hideRename?: boolean;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  return (
    <Backdrop>
      <ConversationMoreMenu
        open
        title={target.title}
        kind={target.channel.kind}
        pinCount={2}
        // 출하 모양: 화면은 정보 페이지 문(`onOpenInfo`)을 항상 준다.
        onOpenInfo={noop}
        onOpenPins={noop}
        onDelegateWork={delegate ? noop : undefined}
        items={conversationMenuActionItems(target, formatMessage).filter(item => !(hideRename && item.key === 'rename'))}
        confirmingLeave={confirmingLeave}
        isPending={() => false}
        error={error}
        leave={{pending: false, error: null}}
        onRun={noop}
        onConfirmLeave={noop}
        onCancelLeave={noop}
        dmLeave={dmLeave}
        onConfirmDmLeave={noop}
        onCancelDmLeave={noop}
        rename={rename}
        onConfirmRename={noop}
        onClearRenameFailure={noop}
        onClose={noop}
      />
    </Backdrop>
  );
}

const EMPTY = makeDirectory([]);
const TALK = [
  ['오늘 공개 전에 확인할 것 세 가지만 정리해 주실 수 있어요?', false],
  ['네! 배너, 받기 단추, 폰 글자 크기요', true],
  ['폰은 제가 볼게요', false],
  ['고마워요', true],
  ['글자 크게 해도 안 잘려요. 배너도 그대로고요', false],
  ['그럼 오늘 다섯 시에 공개해요', true],
] as const;

/**
 * 진짜 머리의 ⋮ 를 눌러 열고 닫는 장면(#8126) — 자리 재기 · 자라는 움직임 · 장 바꾸기 · 확인 · 닫힘을 녹화한다. 서버가 없어 알림은 0.6초 뒤에 바뀌고 닫힌다.
 * `live-keyboard` 는 자판이 떠 있을 때 연다.
 */
function LiveMenu({keyboard, dm}: {keyboard: boolean; dm: boolean}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  // 앱 뿌리처럼 「동작 줄이기」를 먼저 읽어 둔다 — 메뉴가 서는 순간에 답을 알아야 한다.
  useReduceMotionRef();
  const formatMessage = useFormatMessage();
  const [open, setOpen] = useState(false);
  const [origin, setOrigin] = useState<MenuOrigin | null>(null);
  const [muted, setMuted] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const target = dm ? {...DM_TARGET, muted, leaveOffered: true} : {...CHANNEL_TARGET, title: '공개 준비', muted};
  const close = () => {
    setOpen(false);
    setLeaving(false);
  };
  const openMenu = (event?: GestureResponderEvent) => {
    setOrigin(null);
    (event?.currentTarget as View | undefined)?.measureInWindow?.((x, y, width, height) => {
      if (height > 0) setOrigin(headerMenuOrigin({x, y, width, height}, formatMessage));
    });
    setOpen(true);
  };
  const run = (key: ChannelActionKey) => {
    if (key === 'leave') setLeaving(true);
    if (key !== 'mute') return;
    setMuted(value => !value);
    setTimeout(close, 600);
  };
  return (
    <Screen style={styles.live}>
      <ConversationHeader
        title={target.title}
        memberCount="6명"
        kind={target.channel.kind}
        directory={EMPTY}
        onBack={noop}
        onOpenMenu={openMenu}
        onOpenInfo={noop}
        onOpenSearch={noop}
        railStatus="connected"
      />
      <View style={styles.talk}>
        {TALK.map(([text, mine]) => (
          <Sentence key={text} style={[styles.bubble, mine ? styles.mine : styles.theirs]}>{text}</Sentence>
        ))}
      </View>
      {keyboard ? <TextInput autoFocus style={styles.input} placeholder="메시지 보내기" testID="live-input" /> : null}
      <ConversationMoreMenu
        open={open}
        origin={origin}
        title={target.title}
        kind={target.channel.kind}
        pinCount={2}
        onOpenInfo={noop}
        onOpenPins={noop}
        items={conversationMenuActionItems(target, formatMessage)}
        confirmingLeave={leaving}
        isPending={() => false}
        error={null}
        leave={{pending: false, error: null}}
        onRun={run}
        onConfirmLeave={close}
        onCancelLeave={() => setLeaving(false)}
        onConfirmDmLeave={noop}
        onCancelDmLeave={noop}
        onConfirmRename={noop}
        onClearRenameFailure={noop}
        onClose={close}
      />
    </Screen>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    live: {paddingTop: 0},
    talk: {flex: 1, gap: space.md, padding: space.lg},
    bubble: {maxWidth: '78%', overflow: 'hidden', borderRadius: radius.card, paddingHorizontal: space.md, paddingVertical: space.sm, fontSize: font.body, lineHeight: line.body},
    mine: {alignSelf: 'flex-end', backgroundColor: color.accent, color: color.onAccent},
    theirs: {alignSelf: 'flex-start', backgroundColor: color.surfacePressed, color: color.text},
    input: {margin: space.lg, padding: space.md, borderRadius: radius.pill, backgroundColor: color.surface, color: color.text},
  });

export function ConversationMenuSurface({which}: {which: string}): React.JSX.Element {
  const formatDmLeave = useFormatMessage();
  if (which.startsWith('live')) return <LiveMenu keyboard={which.includes('keyboard')} dm={which.includes('dm')} />;
  if (which === 'dm-leave' || which.startsWith('dm-leave-')) {
    return (
      <Sheet
        target={{...DM_TARGET, leaveOffered: true}}
        dmLeave={dmLeaveStep(which.slice('dm-leave-'.length), formatDmLeave)}
      />
    );
  }
  switch (which) {
    case 'agent':
      return <Sheet target={AGENT_TARGET} delegate />;
    case 'muted':
      return <Sheet target={{...DM_TARGET, muted: true}} />;
    case 'channel':
      return <Sheet target={CHANNEL_TARGET} />;
    // 「이름 바꾸기」(#5835): 줄이 서기 전 · 선 뒤 · 단계 · 서버의 거절(general 잠금) · 보내는 중.
    case 'channel-before':
      return <Sheet target={CHANNEL_TARGET} hideRename />;
    case 'channel-rename':
      return <Sheet target={CHANNEL_TARGET} rename={{pending: false, failure: null}} />;
    case 'channel-rename-409':
      return (
        <Sheet
          target={CHANNEL_TARGET}
          rename={{pending: false, failure: {kind: 'generalLocked', key: 'channels.rename.generalLocked'}}}
        />
      );
    case 'channel-rename-dup':
      return (
        <Sheet
          target={CHANNEL_TARGET}
          rename={{pending: false, failure: {kind: 'duplicate', key: 'channels.createFailure.duplicate'}}}
        />
      );
    case 'channel-rename-busy':
      return <Sheet target={CHANNEL_TARGET} rename={{pending: true, failure: null}} />;
    case 'channel-leave':
      return <Sheet target={CHANNEL_TARGET} confirmingLeave />;
    case 'mute-failure':
      return <Sheet target={CHANNEL_TARGET} error={koFormat(CHANNEL_MUTE_FAILURE_KEY)} />;
    default:
      return <Sheet target={DM_TARGET} />;
  }
}
