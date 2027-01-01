import {uuidEq, type AgentRunProgress} from '@momo/core/lib/api';
import {formatPayloadRow, type AgentApprovalCardModel} from '@momo/core/features/timeline/agentCardModel';
import {
  cardReproposeReason,
  REPROPOSE_LABEL,
  reproposeDraft,
  reproposeTarget,
} from '@momo/core/features/approvals/expiry';
import {isParticipantConsent} from '@momo/core/features/timeline/approvalNote';
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {MESSAGE_PREVIEW_LINK_LABEL} from '@momo/core/features/approvals/messagePreview';
import {approvalRoleCopy, roleRequiredCopy} from '@momo/core/features/approvals/actionRole';
import {hasProfileAvatarPreview} from '@momo/core/features/approvals/avatarPreview';
import {teamAiNameOf} from '@momo/core/features/settings/teamAiName';
import {approvalHeadTitle} from '@momo/core/features/timeline/agentInitiative';
import {teamAiProposalLine, TEAM_AI_PROPOSAL_AUTHORITY_KEY} from '@momo/core/features/timeline/teamAi';
import React, {useCallback, useContext, useImperativeHandle, useRef, useState} from 'react';
import {AccessibilityInfo, Image, Pressable, StyleSheet, Text, useWindowDimensions, View} from 'react-native';
import {ds2Radius, font, line, radius, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {OutlineButton, PrimaryButton, Sentence, STACK_PILL_SCALE, TextAction} from '../../design/atoms';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useStyles} from '../../design/theme';
import {ApprovalDecision, type ApprovalDecisionHandle} from '../inbox/ApprovalDecision';
import {SHEET_ICONS} from '../../design/icons';
import {Avatar} from './Avatar';
import {timeLabel} from './MessageActionSheet';
import {RequestStateFace} from '../agents/RequestStatusChip';
import {approvalActionRows, ApprovalActionRows} from './ApprovalFacts';
import {ApprovalAvatarPreview} from './ApprovalAvatarPreview';
import {
  ApprovalMessagePreview,
  MESSAGE_PREVIEW_ACTION_NAME,
  openableMessagePreview,
} from './ApprovalMessagePreview';
import {LinkOnce} from './LinkOnce';
import type {ApprovalGate, ApprovalReceipt} from './approvalGate';
import {deadlinePassed} from './approvalGate';
import {phoneRequestBundle} from './requestLoop';
import {ApprovalsCheckingContext, DecisionFlightContext, RaisedBubbleContext} from './rowContexts';
import {copyText} from './copy';
import {useOpenDecisionStage} from '../decisionStage/openDecisionStage';
import {useApprovalBlockedLine} from '../connection/useApprovalBlockedLine';
import {isBlocked, useHidden} from '../moderation/hiddenContext';
import {spawnHostGate} from '@momo/core/features/timeline/spawnHostChoice';

