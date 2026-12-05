import type {Message, RosterMember} from '@momo/core/lib/api';
import {makeDirectory} from '@momo/core/features/workspace/directory';
import * as Clipboard from 'expo-clipboard';
import React, {useEffect} from 'react';
import {Screen} from '../src/design/atoms';
import {
  attachmentSurfaceKey,
  setPickerIssue,
} from '../src/features/attachments/draftStore';
import {Composer} from '../src/features/conversation/Composer';
import {ConversationHeader} from '../src/features/conversation/ConversationHeader';
import {ConversationLayout} from '../src/features/conversation/ConversationLayout';
import {Timeline} from '../src/features/conversation/Timeline';

// =============================================================================
// 첨부 메뉴 캡처 표면 (#4180). 실제 컴포넌트(머리·레이아웃·타임라인·컴포저)를 대화 화면과 같은 순서로
// 세운다. 서버·레일만 없다. 컴포저에는 `attachmentTarget` 을 준다 — 없으면 + 가 서지 않는다.
//
//   xcrun simctl launch <udid> app.momo.ios --args -momoMeasure ATTACH-MENU-<WHICH>
//   (라이트: LIGHT-ATTACH-MENU-<WHICH>)
//
//   idle    메뉴가 닫힌 대화. 여는 것은 Maestro 의 실제 탭이다(`maestro/100-attach-menu-capture.yaml`).
//   paste   복사해 둔 그림이 있는 대화(#6367). 표면이 서면서 **앱 안에서** 작은 그림을 시스템 클립보드에 넣는다 —
//           그러면 컴포저의 「있는지」 물음이 참이 되고 진짜 시스템 붙여넣기 단추가 선다. 다른 앱에서 복사한 그림의
//           실기기 확인(허용 알림 0회)은 이 표면이 대신하지 못한다 — 시뮬레이터는 앱 안 클립보드다.
//   denied  카메라 권한 거부 뒤의 트레이. 거부는 시스템 알림을 거쳐야 하는 일이라 같은 상태를
//           `setPickerIssue` 로 심는다 — 컴포저가 실제 길에서 부르는 그 함수다. 실제 길은
//           `maestro/100-attach-menu-capture.yaml` 가 아니라 카메라 행을 눌러 시스템 알림에서 「허용 안 함」.
//
// 뒤에 말풍선이 넉넉해야 카드의 흐림이 보인다: 위쪽에 긴 글, 아래쪽에 짧은 글 여러 개.
// =============================================================================

const WS = '00000000-0000-7000-8000-0000000000e0';
const SELF = '00000000-0000-7000-8000-0000000000e1';
const GROK = '00000000-0000-7000-8000-0000000000e2';
const CHANNEL = 'attach-menu-capture';

function member(over: Partial<RosterMember> & {id: string}): RosterMember {
  return {
    workspaceId: WS,
    kind: 'human',
    status: 'active',
    displayName: '이름',
    handle: 'handle',
    channelCount: 1,
    channelIds: [],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  } as RosterMember;
}

const DIRECTORY = makeDirectory([
  member({id: SELF, displayName: 'lee', handle: 'lee'}),
  member({id: GROK, kind: 'agent', displayName: '김인턴', handle: 'intern'}),
]);

const NOW = Date.now();
// 대화 화면과 같다: 머리 띠가 안전 영역 윗부분을 직접 덮는다(`ConversationScreen` 의 `screen.paddingTop: 0`).
const NO_TOP = {paddingTop: 0} as const;

function message(seq: number, author: string, body: string): Message {
  return {
    id: `00000000-0000-7000-8000-00000000f${String(seq).padStart(3, '0')}`,
    channelId: CHANNEL,
    seq,
    hlcTs: seq,
    hlcCount: 0,
    authorMemberId: author,
    type: 'text',
    body,
    state: 'sent',
    createdAtMs: NOW - (12 - seq) * 60_000,
  } as Message;
}

const MESSAGES = [
  message(
    1,
    GROK,
    '금주 이후 일정\n- 10월 16~18일: 등록된 일정 없음.\n\n업무\n- 마감·진행·지연 업무 없음(지난주~2주 뒤 조회, 등록 0건).\n\n다음 일정은 오후 2시예요. 휴가 중이라 일정과 겹치니, 참석 여부만 확인해 보시면 좋겠어요.',
  ),
  message(2, SELF, '13시 외부 출근'),
  message(3, GROK, '확인했어요. 오후 일정은 그대로 둘게요.'),
  message(4, SELF, '18시 퇴근'),
  message(5, GROK, '알겠어요. 내일 아침 일정도 정리해 둘까요?'),
  message(6, SELF, '응, 부탁해요'),
];

const TARGET = {workspaceId: WS, channelId: CHANNEL};

