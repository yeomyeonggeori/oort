import React, { useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { consentReplyNotes, type consentModel } from '@momo/core/features/aiConsent/model';
import { uuidEq, type Message } from '@momo/core/lib/api';
import { FailureBanner, OutlineButton, PrimaryButton, TextAction } from '../../design/atoms';
import { GroupCard, ListRow } from '../../design/sheetParts';
import { useStyles } from '../../design/theme';
import { ds2Radius, font, line, space, type Palette } from '../../design/tokens';
import { COMETTO_FACE } from '../conversation/Avatar';
import { useConsent } from './ConsentProvider';

type Prompt = NonNullable<ReturnType<typeof consentModel>['join']>;
export interface JoinPreview {
  prompt: Prompt;
  onChoice: (recipients: Prompt['recipients'], allowed: boolean) => void;
}

export function JoinConsent({ prompt, onChoice, disabled }: JoinPreview & { disabled: boolean }) {
  const [checked, setChecked] = useState(prompt.checked);
  return (
    <GroupCard testID="consent-join">
      <ListRow
        title={prompt.title}
        detail={[prompt.line, prompt.router].filter(Boolean).join(' ')}
        disabled={disabled}
        accessory="toggle"
        toggle={{
          value: checked,
          onValueChange(next) {
            setChecked(next);
            onChoice(prompt.recipients, next);
          },
        }}
      />
    </GroupCard>
  );
}

export function ConsentTask({ offline }: { offline: boolean }) {
  const consent = useConsent();
  const styles = useStyles(buildStyles);
  const prompt = consent?.view?.inbox;
  const data = consent?.data;
  if (!consent || !prompt || !data || data.mode === 'missing') return null;
  const answer = (allowed: boolean) => void consent.save(() => consent.actions.inbox(data, allowed));
  const disabled = offline || consent.busy || consent.q.isFetching;
  return (
    <View style={styles.task} testID="consent-task">
      <View style={styles.row}>
        <Image source={COMETTO_FACE} style={styles.face} accessibilityElementsHidden />
        <View style={styles.copy}>
          <Text style={styles.title}>{prompt.title}</Text>
          <Text style={styles.note}>{[prompt.line, prompt.router, prompt.effective].filter(Boolean).join(' ')}</Text>
        </View>
      </View>
      {consent.error && <FailureBanner message={consent.error} />}
      <View style={styles.buttons}>
        <OutlineButton label={prompt.decline} disabled={disabled} onPress={() => answer(false)} />
        <PrimaryButton label={prompt.allow} disabled={disabled} onPress={() => answer(true)} />
      </View>
    </View>
  );
}

export function ConsentNote({ message, isAgent }: { message: Message; isAgent: boolean }) {
  const consent = useConsent();
  const styles = useStyles(buildStyles);
  if (!consent?.view || consent.view.mode === 'off' || consent.view.mode === 'missing') return null;
  if (isAgent) {
    const note = consentReplyNotes(consent.locale, message);
    return (
      note && (
        <Text style={styles.note} testID="consent-omitted">
          {note.lines.join(' ')}
        </Text>
      )
    );
  }
  const label = uuidEq(message.authorMemberId, consent.id) && consent.receipts.get(message.id);
  return label ? (
    <View style={styles.end}>
      <TextAction label={label} onPress={consent.openSettings} testID="consent-receipt" />
    </View>
  ) : null;
}

function buildStyles(color: Palette) {
  return StyleSheet.create({
    task: { padding: space.lg, gap: space.md },
    row: { flexDirection: 'row', alignItems: 'center', gap: space.md },
    buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
    face: { width: 40, height: 40, borderRadius: ds2Radius.badge },
    copy: { flex: 1, gap: space.xs },
    title: { color: color.text, fontSize: font.body, lineHeight: line.body, fontWeight: '600' },
    note: { color: color.textMuted, fontSize: font.label, lineHeight: line.label },
    end: { alignSelf: 'flex-end' },
  });
}