export function RequestBundleCard({
  card,
  directory,
  viewerMemberId,
  gate,
  receipt,
  nowMs,
  offline,
  run,
  decisionRef,
  onSettled,
  onOpenMessage,
  onExpandAsk,
  onOpenDecision,
  onRepropose,
}: {
  card: AgentApprovalCardModel;
  directory: Directory;
  viewerMemberId?: string;
  gate: ApprovalGate | null;
  receipt?: ApprovalReceipt;
  nowMs: number;
  offline?: boolean;
  run?: AgentRunProgress;
  decisionRef?: React.Ref<ApprovalDecisionHandle>;
  onSettled?: (approvalId: string, outcome: DecisionOutcome) => void;
  onOpenMessage?: (channelId: string, messageId: string) => void;
  onExpandAsk?: () => void;
  onOpenDecision?: (approvalId: string) => void;
  /**
   * 닫힌 카드(만료·거부·실패)의 「다시 요청」이 이 화면의 입력창에 초안을 넣는다 (#5171). 넣었으면 `true`, 쓰던 글이 있어 거절했으면
   * `false`. 없으면 단추가 서지 않는다: 눌러도 아무 일 없는 버튼을 두지 않는다.
   */
  onRepropose?: (draft: string) => boolean;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  // 큰 글씨(결정 무대와 같은 문턱)에서는 머리 문장을 자르지 않는다(#4982): 두 줄에서 말줄임하면 어느 요청인지를 말하는 유일한
  // 문장이 AX3 에서 「…」로 끝난다. 기본 크기는 카드 높이를 지키려고 두 줄에서 접는다.
  const {fontScale} = useWindowDimensions();
  const stage = useOpenDecisionStage();
  const stageSource = useRef<View | null>(null);
  const openDecision = onOpenDecision ?? (stage ? (id: string) => stage(id, stageSource) : undefined);
  const [showing, setShowing] = useState<string>();
  const [rawKey, setRawKey] = useState<string>();
  const [opened, setOpened] = useState<string>();
  const [reproposeNote, setReproposeNote] = useState<string | null>(null);
  const formatMessage = useFormatMessage();
  // 막은 원인의 문장(#5262): 연결 모델이 없으면 undefined 라 아래에서 기존 문장으로 물러난다.
  const blockedLine = useApprovalBlockedLine();
  const decision = useRef<ApprovalDecisionHandle | null>(null);
  useImperativeHandle(decisionRef, () => ({decide: direction => decision.current?.decide(direction)}), []);
  // 「시키기」 층의 카드는 그 자리에서 한 번에 정해진다(#8126): 값을 접지 않는다.
  const onLayer = useContext(RaisedBubbleContext);
  const model = phoneRequestBundle(
    formatMessage,
    card,
    directory,
    viewerMemberId,
    gate,
    receipt,
    nowMs,
    offline,
    run,
    onLayer,
  );
  const pending = model.state === 'approval';
  const key = [card.approvalId, model.state, !!onExpandAsk].join('/');
  const expanded = showing === key;
  const toggle = () => {
    setShowing(expanded ? undefined : key);
    setRawKey(undefined);
    if (expanded) setOpened(undefined);
  };
  // 차단한 사람이 부탁했어도 승인은 그대로다. 이름만 뺀다(ADR-0241 D6).
  const {blocks} = useHidden();
  const requester = isBlocked(blocks, gate?.onBehalfOf) ? null : memberFor(directory, gate?.onBehalfOf);
  const request =
    requester &&
    (uuidEq(requester.id, viewerMemberId)
      ? formatMessage('timeline.origin.requesterSelf')
      : formatMessage('timeline.origin.requester', {name: requester.displayName}));
  /** 내가 정할 수 있는지 아직 모른다. 모르는 동안 「관리자의 승인을 기다려요」라고 하지 않는다. */
  const checking =
    useContext(ApprovalsCheckingContext) && gate === null && receipt === undefined && offline !== true;
  const role = card.action?.requiredRole;
  const roleLine = role ? approvalRoleCopy(role, formatMessage) : null;
  /** 누가 정할 수 있는지는 정할 수 없는 사람에게만 바로 말한다(웹과 같다). 정할 수 있는 사람은 카드를 펴면 본다. */
  const lead = card.action === null ? formatMessage('inbox.approval.phoneDefaultLead') : null;
  /** 카드는 이미 끝났는데 결정의 답은 아직 오는 중이다. 한 번만 보이는 값이 그 답에 실려 온다. */
  const receiving =
    useContext(DecisionFlightContext)?.ids.has(card.approvalId ?? '') === true &&
    receipt === undefined &&
    !(model.canDecide && gate !== null);
  const decideAfterReconnect =
    offline === true &&
    phoneRequestBundle(formatMessage, card, directory, viewerMemberId, gate, receipt, nowMs, false, run)
      .canDecide;
  // 고정된 참여자의 이름과 연결 안내가 권한의 일반 문장보다 앞선다.
  const waitingFor = decideAfterReconnect
    ? blockedLine ?? formatMessage('chat.request.reconnectDecision')
    : checking && model.waitingFor !== undefined
    ? formatMessage('common.state.checking')
    : isParticipantConsent(card.action)
    ? model.waitingFor
    : roleLine ?? model.waitingFor;
  const agentName = teamAiNameOf(formatMessage, memberFor(directory, card.requestedByMemberId));
  const proposal =
    pending && card.proposedVia && !card.proposedVia.hidden
      ? teamAiProposalLine(
          formatMessage,
          agentName,
          memberFor(directory, card.proposedVia.requesterId ?? undefined)?.displayName ??
            card.proposedVia.requesterName,
        )
      : undefined;
  const proposalAuthority = proposal ? formatMessage(TEAM_AI_PROPOSAL_AUTHORITY_KEY) : undefined;
  // 대기 중에 정할 수 없는 사람에게는 상태 줄이 이미 말한다. 두 번 말하지 않는다.
  const facts = expanded && card.action
    ? approvalActionRows(card.action, card, agentName, formatMessage, !pending || model.canDecide)
    : [];
  const resultRows = model.state === 'done' ? card.bundle?.result?.rows ?? [] : [];
  // 관리자에게만 코어가 골라 준 공개 필드를 한 번 더 접어 보여 준다.
  const canShowRaw = expanded && model.details.approvalId !== undefined;
  const showRaw = canShowRaw && rawKey === key;
  const toggleRaw = () => setRawKey(showRaw ? undefined : key);
  const rawLabel = formatMessage(showRaw ? 'timeline.fold.collapse' : 'timeline.card.rawData');
  const rawRows = showRaw ? card.detail.rows.map(row => formatPayloadRow(formatMessage, row)) : [];
  const withheld =
    showRaw && model.details.withheld > 0
      ? formatMessage('chat.request.withheld', {count: model.details.withheld})
      : undefined;
  const ledger =
    showRaw && model.details.approvalId !== undefined
      ? formatMessage('chat.request.ledger', {id: model.details.approvalId})
      : undefined;
  const spokenDetails = expanded
    ? [
        ...facts.map(row => row.spoken ?? [row.label, row.value, row.note].filter(Boolean).join('. ')),
        ...[...resultRows, ...rawRows].map(row => `${row.label}: ${row.value}`),
        withheld,
        ledger,
      ]
    : [];
  const headline = approvalHeadTitle(formatMessage, {
    agentInitiated: card.agentInitiated,
    title: model.intent ?? model.headline,
  });
  // 닫힌 카드의 다음 행동 「다시 요청」(#5171). 서는 조건은 웹 `AgentCard` 와 같은 코어 함수 둘이 정한다: 상태·거부한 사람·영수증 줄(`cardReproposeReason`:
  // 만료 카드가 이미 영수증 줄을 말하면 서지 않는다), 올린 이가 에이전트인가(`reproposeTarget`). 거부한 사람은 영수증이 먼저 안다(카드의
  // `decided_by` 는 서버 프레임이 올 때까지 없다).
  const decidedById = receipt?.decidedByMemberId ?? card.decidedByMemberId;
  const iDecided = decidedById !== undefined && uuidEq(decidedById, viewerMemberId);
  const reproposeReason = card.isResumeOffer
    ? null
    : cardReproposeReason(model.state, iDecided, receipt?.note);
  const reproposeTo =
    reproposeReason !== null && onRepropose !== undefined ? reproposeTarget(card, directory) : null;
  const repropose = () => {
    if (reproposeReason === null || reproposeTo === null) return;
    const seeded = onRepropose?.(reproposeDraft(reproposeTo.agent.handle, reproposeReason));
    // 입력창에 넣었는지 거절당했는지를 눈으로 보이고, VoiceOver 에는 소리로 알린다(iOS 에는 live region 이 없다).
    const note = formatMessage(
      seeded === true ? 'timeline.approval.reproposeSeeded' : 'timeline.approval.reproposeBusy',
    );
    setReproposeNote(note);
    AccessibilityInfo.announceForAccessibility(note);
  };
  const openStage = model.canDecide && model.decisionMode === 'open' && opened !== key;
  const review = () => {
    if (openDecision && card.approvalId) openDecision(card.approvalId);
    else {
      setShowing(key);
      setOpened(key);
    }
  };
  const avatar = hasProfileAvatarPreview(card.action);
  const avatarKey = avatar ? `${key}:${card.action?.preview?.sha256}` : undefined;
  const [readyAvatar, setReadyAvatar] = useState<string>();
  const onAvatarReady = useCallback(
    (ready: boolean) => {
      setReadyAvatar(ready ? avatarKey : undefined);
    },
    [avatarKey],
  );
  const waitingForAvatar = avatar && readyAvatar !== avatarKey;
  const canApprove = spawnHostGate(card.execution).canApprove && !waitingForAvatar;
  const resultTarget =
    model.ref?.type === 'message' && card.channelId !== undefined && onOpenMessage !== undefined
      ? model.ref.id
      : undefined;
  const resultLabel = model.next?.label ?? formatMessage('chat.request.result');
  const preview = openableMessagePreview(card, receipt?.status ?? card.status, onOpenMessage !== undefined);
  const rotor = [
    ...(preview ? [{name: MESSAGE_PREVIEW_ACTION_NAME, label: MESSAGE_PREVIEW_LINK_LABEL}] : []),
    ...(model.canDecide && !openStage
      ? [
          ...(canApprove ? [{name: 'approve', label: formatMessage('chat.request.approve')}] : []),
          {name: 'reject', label: formatMessage('chat.request.reject')},
        ]
      : []),
    ...(openDecision || openStage
      ? [
          {
            name: 'openDecision',
            label: formatMessage(openStage ? 'chat.request.openDecision' : 'chat.request.viewDecision'),
          },
        ]
      : []),
    // 액션의 이름은 낱말 상수(`REPROPOSE_LABEL`)를 라벨과 겸해서 쓴다: 직접 문구 장부는 맨 영어 낱말('repropose')도 문구로 세고,
    // 이름은 VoiceOver 가 읽지 않는 식별자라 한국어여도 해가 없다.
    ...(reproposeTo !== null ? [{name: REPROPOSE_LABEL, label: REPROPOSE_LABEL}] : []),
    {
      name: 'details',
      label: formatMessage(expanded ? 'chat.request.collapseDetails' : 'chat.request.details'),
    },
    ...(canShowRaw ? [{name: 'rawData', label: rawLabel}] : []),
    ...(resultTarget ? [{name: 'result', label: resultLabel}] : []),
    ...(receipt?.secretOnce ? [{name: 'copyLink', label: formatMessage('chat.copy.link')}] : []),
  ];
  const values = model.valueChips.length
    ? model.valueChips.map(value => value.labelText)
    : [model.summary || model.details.label];
  const warning = model.isReversible === false ? formatMessage('inbox.feedApproval.irreversible') : undefined;
  const status = [model.word, model.remainingLine, warning].filter(Boolean).join(' · ');
  const approvalOnly =
    model.state === 'executing' &&
    (receipt?.status ?? card.status) === 'approved' &&
    !card.bundle?.result &&
    (!run || run.phase === 'awaiting_approval' || run.phase === 'timed_out');
  const result = approvalOnly ? formatMessage('inbox.row.decisionApproved') : model.sentence;
  const by =
    model.decider && (model.state === 'done' || model.state === 'executing')
      ? formatMessage('timeline.requestBundle.approvedBy', {name: model.decider})
      : undefined;
  const decidedAt = card.decidedAtMs === undefined ? undefined : timeLabel(card.decidedAtMs);
  const large = fontScale >= STACK_PILL_SCALE;
  const face = card.requestedByMemberId ? (
    <Avatar directory={directory} memberId={card.requestedByMemberId} size={space.lg * 2} ground="muted" />
  ) : null;
  if (pending && onExpandAsk) {
    return (
      <Pressable
        style={styles.head}
        accessibilityRole="button"
        accessibilityState={{expanded: false}}
        accessibilityLabel={[model.proposer, headline, status, model.canDecide ? '' : waitingFor].filter(Boolean).join('. ')}
        onPress={onExpandAsk}
        testID="request-bundle-folded"
      >
        {face}
        <View style={styles.flex}>
          <Sentence numberOfLines={large ? undefined : 1} style={styles.sentence}>
            {headline}
          </Sentence>
          <Sentence style={styles.meta}>
            {[model.proposer, status, model.canDecide ? '' : waitingFor].filter(Boolean).join(' · ')}
          </Sentence>
        </View>
      </Pressable>
    );
  }
  const arrow = (
    <Image source={SHEET_ICONS.chevron} accessible={false} style={[styles.arrow, expanded && styles.up]} />
  );
  return (
    <View
      ref={stageSource}
      collapsable={false}
      style={pending ? styles.card : styles.result}
      accessible
      accessibilityRole="summary"
      accessibilityState={{expanded}}
      accessibilityLabel={[
        pending ? model.proposer : result,
        pending ? headline : by ?? headline,
        ...(pending && !(expanded && model.valueChips.length) ? values : []),
        pending ? status : decidedAt,
        expanded && !card.proposedVia ? request : '',
        proposal,
        proposalAuthority,
        pending && !receiving ? (model.canDecide ? lead : waitingFor) : '',
        receiving ? formatMessage('timeline.card.receiving') : '',
        receipt?.note ?? '',
        ...spokenDetails,
      ]
        .filter(Boolean)
        .join('. ')}
      accessibilityActions={rotor}
      onAccessibilityAction={event => {
        switch (event.nativeEvent.actionName) {
          case MESSAGE_PREVIEW_ACTION_NAME:
            if (preview) onOpenMessage?.(preview.channelId, preview.messageId);
            break;
          case 'rawData':
            if (canShowRaw) toggleRaw();
            break;
          case 'approve':
            decision.current?.decide('approve');
            break;
          case 'reject':
            decision.current?.decide('reject');
            break;
          case 'openDecision':
            review();
            break;
          case REPROPOSE_LABEL:
            repropose();
            break;
          case 'details':
            toggle();
            break;
          case 'result':
            if (resultTarget && card.channelId) onOpenMessage?.(card.channelId, resultTarget);
            break;
          case 'copyLink':
            if (receipt?.secretOnce)
              void copyText(receipt.secretOnce.value).then(ok => {
                if (!ok) return;
                receipt.onSecretCopied?.();
                AccessibilityInfo.announceForAccessibility(formatMessage('chat.copy.linkCopied'));
              });
            break;
        }
      }}
      testID="request-bundle-card"
    >
      {pending ? (
        <>
          <View style={styles.head}>
            {face}
            <View style={styles.flex}>
              {model.proposer ? <Text style={styles.who}>{model.proposer}</Text> : null}
              <Sentence
                testID="request-bundle-headline"
                numberOfLines={large ? undefined : 2}
                style={styles.headline}
              >
                {headline}
              </Sentence>
            </View>
          </View>
          <Pressable
            style={styles.value}
            accessibilityRole="button"
            accessibilityState={{expanded}}
            accessibilityLabel={values.join('. ')}
            onPress={toggle}
            testID="request-bundle-details-toggle"
          >
            <Sentence
              style={[styles.flex, styles.sentence]}
              numberOfLines={large || onLayer || expanded ? undefined : 1}
            >
              {model.valueChips.length === 0 ? model.summary || model.details.label : null}
              {model.valueChips.map((value, index) => (
                <Text key={index} accessibilityLabel={value.labelText} testID="request-bundle-value">
                  {index ? ' · ' : ''}
                  {value.before !== undefined && value.after !== undefined ? (
                    <>
                      <Text style={styles.before}>{value.before}</Text>
                      {' → '}
                    </>
                  ) : null}
                  {value.after ?? value.value}
                </Text>
              ))}
              {model.moreValues > 0 ? (
                <>
                  {' · '}
                  <Text style={styles.meta}>
                    {formatMessage('chat.request.moreValues', {count: model.moreValues})}
                  </Text>
                </>
              ) : null}
            </Sentence>
            {arrow}
          </Pressable>
        </>
      ) : (
        <Pressable
          style={styles.head}
          accessibilityRole="button"
          accessibilityState={{expanded}}
          onPress={toggle}
          testID="request-bundle-details-toggle"
        >
          <Sentence
            numberOfLines={large ? undefined : 1}
            style={[styles.flex, styles.meta]}
            testID={`request-state-${model.state}`}
            accessibilityLabel={approvalOnly ? result : model.word}
          >
            <Text style={styles.who} testID="request-bundle-sentence">
              {result}
            </Text>
            {' · '}
            {[by ?? headline, decidedAt].filter(Boolean).join(' · ')}
          </Sentence>
          {arrow}
        </Pressable>
      )}
      {expanded ? (
        <View style={styles.details} testID="request-bundle-details">
          {!pending ? <Sentence style={styles.headline}>{headline}</Sentence> : null}
          {request && !card.proposedVia ? <Sentence style={styles.meta}>{request}</Sentence> : null}
          {facts.length ? <ApprovalActionRows rows={facts} /> : null}
          {resultRows.map((row, index) => (
            <Sentence key={index} style={styles.sentence}>{`${row.label} · ${row.value}`}</Sentence>
          ))}
          {canShowRaw ? (
            <TextAction label={rawLabel} onPress={toggleRaw} testID="request-bundle-raw-toggle" />
          ) : null}
          {rawRows.map((row, index) => (
            <Sentence key={index} style={styles.meta}>{`${row.label} · ${row.value}`}</Sentence>
          ))}
          {withheld ? <Text style={styles.meta}>{withheld}</Text> : null}
          {ledger ? (
            <Text selectable style={styles.meta}>
              {ledger}
            </Text>
          ) : null}
        </View>
      ) : null}
      {proposal ? (
        <Sentence style={styles.meta}>
          {proposal} · {proposalAuthority}
        </Sentence>
      ) : null}
      {pending && avatar ? (
        <ApprovalAvatarPreview
          onReadyChange={onAvatarReady}
          card={card}
          agentName={memberFor(directory, card.requestedByMemberId)?.displayName ?? null}
        />
      ) : null}
      {preview !== null && onOpenMessage ? (
        <ApprovalMessagePreview preview={preview} onOpen={onOpenMessage} />
      ) : null}
      {pending || receiving || (receipt && (expanded || receipt.secretOnce)) ? (
        <View
          testID={card.action ? 'approval-action-footer' : undefined}
          style={card.action ? styles.actionFooter : undefined}
        >
          {pending ? (
            <View style={styles.foot}>
              <View style={styles.status}>
                <RequestStateFace state={model.state} />
                {model.remainingLine ? <Text style={styles.meta}>{model.remainingLine}</Text> : null}
                {warning ? <Sentence style={styles.warning}>{warning}</Sentence> : null}
                {!model.canDecide && !receiving ? (
                  <Sentence style={styles.meta} testID="request-bundle-waiting">
                    {waitingFor}
                  </Sentence>
                ) : null}
              </View>
              {model.canDecide && gate !== null ? (
                openStage ? (
                  <PrimaryButton
                    label={formatMessage('timeline.requestBundle.openDecision')}
                    onPress={review}
                  />
                ) : (
                  <ApprovalDecision
                    approvalId={gate.approvalId}
                    deadlinePassed={deadlinePassed(gate, nowMs)}
                    lead={lead}
                    shape="request"
                    approveDisabled={waitingForAvatar}
                    arrivalPlace={`${expanded}/${showRaw}`}
                    subject={model.headline}
                    execution={card.execution}
                    decisionRef={decision}
                    forbiddenCopy={
                      card.action?.requiredRole
                        ? roleRequiredCopy(card.action.requiredRole, formatMessage)
                        : null
                    }
                    // 서버가 줄여 보낸 값은 층에서도 다 보여 줄 수 없다. 그때만 인박스처럼 한 번 더 묻는다.
                    confirmBeforeCommit={onLayer && model.moreValues > 0}
                    onSettled={outcome => onSettled?.(gate.approvalId, outcome)}
                    testIDPrefix={`card-approval-${gate.approvalId}`}
                  />
                )
              ) : null}
            </View>
          ) : null}
          {receiving ? (
            <Sentence style={styles.meta} testID="request-bundle-receiving">
              {formatMessage('timeline.card.receiving')}
            </Sentence>
          ) : null}
          {receipt !== undefined && (pending || expanded || receipt.secretOnce) ? (
            <Sentence style={styles.meta} testID="request-bundle-receipt">
              {receipt.note}
            </Sentence>
          ) : null}
          {receipt?.secretOnce !== undefined ? (
            <LinkOnce secret={receipt.secretOnce} onCopied={receipt.onSecretCopied} />
          ) : null}
        </View>
      ) : null}
      {resultTarget && card.channelId && onOpenMessage ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={resultLabel}
          onPress={() => onOpenMessage(card.channelId!, resultTarget)}
          style={styles.detailsButton}
          testID="request-bundle-result"
        >
          <Text style={styles.meta}>{resultLabel}</Text>
        </Pressable>
      ) : null}
      {reproposeTo !== null ? (
        <View style={styles.closedNext} testID="request-bundle-closed-next">
          <OutlineButton label={REPROPOSE_LABEL} onPress={repropose} testID="request-bundle-repropose" />
          {reproposeNote !== null ? (
            <Sentence style={styles.meta} testID="request-bundle-repropose-note">
              {reproposeNote}
            </Sentence>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    card: {
      backgroundColor: color.surfaceMuted,
      borderRadius: ds2Radius.card,
      padding: space.md,
      gap: space.sm,
    },
    flex: {flex: 1, minWidth: 0},
    result: {gap: space.xs, paddingHorizontal: space.sm},
    head: {flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: TOUCH_TARGET},
    actionFooter: {
      paddingTop: space.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: color.border,
      gap: space.sm,
    },
    foot: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'flex-end',
      alignItems: 'center',
      gap: space.sm,
    },
    status: {
      marginRight: 'auto',
      maxWidth: '100%',
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: space.xs,
    },
    warning: {fontSize: font.meta, lineHeight: line.meta, color: color.warn},
    who: {fontSize: font.label, lineHeight: line.label, color: color.text, fontWeight: '600'},
    arrow: {
      width: line.meta,
      height: line.meta,
      tintColor: color.textMuted,
      transform: [{rotate: '90deg'}],
    },
    up: {transform: [{rotate: '-90deg'}]},
    headline: {
      fontSize: font.body,
      lineHeight: line.body,
      color: color.text,
      fontWeight: '600',
    },
    sentence: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.text,
    },
    meta: {
      fontSize: font.meta,
      lineHeight: line.meta,
      color: color.textMuted,
    },
    value: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: TOUCH_TARGET,
      backgroundColor: color.surface,
      borderRadius: radius.sm,
      padding: space.sm,
      gap: space.xs,
    },
    before: {color: color.textMuted, textDecorationLine: 'line-through'},
    detailsButton: {
      minHeight: TOUCH_TARGET,
      justifyContent: 'center',
      alignSelf: 'flex-start',
      paddingHorizontal: space.sm,
    },
    details: {gap: space.sm},
    // 웹의 `self-start` 작은 윤곽 단추처럼 왼쪽에 붙고, 누른 뒤의 한 줄(넣었어요/못 넣었어요)이 그 아래에 선다.
    closedNext: {alignItems: 'flex-start', gap: space.xs},
  });
