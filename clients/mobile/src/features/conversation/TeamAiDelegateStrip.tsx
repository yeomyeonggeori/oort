import React, {useCallback, useState} from 'react';
import {
  AccessibilityInfo,
      StyleSheet,
  View,
} from 'react-native';
import {sendMessage} from '@momo/core/lib/api';
import {
  canDelegate,
  delegateButtonLabel,
  delegateReasonLine,
  delegateMessageBody,
  delegateSentLine,
  type TeamAiDelegate,
  type TeamAiDelegateCandidate,
} from '@momo/core/features/timeline/teamAi';
import {font, line, space, type Palette} from '../../design/tokens';
import {OutlineButton, Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {useFormatMessage} from '../../i18n/useFormatMessage';

// =============================================================================
// 팀 AI가 넘기는 줄 아래의 「○○에게 맡기기」 — 폰 (ADR-0201 D5, #3836).
//
// 판정은 웹과 같은 코어(`teamAi.ts`)가 한다: 이유 한 줄, 요청자 본인에게만 버튼, 서버가
// 정한 멱등 키, 팀 AI 멘션을 지운 `@대상 원래 요청` 본문. 렌더만 폰 고유다.
// 워크스페이스를 모르는 표면(측정 하네스)에서는 버튼을 세우지 않는다.
//
// **보내기 상태는 행이 든다** (#3844 design-review H-1). 메시지 행은 접근성 원소
// 하나라서(`MessageRow` 의 `accessible` 뿌리) 이 띠의 버튼에 VoiceOver 가 닿지 못한다.
// 행 안의 다른 컨트롤처럼 로터에 「○○에게 맡기기」를 등재해야 하고, 그러려면 손가락과
// 로터가 **같은** 보내기 함수와 상태를 써야 한다. 그래서 상태는 `useTeamAiDelegateSend`
// 가 행에서 갖고, 이 띠는 그것을 그리기만 한다. 결과는 소리로도 한 번 말한다: 행이 한
// 원소라 바뀐 한 줄로 초점이 가지 않는다.
// =============================================================================

type TeamAiDelegateSendState =
  | {kind: 'idle'}
  | {kind: 'sending'; memberId: string}
  | {kind: 'sent'; name: string}
  | {kind: 'error'};

const SEND_ERROR_KEY = 'chat.teamDelegate.sendFailed' as const;
const OFFLINE_KEY = 'chat.teamDelegate.offline' as const;

interface TeamAiDelegateSend {
  /** 이 사람에게 버튼(과 로터 행동)을 세우는가. */
  showButtons: boolean;
  state: TeamAiDelegateSendState;
  /** 지금 누를 수 있는 후보. 보냈거나 보내는 중이거나 오프라인이면 비어 있다. */
  pressable: readonly TeamAiDelegateCandidate[];
  press: (candidate: TeamAiDelegateCandidate) => void;
}

export function useTeamAiDelegateSend({
  delegate,
  workspaceId,
  channelId,
  viewerMemberId,
  sourceBody,
  teamAiNames,
  offline,
}: {
  delegate: TeamAiDelegate | null;
  workspaceId: string | undefined;
  channelId: string;
  viewerMemberId: string | undefined;
  sourceBody: string | null;
  /** 팀 AI를 부르는 이름들(핸들 + 별칭). 맡기는 메시지에서 지운다. */
  teamAiNames: readonly string[];
  offline: boolean;
}): TeamAiDelegateSend {
  const formatMessage = useFormatMessage();
  const [state, setState] = useState<TeamAiDelegateSendState>({kind: 'idle'});
  const showButtons =
    delegate !== null &&
    workspaceId !== undefined &&
    canDelegate(delegate, viewerMemberId);

  const press = useCallback(
    (candidate: TeamAiDelegateCandidate) => {
      if (
        delegate === null ||
        workspaceId === undefined ||
        offline ||
        state.kind === 'sending' ||
        state.kind === 'sent'
      ) {
        return;
      }
      setState({kind: 'sending', memberId: candidate.memberId});
      const body = delegateMessageBody({
        formatMessage,
        targetHandle: candidate.handle,
        sourceBody,
        teamAiHandles: teamAiNames,
      });
      sendMessage(
        workspaceId,
        channelId,
        candidate.clientMsgId,
        body,
        delegate.sourceMessageId !== null
          ? {replyToId: delegate.sourceMessageId}
          : undefined,
      )
        .then(() => {
          setState({kind: 'sent', name: candidate.displayName});
          AccessibilityInfo.announceForAccessibility(
            delegateSentLine(formatMessage, candidate.displayName),
          );
        })
        .catch(() => {
          setState({kind: 'error'});
          AccessibilityInfo.announceForAccessibility(formatMessage(SEND_ERROR_KEY));
        });
    },
    [delegate, workspaceId, channelId, offline, state.kind, sourceBody, teamAiNames, formatMessage],
  );

  const pressable =
    showButtons && delegate !== null && !offline &&
    state.kind !== 'sending' && state.kind !== 'sent'
      ? delegate.candidates
      : [];
  return {showButtons, state, pressable, press};
}

/** 로터 행동의 이름. 후보의 순서로 짓는다(멤버 id 를 행동 이름에 싣지 않는다). */
export const TEAM_AI_DELEGATE_ACTION_PREFIX = 'momoDelegate:';

export function TeamAiDelegateStrip({
  delegate,
  agentName,
  send,
  offline,
}: {
  delegate: TeamAiDelegate;
  /** 넘긴 팀 AI의 지금 이름. */
  agentName: string;
  send: TeamAiDelegateSend;
  offline: boolean;
}): React.JSX.Element | null {
  const styles = useStyles(build);
  const {showButtons, state, press} = send;
  const formatMessage = useFormatMessage();
  const reasonLine = delegateReasonLine(formatMessage, delegate, agentName);
  if (reasonLine === null && !showButtons) return null;

  return (
    <View style={styles.wrap} testID="team-ai-delegate">
      {reasonLine !== null ? (
        <Sentence style={styles.meta} testID="team-ai-delegate-reason">
          {reasonLine}
        </Sentence>
      ) : null}
      {showButtons && state.kind === 'sent' ? (
        <Sentence style={styles.meta} testID="team-ai-delegate-sent">
          {delegateSentLine(formatMessage, state.name)}
        </Sentence>
      ) : null}
      {showButtons && state.kind !== 'sent' ? (
        <View style={styles.buttons}>
          {delegate.candidates.map(candidate => {
            const sending =
              state.kind === 'sending' && state.memberId === candidate.memberId;
            const blocked = offline || state.kind === 'sending';
            return (
              <OutlineButton
                key={candidate.memberId}
                size="small"
                label={delegateButtonLabel(formatMessage, candidate)}
                busy={sending}
                disabled={blocked}
                onPress={() => press(candidate)}
                testID="team-ai-delegate-button"
              />
            );
          })}
        </View>
      ) : null}
      {showButtons && offline && state.kind !== 'sent' ? (
        <Sentence style={styles.meta}>{formatMessage(OFFLINE_KEY)}</Sentence>
      ) : null}
      {showButtons && state.kind === 'error' ? (
        <Sentence style={styles.error} testID="team-ai-delegate-error">
          {formatMessage(SEND_ERROR_KEY)}
        </Sentence>
      ) : null}
    </View>
  );
}

/**
 * 행의 낭독 라벨 뒤에 붙일 이 띠의 문장들. 행이 원소 하나라 띠의 글이 따로 읽히지
 * 않는다. 보인 것과 같은 글자를 같은 순서로 말한다.
 */
export function teamAiDelegateSpoken(
  formatMessage: ReturnType<typeof useFormatMessage>,
  delegate: TeamAiDelegate | null,
  agentName: string,
  send: TeamAiDelegateSend,
  offline: boolean,
): string[] {
  if (delegate === null) return [];
  const parts: string[] = [];
  const reasonLine = delegateReasonLine(formatMessage, delegate, agentName);
  if (reasonLine !== null) parts.push(reasonLine);
  if (send.showButtons) {
    if (send.state.kind === 'sent') parts.push(delegateSentLine(formatMessage, send.state.name));
    else if (offline) parts.push(formatMessage(OFFLINE_KEY));
    if (send.state.kind === 'error') parts.push(formatMessage(SEND_ERROR_KEY));
  }
  return parts;
}

function build(color: Palette) {
  return StyleSheet.create({
    wrap: {marginTop: space.xs, gap: space.sm},
    meta: {fontSize: font.meta, lineHeight: line.meta, color: color.textMuted},
    error: {fontSize: font.meta, lineHeight: line.meta, color: color.danger},
    // 작게 그린 단추라 접힌 두 줄의 누르는 자리(44)가 겹치지 않게 벌린다.
    buttons: {flexDirection: 'row', flexWrap: 'wrap', gap: space.sm},
  });
}
