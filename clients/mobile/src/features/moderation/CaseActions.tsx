import {askDelete, canDeleteToo, canRestore, takeDownSlot, type CasePress, type CaseSeen, type DeskCase} from '@momo/core/features/moderation/desk';
import {contactUrl, REPORT_NOTE_MAX} from '@momo/core/features/moderation/report';
import React, {useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Image, Pressable, StyleSheet, View} from 'react-native';

import {DangerButton, OutlineButton, Sentence} from '../../design/atoms';
import {CONV_ICONS, CONV_ICON_SIZE} from '../../design/icons';
import {MODERATION_ICONS, MODERATION_ICON_SIZE} from '../../design/icons/moderationIcons';
import {FeedIconAction} from '../../design/feedRowParts';
import {ButtonPair, useArmed} from '../../design/sheetParts';
import {usePalette, useStyles} from '../../design/theme';
import {font, line, PRESSED_OPACITY, radius, slopTo, space, TOUCH_TARGET, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';
import {Field} from '../../shell/sheetForm';
import {MoreMenu, type MenuOrigin, type MoreMenuRow} from '../conversation/MoreMenu';
import {useOnline} from '../inbox/useOnline';
import {useWorkspaceIdentity} from '../workspace/queries';
import {focusOn} from './HiddenRow';
import {MOD} from './moderationDesign';
import {byLine, OperatorContact} from './ReportForm';
import {useCasePress, type CaseEnd} from './useCase';

// =============================================================================
// 카드의 할 일 (ADR-0241 D7 · D11, 시안 「신고와 차단」 물음 4의 A). 한 번 누르면 그 신고가 끝난다.
//
//   그대로 두기                   묻지 않고 끝난다.
//   글 지우기 · 내보내기            같은 자리에서 한 번 더 묻는다. 되돌릴 수 없어서다.
//   메모 남기기                   끝내지 않는다.
// =============================================================================

type Step = 'rest' | 'note' | 'delete_message' | 'delete_expression' | 'remove_member';
/** 물음의 단추: 무엇을 하는 물음인가. */
const ASKS = {delete_message: 'moderation.desk.yesDelete', delete_expression: 'moderation.desk.yesDelete', remove_member: 'moderation.desk.yesRemove'} as const;

export function CaseActions({c, seen, still, onEnd}: {
  c: DeskCase;
  seen: CaseSeen;
  /** 이 카드가 막 움직이지 않았다(`Sight.still`). */
  still: () => boolean;
  onEnd: (end: CaseEnd) => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const t = useFormatMessage();
  const {workspaceId} = useSession();
  const offline = !useOnline();
  const contact = contactUrl(useWorkspaceIdentity(workspaceId).operatorContactUrl);
  const [step, setStep] = useState<Step>('rest');
  const [note, setNote] = useState('');
  const [alsoDelete, setAlsoDelete] = useState(true);
  const {press, sending, failure, reset} = useCasePress(c, seen, onEnd);

  // 두 번 이어 누른 손이 막 바뀐 단추(물음의 「지우기」, 밀려온 카드의 「그대로 두기」)를 누르지 않게.
  const armed = useArmed(step);
  const act = (run: () => void) => armed(() => {
    if (still()) run();
  });

  const more = useRef<View>(null);
  const question = useRef<View>(null);
  const before = useRef<Step>(step);
  useEffect(() => {
    if (before.current === step) return;
    before.current = step;
    // 메모의 칸은 스스로 초점을 받는다.
    if (step !== 'note') focusOn((step === 'rest' ? more : question).current);
  }, [step]);
  const failed = failure === null ? null : t(failure);
  useEffect(() => {
    if (failed !== null) AccessibilityInfo.announceForAccessibility(failed);
  }, [failed]);

  const go = (next: Step) => {
    reset();
    setAlsoDelete(true);
    setStep(next);
  };
  const send = (what: CasePress) => press(what, {onSuccess: () => what.action === 'note' && (setNote(''), go('rest'))});
  const save = () => {
    if (sending !== null || offline) return;
    const text = note.trim();
    if (text === '') go('rest');
    else send({action: 'note', note: text});
  };

  const off = (action: CasePress['action']) => offline || (sending !== null && sending !== action);
  const ask = step === 'rest' || step === 'note' ? null : step;
  const slot = takeDownSlot(c);
  const asked = askDelete(c);
  return (
    <View style={styles.root} testID="case-actions">
      {step === 'note' ? (
        <View style={styles.row}>
          <View style={styles.field}>
            <Field
              autoFocus
              accessibilityLabel={t('moderation.desk.noteField')}
              placeholder={t('moderation.desk.noteField')}
              maxLength={REPORT_NOTE_MAX}
              value={note}
              onChangeText={setNote}
              returnKeyType="done"
              onSubmitEditing={save}
              testID="case-note"
            />
          </View>
          <OutlineButton label={t('moderation.desk.noteSave')} disabled={offline} busy={sending === 'note'} onPress={save} testID="case-note-save" />
        </View>
      ) : null}
      {failed === null ? null : <Sentence style={styles.failure} testID="case-failure">{failed}</Sentence>}
      {ask !== null ? (
        <>
          <View ref={question} accessible testID="case-ask">
            <Sentence style={styles.ask}>{byLine(ask === 'remove_member' ? t('moderation.desk.askRemove') : t(asked.key, asked.values))}</Sentence>
          </View>
          {ask === 'remove_member' && canDeleteToo(c) ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{checked: alsoDelete, disabled: sending !== null}}
              disabled={sending !== null}
              hitSlop={slopTo(MOD.check)}
              onPress={() => setAlsoDelete(!alsoDelete)}
              style={({pressed}) => [styles.also, pressed && styles.pressed]}
              testID="case-also-delete">
              <View style={[styles.check, alsoDelete && styles.checkOn]}>
                {alsoDelete ? <Image source={CONV_ICONS.check} style={styles.checkIcon} accessibilityElementsHidden /> : null}
              </View>
              <Sentence style={styles.alsoText}>{t('moderation.desk.alsoDelete')}</Sentence>
            </Pressable>
          ) : null}
          <ButtonPair
            secondary={<OutlineButton label={t('common.action.cancel')} disabled={sending !== null} onPress={act(() => go('rest'))} testID="case-cancel" />}
            primary={
              <DangerButton
                label={t(ASKS[ask])}
                disabled={offline}
                busy={sending !== null}
                onPress={act(() => send(ask === 'remove_member' ? {action: ask, deleteMessage: alsoDelete && canDeleteToo(c)} : {action: ask}))}
                testID="case-confirm"
              />
            }
          />
        </>
      ) : (
        <>
          {slot === 'another' ? <Sentence style={styles.another} testID="case-another">{t('moderation.desk.another')}</Sentence> : null}
          <View style={styles.row}>
            <More c={c} buttonRef={more} onGo={go} />
            {seen === 'open' ? (
              <View style={styles.grow}>
                <OutlineButton
                  label={t(c.kind === 'expression' && !c.gone ? 'moderation.desk.keepHidden' : 'moderation.desk.keep')}
                  disabled={off('keep')}
                  busy={sending === 'keep'}
                  onPress={act(() => send({action: 'keep'}))}
                  testID="case-keep"
                />
              </View>
            ) : null}
            {canRestore(c) ? (
              <View style={styles.grow}>
                <OutlineButton
                  label={t('moderation.desk.restore')}
                  disabled={off('restore_expression')}
                  busy={sending === 'restore_expression'}
                  onPress={act(() => send({action: 'restore_expression'}))}
                  testID="case-restore"
                />
              </View>
            ) : null}
            {slot === 'operator' && (c.kind === 'message' || contact !== undefined) ? <View style={styles.grow}><OperatorContact url={contact} /></View> : null}
            {slot === 'delete' ? (
              <View style={styles.grow}>
                <OutlineButton
                  dangerInk
                  label={t(c.kind === 'message' ? 'moderation.desk.delete' : 'moderation.desk.deleteExpression')}
                  icon={<Image source={MODERATION_ICONS.trash} style={{width: MODERATION_ICON_SIZE.trash, height: MODERATION_ICON_SIZE.trash, tintColor: palette.danger}} />}
                  disabled={offline || sending !== null}
                  onPress={act(() => go(c.kind === 'message' ? 'delete_message' : 'delete_expression'))}
                  testID="case-delete"
                />
              </View>
            ) : null}
          </View>
        </>
      )}
    </View>
  );
}

