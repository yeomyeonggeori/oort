import type {RosterMember} from '@momo/core/lib/api';
import {
  askStarters,
  askTarget,
  canSeatAskAgent,
  type AskStarter,
  type AskStarterId,
} from '@momo/core/features/quickAsk/model';
import {idKey, memberFor} from '@momo/core/features/workspace/directory';
import React, {useEffect, useRef, useState} from 'react';
import {ScrollView, StyleSheet, View, type ImageSourcePropType} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {FailureBanner, QuietButton, Sentence} from '../../design/atoms';
import {CONV_ICONS, HOME_ICONS, MENU_ICONS} from '../../design/icons';
import {
  PageSheet,
  usePageSheetAction,
  usePageSheetHandoff,
  usePageSheetKeyboard,
  usePageSheetScrollProps,
} from '../../design/PageSheet';
import {SendBar} from '../../design/SendBar';
import {SheetHeader} from '../../design/SheetChrome';
import {ChoiceRow, GroupCardItem, ListRow, RowIcon} from '../../design/sheetParts';
import {useStyles} from '../../design/theme';
import {font, line, SAFE_GUTTER, SHEET, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {askDraftKey, useHoldDraftOnEntry, useRestoredEntryDraft} from '../../lib/entryDrafts';
import {useNow} from '../../lib/useNow';
import {useSession} from '../../session/useSession';
import {Avatar} from '../conversation/Avatar';
import {useDirectory} from '../workspace/queries';
import {useChosenAskAgent} from './askAgentStore';
import {QuickAskTurns} from './QuickAskTurns';
import {useQuickAsk} from './useQuickAsk';

// =============================================================================
// 「코메토에게 시키기」 시트 (#8125, 확정 시안 폰 「가」).
//
// 하단 줄의 부르기 칸(`ShellChrome`, #8126)이 연다. 화면을 옮기지 않고 말로 적으면 메인 에이전트와의 1:1 로 가고, 답과 확인이 이 시트
// 안에 이어진다. 시킬 상대와 권하는 일은 코어 `features/quickAsk/model` 이 웹 · 데스크탑과 같은 규칙으로 정한다.
//
// 앞에 있는 얼굴이 누구에게 가는지를 말한다. 고를 상대가 둘 이상이면 누를 수 있고, 목록은 시트 안에서 펼친다(시트 위에 시트를
// 겹치지 않는다). 고른 상대는 서버에 남아 맥과 같다(ADR-0239 D7). 말로 시키기(#8098)는 입력칸 끝의 자리로 들어온다.
//
// 상대가 쉬고 있으면(쓸 AI 가 없거나 일시정지) 입력칸을 잠그고 까닭 한 줄이 선다. 바꿀 수 있는 사람에게는 그 줄이 AI 시트로 가는 문이다.
// =============================================================================

const STARTER_ICON: Record<AskStarterId, ImageSourcePropType> = {
  channel: MENU_ICONS.channel,
  summary: CONV_ICONS.list,
  find: CONV_ICONS.search,
  invite: HOME_ICONS.user,
  agent: MENU_ICONS.agent,
};

export function QuickAskSheet({
  onOpenConversation,
  onOpenAi,
  onClose,
}: {
  onOpenConversation: (channelId: string, title: string) => void;
  /** 쉬는 상대를 바꾸러 가는 문(AI 시트). */
  onOpenAi: () => void;
  onClose: () => void;
}): React.JSX.Element | null {
  const formatMessage = useFormatMessage();
  const {member, workspaceId} = useSession();
  const {directory} = useDirectory(workspaceId);
  const [chosen] = useChosenAskAgent(workspaceId, member.id);
  const target = askTarget(directory.members, member.id, chosen);
  const [agentName] = useState(target.kind === 'none' ? '' : target.agent.displayName);
  const title = formatMessage('quickAsk.ask.row', {
    name: target.kind === 'none' ? agentName : target.agent.displayName,
  });
  return (
    <PageSheet
      height="fit"
      onClose={onClose}
      accessibilityLabel={title}
      scrimLabel={formatMessage('common.action.close')}
      testID="quick-ask-sheet">
      <Body title={title} onOpenConversation={onOpenConversation} onOpenAi={onOpenAi} />
    </PageSheet>
  );
}

function Body({
  title,
  onOpenConversation,
  onOpenAi,
}: {
  title: string;
  onOpenConversation: (channelId: string, title: string) => void;
  onOpenAi: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const insets = useSafeAreaInsets();
  const keyboard = usePageSheetKeyboard();
  const afterClose = usePageSheetAction();
  const handoff = usePageSheetHandoff();
  const nowMs = useNow();
  const {member, workspaceId} = useSession();
  const directoryQuery = useDirectory(workspaceId);
  const {directory} = directoryQuery;
  const [chosen, choose] = useChosenAskAgent(workspaceId, member.id);
  const target = askTarget(directory.members, member.id, chosen);
  const role = memberFor(directory, member.id)?.role;
  const starters = askStarters(target, role, !directoryQuery.isPending);
  const canSeat = canSeatAskAgent(role);
  const restKey =
    target.kind !== 'resting'
      ? null
      : target.reason === 'asleep'
        ? canSeat ? 'quickAsk.rest.asleepAdmin' : 'quickAsk.rest.asleepMember'
        : canSeat ? 'quickAsk.rest.pausedAdmin' : 'quickAsk.rest.pausedMember';
  const quickAsk = useQuickAsk();
  const {session, noteNewest} = quickAsk;

  const draftKey = askDraftKey(workspaceId);
  const restored = useRestoredEntryDraft<string>(draftKey);
  const [text, setText] = useState(restored ?? '');
  useHoldDraftOnEntry<string>(draftKey, () => (text.trim() === '' ? undefined : text));
  const [starter, setStarter] = useState<AskStarter | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [chooseFailed, setChooseFailed] = useState(false);
  const inputRef = useRef<React.ComponentRef<typeof SendBar>>(null);
  const scrollRef = useRef<ScrollView>(null);
  // 맨 아래를 보고 있으면 새 글 · 자라는 답을 따라 내려간다. 위로 올려 읽는 중이면 그대로 둔다.
  const followRef = useRef(true);
  const viewport = useRef(0);
  const sheetScroll = usePageSheetScrollProps({
    onScroll: event => {
      const {contentOffset, contentSize, layoutMeasurement} = event.nativeEvent;
      followRef.current = contentSize.height - contentOffset.y - layoutMeasurement.height <= space.xl;
    },
    onLayout: event => {
      viewport.current = event.nativeEvent.layout.height;
    },
    onContentSizeChange: () => {
      if (session !== null && followRef.current) scrollRef.current?.scrollToEnd({animated: false});
    },
  });
  const askCount = session?.asks.length ?? 0;
  useEffect(() => {
    if (askCount > 0) followRef.current = true;
  }, [askCount]);

  const agent: RosterMember | null = session?.agent ?? (target.kind === 'ready' ? target.agent : null);
  const shown: RosterMember | null = agent ?? (target.kind === 'resting' ? target.agent : null);
  const canChoose = session === null && target.kind === 'ready' && target.options.length > 1;

  async function submit(value: string): Promise<void> {
    if (agent === null || value.trim() === '') return;
    setText('');
    setChoosing(false);
    inputRef.current?.blur();
    const sent = await quickAsk.ask(agent, value);
    // 보내지 못했으면 쓴 말을 돌려놓는다. 그 사이 새로 쓴 말이 있으면 덮지 않는다.
    if (!sent) setText(now => (now === '' ? value : now));
    else setStarter(null);
  }

  const face =
    shown === null ? null : <Avatar directory={directory} memberId={shown.id} ground="muted" />;

  return (
    <View style={styles.body}>
      <SheetHeader title={title} closeLabel={formatMessage('common.action.close')} closeTestID="quick-ask-close" />
      <ScrollView
        ref={scrollRef}
        {...sheetScroll}
        style={styles.scroll}
        contentContainerStyle={session === null ? styles.list : styles.turns}
        keyboardShouldPersistTaps="handled"
        testID="quick-ask-scroll">
        {quickAsk.error !== null || chooseFailed ? (
          <View style={session === null ? styles.error : styles.gutter}>
            <FailureBanner message={quickAsk.error ?? formatMessage('quickAsk.agent.chooseFailed')} testID="quick-ask-error" />
          </View>
        ) : null}
        {session !== null ? (
          <>
            <QuickAskTurns ask={session} directory={directory} nowMs={nowMs} onNewest={noteNewest} />
            {session.channelId !== null ? (
              <View style={styles.open}>
                <QuietButton
                  size="small"
                  label={formatMessage('quickAsk.chat.open', {name: session.agent.displayName})}
                  onPress={() => {
                    const channelId = session.channelId;
                    if (channelId !== null) {
                      afterClose(() => onOpenConversation(channelId, session.agent.displayName));
                    }
                  }}
                  testID="quick-ask-open-chat"
                />
              </View>
            ) : null}
          </>
        ) : choosing && target.kind === 'ready' ? (
          target.options.map((option, index) => (
            <GroupCardItem key={option.id} index={index} count={target.options.length} inset={AGENT_FACE}>
              <ChoiceRow
                leading={<Avatar directory={directory} memberId={option.id} ground="muted" />}
                leadingWidth={AGENT_FACE}
                leadingAlign="center"
                title={option.displayName}
                selected={idKey(option.id) === idKey(target.agent.id)}
                onPress={() => {
                  setChooseFailed(false);
                  void choose(option.id).then(kept => setChooseFailed(!kept));
                  setChoosing(false);
                  inputRef.current?.focus();
                }}
                testID={`quick-ask-agent-${option.handle}`}
              />
            </GroupCardItem>
          ))
        ) : restKey !== null && target.kind === 'resting' ? (
          canSeat ? (
            <GroupCardItem index={0} count={1}>
              <ListRow
                leading={<RowIcon source={MENU_ICONS.agent} />}
                title={formatMessage(restKey, {name: target.agent.displayName})}
                accessory="chevron"
                onPress={() => handoff(onOpenAi)}
                testID="quick-ask-resting"
              />
            </GroupCardItem>
          ) : (
            <Sentence style={styles.rest} testID="quick-ask-resting">{formatMessage(restKey, {name: target.agent.displayName})}</Sentence>
          )
        ) : (
          starters.map((item, index) => (
            <GroupCardItem key={item.id} index={index} count={starters.length}>
              <ListRow
                leading={<RowIcon source={STARTER_ICON[item.id]} />}
                title={formatMessage(item.labelKey)}
                onPress={() => {
                  setStarter(item);
                  inputRef.current?.focus();
                }}
                testID={`quick-ask-starter-${item.id}`}
              />
            </GroupCardItem>
          ))
        )}
      </ScrollView>
      <View style={[styles.bar, {paddingBottom: keyboard > 0 ? space.sm : Math.max(insets.bottom, space.lg)}]}>
        <SendBar
          ref={inputRef}
          autoFocus={agent !== null}
          value={text}
          onChangeText={setText}
          onSubmit={value => void submit(value)}
          locked={agent === null}
          leading={face}
          onPressLeading={canChoose ? () => setChoosing(open => !open) : undefined}
          leadingLabel={formatMessage('quickAsk.agent.choose', {name: agent?.displayName ?? ''})}
          leadingExpanded={choosing}
          leadingTestID="quick-ask-choose"
          placeholder={
            starter !== null
              ? formatMessage(starter.exampleKey)
              : formatMessage(session === null ? 'quickAsk.box.task' : 'quickAsk.box.followUp')
          }
          accessibilityLabel={title}
          sendLabel={formatMessage('quickAsk.door.ask')}
          testID="quick-ask"
        />
      </View>
    </View>
  );
}

/** 입력칸 앞 · 고르는 줄의 얼굴(코어 `AVATAR_SIZE`). */
const AGENT_FACE = 32;

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    body: {flexShrink: 1},
    scroll: {flexGrow: 0, flexShrink: 1},
    list: {paddingHorizontal: SAFE_GUTTER, paddingTop: SHEET.bodyTop, paddingBottom: space.md},
    turns: {paddingBottom: space.sm},
    rest: {paddingVertical: space.md, fontSize: font.body, lineHeight: line.heading, color: color.textMuted, textAlign: 'center'},
    gutter: {paddingHorizontal: SAFE_GUTTER},
    error: {paddingBottom: space.md},
    open: {alignItems: 'flex-start', paddingHorizontal: SAFE_GUTTER, paddingTop: space.xs},
    bar: {paddingHorizontal: SAFE_GUTTER, paddingTop: space.sm},
  });
