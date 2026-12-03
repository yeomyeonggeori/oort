import {
  channelActionClusterTitleKey,
  channelActionMenuRef,
  isChannelActionStatusIcon,
  type ChannelActionItem,
  type ChannelActionKey,
} from '@momo/core/features/channels/actionModel';
import {
  channelLeaveConfirmBodyKey,
} from '@momo/core/features/channels/model';
import React from 'react';
import {StyleSheet} from 'react-native';
import {Sentence} from '../../design/atoms';
import {PageSheet} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {CONFIRM_ARM_MS, ConfirmStep, GroupCard, ListRow, RowStatusIcon, SheetScroll} from '../../design/sheetParts';
import {font, line, type Palette} from '../../design/tokens';
import {useStyles} from '../../design/theme';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {ChannelRowTarget} from './channelRowActions';
import {DmLeaveConfirm, ignoreDiscard} from './DmLeaveConfirm';
import {RenameChannelBody} from './RenameChannelBody';
import type {ChannelRowActions, DmLeaveStepView} from './useChannelRowActions';
import type {MessageService} from '@momo/core/i18n/types';

// =============================================================================
// 행을 길게 누르면 열리는 시트 (#4229, Buzz식). 그릇·머리·행은 #4318 의 공용 부품이다.
//
// 항목은 이 파일이 정하지 않는다: 부르는 쪽이 코어 표(`channelRowActionItems`)의 답을 그대로 넘기고,
// 여기는 **그리기만** 한다 — 차례도, 「복사」 제목도, 묶음이 갈리는 자리도 코어가 준
// `cluster`/`separatorBefore` 를 따른다. 그래서 웹 행 메뉴와 같은 문장이 같은 차례로 읽힌다.
// 묶음 하나가 카드 하나이고, 제목이 있는 묶음은 카드 위에 섹션 라벨이 선다.
//
// ## 닫는 길
//
// 머리의 **원형 X**(옛 「닫기」 줄을 이어받아 `channel-sheet-close`), 스크림, 끌어내리기. 내용은 화면의
// 85% 안에서 스크롤하고 X 는 스크롤 밖이라 큰 글씨에서도 닿는다(메시지 시트 M-7 과 같은 이유).
//
// ## 나가기는 이 시트 안에서 확인한다
//
// 되돌릴 길이 없는 일(다시 들어오려면 관리자가 추가해야 한다)이라 한 단계를 더 둔다 — 메시지 시트의
// 지우기 확인과 같은 모양이다. 실패는 확인 단계 **안에서** 말한다(시트를 닫지 않는다).
// 1:1 「대화 나가기」(ADR-0177 증보 2026-11-14 D21)도 같은 자리의 확인 단계다(`DmLeaveConfirm`, 문장은 코어 사전).
// =============================================================================

function clusterTitle(
  cluster: ChannelActionItem['cluster'],
  formatMessage: MessageService['formatMessage'],
): string | undefined {
  const key = channelActionClusterTitleKey(cluster);
  return key === undefined ? undefined : formatMessage(key);
}

interface Group {
  key: string;
  title: string | undefined;
  items: ChannelActionItem[];
}

/** 코어가 준 차례를 카드 묶음으로 자른다 — 제목이 바뀌거나 `separatorBefore` 면 새 카드다. */
function groupItems(
  items: ChannelActionItem[],
  formatMessage: MessageService['formatMessage'],
): Group[] {
  const groups: Group[] = [];
  items.forEach((item, index) => {
    const startsCluster = index === 0 || items[index - 1].cluster !== item.cluster;
    if (startsCluster || item.separatorBefore) {
      groups.push({
        key: item.key,
        title: startsCluster ? clusterTitle(item.cluster, formatMessage) : undefined,
        items: [item],
      });
    } else {
      groups[groups.length - 1].items.push(item);
    }
  });
  return groups;
}