/** 「더 보기」: 메모와 내보내기. 소유자는 못 내보낸다고 그 자리에서 말한다. */
function More({c, buttonRef, onGo}: {c: DeskCase; buttonRef: React.RefObject<View | null>; onGo: (step: Step) => void}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const t = useFormatMessage();
  const [open, setOpen] = useState(false);
  const [origin, setOrigin] = useState<MenuOrigin | null>(null);
  const label = t('chat.pressMenu.more');
  const rows: MoreMenuRow[] = [
    {testID: 'case-menu-note', icon: 'pencil', title: t('moderation.desk.note'), press: menu => menu.handoff(() => onGo('note'))},
  ];
  if (c.removal === 'allowed') {
    rows.push({testID: 'case-menu-remove', icon: 'removePerson', title: t('moderation.desk.remove', {name: c.whose.name}), danger: true, press: menu => menu.handoff(() => onGo('remove_member'))});
  } else if (c.removal === 'owner') {
    rows.push({testID: 'case-menu-owner', icon: 'removePerson', title: t('moderation.desk.removeOwner'), disabled: true, press: menu => menu.close()});
  }
  const button = (
    <FeedIconAction
      icon={CONV_ICONS.more}
      iconSize={CONV_ICON_SIZE.more}
      strong
      accessibilityLabel={label}
      onPress={() => {
        // 메뉴는 누른 동그라미에서 자란다. 재기는 바로 답한다. 답하지 않으면 메뉴만 선다.
        setOrigin(null);
        buttonRef.current?.measureInWindow?.((x, y, width, height) => {
          if (height > 0) setOrigin({anchor: {x, y, width, height}, held: <View style={styles.more}>{button}</View>});
        });
        setOpen(true);
      }}
      testID="case-more"
    />
  );
  return (
    <>
      <View ref={buttonRef} collapsable={false} style={styles.more}>{button}</View>
      <MoreMenu
        open={open}
        origin={origin}
        near={rows}
        error={null}
        accessibilityLabel={label}
        dismissLabel={t('mobile.profile.moreClose')}
        prefix="case-menu"
        testID="case-menu"
        onClose={() => setOpen(false)}
      />
    </>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    root: {gap: space.md},
    row: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: space.sm},
    grow: {flexGrow: 1},
    field: {flex: 1, minWidth: MOD.textMin},
    failure: {fontSize: font.label, lineHeight: line.label, color: color.danger},
    ask: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.danger},
    another: {fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    also: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
    alsoText: {flex: 1, fontSize: font.label, lineHeight: line.label, fontWeight: '500', color: color.text},
    check: {
      width: MOD.check,
      height: MOD.check,
      borderRadius: radius.pill,
      borderWidth: 1,
      borderColor: color.textFaint,
      alignItems: 'center',
      justifyContent: 'center',
    },
    checkOn: {borderColor: color.primary, backgroundColor: color.primary},
    checkIcon: {width: CONV_ICON_SIZE.check, height: CONV_ICON_SIZE.check, tintColor: color.onPrimary},
    more: {width: TOUCH_TARGET, height: TOUCH_TARGET, borderRadius: radius.pill, backgroundColor: color.tagFill},
    pressed: {opacity: PRESSED_OPACITY},
  });
