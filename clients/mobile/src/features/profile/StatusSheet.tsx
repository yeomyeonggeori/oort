import {
  CUSTOM_STATUS_CLEAR_LABEL_KEY,
  CUSTOM_STATUS_DIALOG_TITLE_KEY,
  CUSTOM_STATUS_EXPIRY_LABEL_KEY,
  CUSTOM_STATUS_PRESETS,
  CUSTOM_STATUS_SAVE_LABEL_KEY,
  CUSTOM_STATUS_SAVING_LABEL_KEY,
  CUSTOM_STATUS_TEXT_LABEL_KEY,
  CUSTOM_STATUS_TEXT_MAX,
  CUSTOM_STATUS_TEXT_PLACEHOLDER_KEY,
  STATUS_EXPIRY_OPTIONS,
  clearCustomStatusWrite,
  customStatusClearFailureKey,
  customStatusDraftWrite,
  customStatusFailureKey,
  statusExpiryShortLabel,
  type PhoneStatusExpiryChoice,
} from '@momo/core/features/presence/customStatus';
import type {PresenceStatus, RosterMember} from '@momo/core/lib/api';
import React, {useState} from 'react';
import {
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import {ROW_GLYPH_MAX_SCALE} from '../../design/atoms';
import {PageSheet, SheetCrossfade, usePageSheetClose} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {
  ChoiceRow,
  GroupCard,
  ListRow,
  SheetScroll,
} from '../../design/sheetParts';
import {
  useKeyboardAppearance,
  usePalette,
  useStyles,
} from '../../design/theme';
import {
  font,
  radius,
  SHEET,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../../design/tokens';
import {useSetPresence} from './selfStatus';
import {SettingsNote} from './settingsRows';
import {initialExpiry, statusDraftVerdict, statusSeed} from './statusDraft';
import { EmojiPicker } from '../emoji/EmojiPicker';
import { emojiHaptic } from '../emoji/haptics';
import {useEmojiTriggerFocus} from '../emoji/useEmojiTriggerFocus';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {LocaleService} from '@momo/core/i18n';
// =============================================================================
// 「상태 설정」 바텀시트 — 이모지 + 한 문장 + 지우는 때 (#4457, ADR-0176; 옛 `StatusPage` 의 자리).
//
// 설정 페이지 **위의** 시트다(`phone-sheets.md` §1 규칙 3: 페이지 안의 한 항목을 고치는 일은 시트가
// 맡는다. 편집 시트는 왼쪽 ✓ 를 갖고 입력 전에는 회색이다). Buzz 「Set a status」 시트의 모양:
//
//   머리   [✓] 상태 설정 [X]       ✓ = 확정(바뀐 것이 있을 때만 눌린다 — `statusDraft.ts`)
//   입력   상태 입력 알약          앞 이모지 + 글 한 줄
//   기간   「만료」 행 한 줄       값 + 펼침 ⌄ → 누르면 그 자리에서 고른다(시트 위 시트 없음)
//   빠른 상태   이모지 + 이름 목록   누르면 이모지와 글을 채운다(저장은 ✓)
//
// 행 이름은 코어의 낱말(`formatMessage(CUSTOM_STATUS_EXPIRY_LABEL_KEY)`, 웹 `SetStatusDialog` 와 같다)이다. 「지우기」는 이 시트에서 파괴 행
// (「상태 지우기」, 위험색) 하나만의 이름이다 — 중립 선택기가 같은 동사를 입으면 위계(`phone-sheets.md` §3)가 흐려지고
// 접힌 행이 「지우기 … 지우지 않음」으로 같은 동사를 두 번 말한다(design-review #4457 r1 H2).
//
// 두 카드 모두 **앞 칸이 없다**(`phone-sheets.md` §4: 한 표면의 카드는 모두 앞 칸을 갖거나 모두 갖지 않는다). 빠른 상태의
// 이모지는 이름 앞에 글자로 붙는다 — 따로 앞 칸을 주면 「기간」 카드와 제목 시작이 37pt 어긋난다(r1 H1).
//
// 쓰는 길은 옛 장과 **그대로**다 — 웹 `SetStatusDialog` 와 같은 `PUT /presence`, 같은 코어 낱말·
// 프리셋·상한·저장 규칙(`customStatusDraftWrite`). 서버 계약을 더하지 않는다.
//
// ## 전체 이모지 피커 (#4322)
// 앞 이모지를 누르면 같은 PageSheet 가 큰 단 피커로 전환된다. Modal 을 겹치지 않고,
// 고르거나 닫으면 쓰던 글·만료·실패 상태를 보존한 편집기로 돌아온다.
//
// ## 「시각 고르기」가 없다
//
// 날짜·시각 입력은 새 의존(datetimepicker) 없이는 폰에서 쓸 만하게 만들 수 없다. 대신 저장된 만료가
// 있으면 「지금대로」를 첫 선택지로 둔다 — 글만 고친 사람의 만료가 저장 한 번에 사라지지 않게.
//
// ## 높이는 내용 맞춤(`fit`)이다
//
// Buzz 의 이 시트는 내용만큼 서서 뒤의 설정 페이지가 위쪽에 남는다 — 큰 단(위 58 에서 바닥까지)으로 세우면 뒤가
// 거의 가려진다. 1단계는 큰 단을 골랐는데, 그때는 fit·medium 에 키보드 올림이 없어서였다. #4318 이 그것을 넣었다:
// 키보드가 올라오면 시트의 바닥이 키보드 윗면에 앉고 높이가 「키보드 위 ~ 큰 단의 위 끝」 안으로 줄며, 이 시트의
// 입력이 위쪽(머리 바로 아래)에 있어 가려지지 않는다. 내용이 85% 를 넘거나(SE·큰 글씨) 키보드 때문에 줄면 몸이
// 안에서 스크롤하고 머리의 X 와 ✓ 는 고정이다(`phone-sheets.md` §2).
// =============================================================================

const PHONE_EXPIRY: readonly Exclude<PhoneStatusExpiryChoice, 'keep'>[] = [
  'none',
  '30m',
  '1h',
  'today',
];

function expiryLabel(
  formatMessage: LocaleService['formatMessage'],
  id: Exclude<PhoneStatusExpiryChoice, 'keep'>,
): string {
  const found = STATUS_EXPIRY_OPTIONS.find(option => option.id === id);
  return found === undefined ? id : formatMessage(found.labelKey);
}

export function StatusSheet({
  workspaceId,
  selfId,
  self,
  onClose,
}: {
  workspaceId: string;
  selfId: string;
  self: RosterMember | undefined;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const [pickerOpen, setPickerOpen] = useState(false);
  return (
    <PageSheet
      height={pickerOpen ? 'large' : 'fit'}
      onClose={onClose}
      onNavigateBack={pickerOpen ? () => setPickerOpen(false) : undefined}
      accessibilityLabel={
        pickerOpen ? '이모지 고르기' : formatMessage(CUSTOM_STATUS_DIALOG_TITLE_KEY)
      }
      testID="status-sheet"
      scrimTestID="status-sheet-scrim"
      scrimLabel={formatMessage('presence.statusDialog.closeLabel')}
    >
      <StatusSheetBody
        workspaceId={workspaceId}
        selfId={selfId}
        self={self}
        onClose={onClose}
        pickerOpen={pickerOpen}
        setPickerOpen={setPickerOpen}
      />
    </PageSheet>
  );
}

function StatusSheetBody({
  pickerOpen,
  setPickerOpen,
  workspaceId,
  selfId,
  self,
  onClose,
}: {
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
  workspaceId: string;
  selfId: string;
  self: RosterMember | undefined;
  onClose: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  // 저장이 끝나면 스크림·끌기와 같이 미끄러져 나간다.
  const slideClose = usePageSheetClose() ?? onClose;
  const emojiTrigger = useEmojiTriggerFocus(pickerOpen);
  const write = useSetPresence(workspaceId, selfId);
  const declared: PresenceStatus = self?.presenceStatus ?? 'auto';
  // 씨앗은 여는 순간 한 번 — 명부가 다시 읽혀도 쓰던 글을 덮지 않는다.
  const [openedAtMs] = useState(() => Date.now());
  const [seed] = useState(() => statusSeed(self, openedAtMs));
  const [emoji, setEmoji] = useState(seed.emoji);
  const [text, setText] = useState(seed.text);
  const [expiry, setExpiry] = useState<PhoneStatusExpiryChoice>(() =>
    initialExpiry(seed),
  );
  const [expiryOpen, setExpiryOpen] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const verdict = statusDraftVerdict(seed, {emoji, text, expiry});

  const commit = (next: Parameters<typeof write.mutate>[0], fail: string) => {
    if (write.isPending) return;
    setFailure(null);
    write.mutate(next, {
      onSuccess: slideClose,
      onError: () => setFailure(fail),
    });
  };
  const save = () => {
    if (!verdict.canSave) return;
    commit(
      customStatusDraftWrite({emoji, text, expiry}, declared, Date.now()),
      formatMessage(customStatusFailureKey()),
    );
  };
  const clear = () =>
    commit(clearCustomStatusWrite(declared), formatMessage(customStatusClearFailureKey()));

  const choices: PhoneStatusExpiryChoice[] =
    seed.storedExpiry !== undefined
      ? ['keep', ...PHONE_EXPIRY]
      : [...PHONE_EXPIRY];
  const choiceLabel = (id: PhoneStatusExpiryChoice): string =>
    id === 'keep' && seed.storedExpiry !== undefined
      ? `지금대로 · ${statusExpiryShortLabel(formatMessage, seed.storedExpiry, openedAtMs)}`
      : expiryLabel(formatMessage, id as Exclude<PhoneStatusExpiryChoice, 'keep'>);
  const expiryValue = choiceLabel(expiry);

  return (
    <SheetCrossfade viewKey={pickerOpen ? 'picker' : 'editor'}>
      {pickerOpen ? (
        <EmojiPicker
          onClose={() => setPickerOpen(false)}
          onSelect={glyph => {
            emojiHaptic('reactionCandidateChanged');
            setEmoji(glyph);
            setPickerOpen(false);
          }}
        />
      ) : (
        <>
          <SheetHeader
            title={formatMessage(CUSTOM_STATUS_DIALOG_TITLE_KEY)}
            closeLabel={formatMessage('presence.statusDialog.closeLabel')}
            closeTestID="status-sheet-close"
            titleTestID="status-sheet-title"
            confirm={{
              label: write.isPending
                ? formatMessage(CUSTOM_STATUS_SAVING_LABEL_KEY)
                : formatMessage(CUSTOM_STATUS_SAVE_LABEL_KEY),
              onPress: save,
              disabled: !verdict.canSave || write.isPending,
              testID: 'status-save',
            }}
          />
          <SheetScroll testID="status-sheet-scroll">
            <StatusInputPill
              emoji={emoji}
              emojiTrigger={emojiTrigger}
              text={text}
              onOpenEmoji={() => {
                Keyboard.dismiss();
                setPickerOpen(true);
              }}
              onTextChange={setText}
            />

            {emoji ? (
              <ListRow
                title="이모지 빼기"
                onPress={() => setEmoji('')}
                testID="status-emoji-clear"
              />
            ) : null}

            <GroupCard label="기간" testID="status-expiry-card">
              <ListRow
                title={formatMessage(CUSTOM_STATUS_EXPIRY_LABEL_KEY)}
                value={expiryValue}
                accessory="expand"
                expanded={expiryOpen}
                onPress={() => setExpiryOpen(open => !open)}
                accessibilityLabel={formatMessage('presence.statusDialog.expiryRow', {
                  label: formatMessage(CUSTOM_STATUS_EXPIRY_LABEL_KEY),
                  value: expiryValue,
                })}
                accessibilityHint="상태가 사라질 때를 고릅니다."
                testID="status-expiry-row"
              />
              {expiryOpen
                ? choices.map(id => (
                    <ChoiceRow
                      key={id}
                      title={choiceLabel(id)}
                      selected={id === expiry}
                      onPress={() => {
                        setExpiry(id);
                        setExpiryOpen(false);
                      }}
                      testID={`status-expiry-${id}`}
                    />
                  ))
                : null}
            </GroupCard>

            <GroupCard label="빠른 상태" testID="status-presets-card">
              {CUSTOM_STATUS_PRESETS.map(preset => {
                const presetLabel = formatMessage(preset.labelKey);
                return (
                <ListRow
                  key={preset.id}
                  // 이모지는 글자로 이름 앞에 붙는다(앞 칸 없음). 낭독에는 이름만 읽힌다(`accessibilityLabel`).
                  title={`${preset.emoji}  ${presetLabel}`}
                  onPress={() => {
                    setEmoji(preset.emoji);
                    setText(presetLabel);
                  }}
                  accessibilityLabel={presetLabel}
                  accessibilityHint="상태 글을 이것으로 채웁니다."
                  testID={`status-preset-${preset.id}`}
                />
                );
              })}
            </GroupCard>

            {seed.hasVisible ? (
              <GroupCard testID="status-clear-card">
                <ListRow
                  title={formatMessage(CUSTOM_STATUS_CLEAR_LABEL_KEY)}
                  tone="danger"
                  disabled={write.isPending}
                  onPress={clear}
                  testID="status-clear"
                />
              </GroupCard>
            ) : null}

            {failure ? (
              <SettingsNote tone="danger" testID="status-failure">
                {failure}
              </SettingsNote>
            ) : null}
          </SheetScroll>
        </>
      )}
    </SheetCrossfade>
  );
}

/**
 * 상태 입력 알약: 앞 이모지 칸 + 글 한 줄. `design/sheetParts.tsx` 의 `InputPill` 은 앞 자리가 아이콘
 * 하나뿐이라(입력을 둘 수 없다) 같은 윤곽을 이 시트에서 얇게 다시 짠다 — 외곽선은 `textFaint`(3:1,
 * ADR-0189 D6 이 값을 받는 그릇에만 남긴 선), 높이는 `SHEET.pillMinHeight`. `InputPill` 에 앞 자리
 * (`leading`)가 생기면(후속 — `phone-sheets.md` §4 얇은 부품 표) 이 함수는 지워진다.
 */
function StatusInputPill({
  emojiTrigger,
  emoji,
  text,
  onOpenEmoji,
  onTextChange,
}: {
  emojiTrigger: React.RefObject<View | null>;
  emoji: string;
  text: string;
  onOpenEmoji: () => void;
  onTextChange: (next: string) => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  // 키보드 모양은 앱의 스킴이 정한다(#4526) — 시스템이 라이트인데 앱이 다크이면 어두운 시트에 밝은 키보드가 선다.
  const keyboardAppearance = useKeyboardAppearance();
  return (
    <View style={styles.pill} testID="status-input-pill">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="상태 이모지 고르기"
        ref={emojiTrigger}
        accessibilityValue={{ text: emoji || '선택 안 함' }}
        onPress={onOpenEmoji}
        style={styles.emojiInput}
        testID="status-emoji-input"
      >
        <Text
          testID="status-emoji-glyph"
          style={[styles.emojiGlyph, !emoji && { color: palette.icon }]}
          maxFontSizeMultiplier={ROW_GLYPH_MAX_SCALE}
        >
          {emoji || '＋'}
        </Text>
      </Pressable>
      <TextInput
        value={text}
        onChangeText={onTextChange}
        placeholder={formatMessage(CUSTOM_STATUS_TEXT_PLACEHOLDER_KEY)}
        placeholderTextColor={palette.textMuted}
        accessibilityLabel={formatMessage(CUSTOM_STATUS_TEXT_LABEL_KEY)}
        maxLength={CUSTOM_STATUS_TEXT_MAX}
        returnKeyType="done"
        keyboardAppearance={keyboardAppearance}
        style={styles.textInput}
        testID="status-text-input"
      />
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    // 왼쪽 여백을 이모지 칸이 눌림 폭(44)으로 가져간다 — 칸 가운데의 글리프는 예전 자리(왼쪽 끝에서 약 19)에 그대로 선다.
    pill: {
      minHeight: SHEET.pillMinHeight,
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      paddingLeft: space.sm,
      paddingRight: space.lg,
      borderRadius: radius.pill,
      borderWidth: 1,
      borderColor: color.textFaint,
    },
    // 이모지를 직접 넣는 유일한 길이다 — 눌림 영역이 글리프 크기(약 30×21)가 아니라 44×44 이상이다(r1 M1). 알약 높이(44)는
    // 테두리까지 센 바깥 높이라 안쪽이 42 가 되므로 칸이 `minHeight` 를 직접 들어 알약이 테두리만큼(2pt) 자란다.
    emojiInput: {
      alignSelf: 'stretch',
      minWidth: TOUCH_TARGET,
      minHeight: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
    },
    emojiGlyph: { fontSize: font.heading, color: color.text },
    textInput: {
      flex: 1,
      paddingVertical: space.sm,
      fontSize: font.body,
      color: color.text,
    },
  });