export function ChannelActionSheet({
  target,
  items,
  confirmingLeave,
  isPending,
  error,
  leave,
  onRun,
  onConfirmLeave,
  onCancelLeave,
  dmLeave = null,
  onConfirmDmLeave,
  onCancelDmLeave,
  rename = null,
  onConfirmRename,
  onClearRenameFailure,
  onClose,
}: {
  target: ChannelRowTarget;
  items: ChannelActionItem[];
  confirmingLeave: boolean;
  isPending: (key: ChannelActionKey) => boolean;
  error: string | null;
  leave: {pending: boolean; error: string | null};
  onRun: (key: ChannelActionKey) => void;
  onConfirmLeave: () => void;
  onCancelLeave: () => void;
  /** 1:1 「대화 나가기」 확인 단계(훅의 `dmLeave`). 있으면 메뉴 대신 선다. */
  dmLeave?: DmLeaveStepView | null;
  onConfirmDmLeave?: () => void;
  onCancelDmLeave?: () => void;
  /** 「이름 바꾸기」 단계(훅의 `rename`, ADR-0225 D10 · #5835). 있으면 머리까지 이 단계의 것으로 바뀐다. */
  rename?: ChannelRowActions['rename'];
  onConfirmRename?: (name: string) => void;
  onClearRenameFailure?: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const menuRef = channelActionMenuRef(target.title, target.channel);
  const isDm = target.channel.kind === 'dm';

  return (
    <PageSheet
      height="fit"
      onClose={onClose}
      accessibilityLabel={formatMessage(menuRef.key, menuRef.values as never)}
      scrimLabel={formatMessage('channels.actions.closeSheet')}
      scrimTestID="channel-sheet-backdrop"
      // 1:1 나가기 요청이 가는 동안은 몸짓으로 닫히지 않는다(요청은 이미 나갔다).
      dirty={dmLeave?.pending === true || rename?.pending === true}
      onDiscardPrompt={ignoreDiscard}
      testID="channel-action-sheet">
      {rename !== null && onConfirmRename ? (
        <RenameChannelBody
          current={target.channel.name ?? target.title}
          pending={rename.pending}
          failure={rename.failure}
          onSubmit={onConfirmRename}
          onEdit={onClearRenameFailure ?? ignoreDiscard}
          testIDPrefix="channel-sheet-rename"
        />
      ) : (
      <>
      <SheetHeader
        title={isDm ? target.title : `# ${target.title}`}
        titleTestID="channel-sheet-title"
        closeLabel={formatMessage('channels.actions.closeSheet')}
        closeTestID="channel-sheet-close"
        closeDisabled={dmLeave?.pending === true}
      />
      <SheetScroll testID="channel-sheet-scroll" scrollToTopWhen={dmLeave !== null}>
        {dmLeave !== null && onConfirmDmLeave && onCancelDmLeave ? (
          <DmLeaveConfirm
            step={dmLeave}
            onConfirm={onConfirmDmLeave}
            onCancel={onCancelDmLeave}
            testID="channel-dm-leave-confirm"
          />
        ) : confirmingLeave ? (
          <ConfirmStep
            testID="channel-leave-confirm"
            confirmArmMs={CONFIRM_ARM_MS}
            headline={formatMessage('timeline.channelLeave.title')}
            detail={formatMessage(channelLeaveConfirmBodyKey(target.channel.kind), {name: target.title})}
            error={leave.error}
            errorTestID="channel-leave-error"
            confirmLabel={formatMessage('timeline.channelLeave.confirm')}
            pendingLabel={formatMessage('timeline.channelLeave.busy')}
            cancelLabel={formatMessage('timeline.channelLeave.cancel')}
            pending={leave.pending}
            onCancel={onCancelLeave}
            onConfirm={onConfirmLeave}
            cancelTestID="channel-leave-cancel"
            confirmTestID="channel-leave-confirm-button"
          />
        ) : (
          <>
            {error !== null ? (
              <Sentence accessibilityRole="alert" style={styles.error} testID="channel-sheet-error">
                {error}
              </Sentence>
            ) : null}
            {groupItems(items, formatMessage).map(group => (
              <GroupCard key={group.key} label={group.title}>
                {group.items.map(item => {
                  const busy = isPending(item.key);
                  return (
                    <ListRow
                      key={item.key}
                      title={busy && item.busyLabel ? item.busyLabel : item.label}
                      // 알림 상태 표지는 오른쪽 값 자리다. 앞 칸·행 차례·위험색은 #4319 계약을 따른다.
                      trailing={isChannelActionStatusIcon(item.icon) ? <RowStatusIcon name={item.icon} /> : undefined}
                      tone={item.tone === 'danger' ? 'danger' : 'default'}
                      busy={busy}
                      // 닫는 길로 보내지 않는다: 이 시트는 왕복 중의 「…하는 중」·「복사됨」·실패를 스스로
                      // 보이는 면이라 행동이 끝날 때까지 떠 있어야 한다(코어 `channelActionKeepsMenuOpen` 이
                      // 같은 이유로 이 항목들을 「열어 둔다」고 정한다).
                      onPress={() => onRun(item.key)}
                      testID={`channel-sheet-${item.testKey}`}
                    />
                  );
                })}
              </GroupCard>
            ))}
          </>
        )}
      </SheetScroll>
      </>
      )}
    </PageSheet>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    error: {fontSize: font.label, color: color.danger, lineHeight: line.label},
  });