/** 24×48 그라데이션 PNG(캡처용 자리 그림). */
const SAMPLE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAABgAAAAwCAYAAAALiLqjAAAFIElEQVR4nBXNUQvA0gIAYD/Mk6c97W0vJplkkk7KJEdyJJ2USSaZpJMyySSTdLoPe1rd2o+699vD9/y98OLL//3fSzS0dPQMjAQmIonMzMJKYWPnoHJycfPCi68IaGjp6BkYCUxEEpmZhZXCxs5B5eTifuUJXhXQ0NLRMzASmIgkMjMLK4WNnYPKycX96hO8JqChpaNnYCQwEUlkZhZWChs7B5WTi/u1J3hdQENLR8/ASGAiksjMLKwUNnYOKicX9+tP8IaAhpaOnoGRwEQkkZlZWCls7BxUTi7uN57gTQENLR09AyOBiUgiM7OwUtjYOaicXNxvPsFbAhpaOnoGRgITkURmZmGlsLFzUDm5uN96grcFNLR09AyMBCYiiczMwkphY+egcnJxv/0E7whoaOnoGRgJTEQSmZmFlcLGzkHl5OJ+5wmCgIaWjp6BkcBEJJGZWVgpbOwcVE4u7vAE7wpoaOnoGRgJTEQSmZmFlcLGzkHl5OJ+9wneE9DQ0tEzMBKYiCQyMwsrhY2dg8rJxf3eE7wvoKGlo2dgJDARSWRmFlYKGzsHlZOL+/0n+EBAQ0tHz8BIYCKSyMwsrBQ2dg4qJxf3B0/woYCGlo6egZHARCSRmVlYKWzsHFROLu4Pn+AjAQ0tHT0DI4GJSCIzs7BS2Ng5qJxc3B89wccCGlo6egZGAhORRGZmYaWwsXNQObm4P36CTwQ0tHT0DIwEJiKJzMzCSmFj56BycnF/8gSfCmho6egZGAlMRBKZmYWVwsbOQeXk4v70CT4T0NDS0TMwEpiIJDIzCyuFjZ2DysnF/dkTfC6goaWjZ2AkMBFJZGYWVgobOweVk4v78yfIAhpaOnoGRgITkURmZmGlsLFzUDm5uPMTfCGgoaWjZ2AkMBFJZGYWVgobOweVk4v7iyf4UkBDS0fPwEhgIpLIzCysFDZ2DionF/eXT/CVgIaWjp6BkcBEJJGZWVgpbOwcVE4u7q+e4GsBDS0dPQMjgYlIIjOzsFLY2DmonFzcXz/BNwIaWjp6BkYCE5FEZmZhpbCxc1A5ubi/eYJvBTS0dPQMjAQmIonMzMJKYWPnoHJycX/7BN8JaGjp6BkYCUxEEpmZhZXCxs5B5eTi/u4JvhfQ0NLRMzASmIgkMjMLK4WNnYPKycX9/RP8IKChpaNnYCQwEUlkZhZWChs7B5WTi/uHJ/hRQENLR8/ASGAiksjMLKwUNnYOKicX949P8JOAhpaOnoGRwEQkkZlZWCls7BxUTi7un56gCGho6egZGAlMRBKZmYWVwsbOQeXk4i5P8LOAhpaOnoGRwEQkkZlZWCls7BxUTi7un5/gFwENLR09AyOBiUgiM7OwUtjYOaicXNy/PMGvAhpaOnoGRgITkURmZmGlsLFzUDm5uH99gt8ENLR09AyMBCYiiczMwkphY+egcnJx//YEvwtoaOnoGRgJTEQSmZmFlcLGzkHl5OL+/Qn+ENDQ0tEzMBKYiCQyMwsrhY2dg8rJxf3HE/wpoKGlo2dgJDARSWRmFlYKGzsHlZOL+88n+EtAQ0tHz8BIYCKSyMwsrBQ2dg4qJxf3X0/wt4CGlo6egZHARCSRmVlYKWzsHFROLu6/n+AfAQ0tHT0DI4GJSCIzs7BS2Ng5qJxc3P88wb8CGlo6egZGAhORRGZmYaWwsXNQObm4/32CKqChpaNnYCQwEUlkZhZWChs7B5WTi7s+wX8ENLR09AyMBCYiiczMwkphY+egcnJx838v5r8196x4ewAAAABJRU5ErkJggg==';

export function AttachMenuSurface({which}: {which: string}): React.JSX.Element {
  useEffect(() => {
    if (which !== 'paste') return;
    void Clipboard.setImageAsync(SAMPLE_PNG);
  }, [which]);
  useEffect(() => {
    if (which !== 'denied') return;
    setPickerIssue(attachmentSurfaceKey(TARGET), 'camera-permission-denied');
  }, [which]);
  return (
    <Screen style={NO_TOP}>
      <ConversationHeader
        title="김인턴"
        kind="dm"
        peerId={GROK}
        peerStatusTone="ok"
        directory={DIRECTORY}
        onBack={() => {}}
        onOpenMenu={() => {}}
        // 가운데 알약은 단추다(#4319) — 정보 페이지로 가는 문이 있는 실제 대화 화면과 같은 모양으로 찍는다(머리 높이 불변이 이 하네스의 전제다).
        onOpenInfo={() => {}}
        railStatus="connected"
      />
      <ConversationLayout
        list={
          <Timeline
            messages={MESSAGES}
            directory={DIRECTORY}
            status="ready"
            channelKind="dm"
            myMemberId={SELF}
            nowMs={NOW}
          />
        }
        composer={
          <Composer
            recipient="person"
            channelLabel="김인턴"
            directory={DIRECTORY}
            draftKey="measure:attach-menu"
            attachmentTarget={TARGET}
            onSend={() => {}}
          />
        }
      />
    </Screen>
  );
}
