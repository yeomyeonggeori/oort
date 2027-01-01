import React, { useEffect, useMemo, useState } from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';
import { joinNotice, watchJoinPreview, type JoinChoice } from '@momo/core/features/aiConsent/join';
import { PressSurface } from '../../design/huddleParts';
import { usePalette, useStyles } from '../../design/theme';
import { font, line, space, TOUCH_TARGET, type Palette } from '../../design/tokens';
import { useLocaleService } from '../../i18n/useLocaleService';

export function useJoinConsent(base: string, code: string, disabled: boolean) {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const locale = useLocaleService();
  const invite = useMemo(() => ({ base, code }), [base, code]);
  const [preview, setPreview] = useState<{ invite: typeof invite; choice: JoinChoice }>();
  useEffect(() => watchJoinPreview(invite.base, invite.code, choice => setPreview({ invite, choice })), [invite]);

  // Invalidate the previous answer during render, even if both invites have the same companies.
  if (!preview || preview.invite !== invite) return { panel: null, aiConsents: undefined };
  const { choice } = preview;
  const { title, before, companies, after, labels, aiConsents } = joinNotice(locale, choice);
  const update = (patch: Partial<Pick<JoinChoice, 'allowed' | 'expanded'>>) =>
    setPreview({ invite, choice: { ...choice, ...patch } });
  const panel = (
    <PressSurface accessible={false} disabled={disabled} style={styles.row} testID="consent-join"
      onPress={() => update({ allowed: !choice.allowed })}>
      <View style={styles.copy}>
        <Text accessibilityElementsHidden importantForAccessibility="no" lineBreakStrategyIOS="hangul-word" style={styles.title}>{title}</Text>
        <PressSurface accessibilityRole="button" accessibilityLabel={companies}
          accessibilityState={{ expanded: choice.expanded, disabled }} disabled={disabled}
          hitSlop={LINE_SLOP} onPress={() => update({ expanded: !choice.expanded })}>
          <Text lineBreakStrategyIOS="hangul-word" style={styles.note}>{before}<Text style={styles.link}>{companies}</Text>{after}</Text>
        </PressSurface>
        {choice.expanded && <Text accessibilityLiveRegion="polite" style={styles.names}>{labels}</Text>}
      </View>
      <Switch accessibilityLabel={title} accessibilityHint={before + companies + after}
        accessibilityState={{ checked: choice.allowed, disabled }} disabled={disabled}
        value={choice.allowed} onValueChange={allowed => update({ allowed })}
        trackColor={{ false: palette.textFaint, true: palette.ok }} ios_backgroundColor={palette.textFaint} />
    </PressSurface>
  );
  return { panel, aiConsents };
}

// 한 줄 글이 44까지 눌린다. 아래는 단추까지의 간격만큼만 넓히고 나머지를 위에서 채운다.
const LINE_SLOP = { top: TOUCH_TARGET - line.label - space.lg, bottom: space.lg };

function buildStyles(color: Palette) {
  return StyleSheet.create({
    row: { minHeight: TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: space.md },
    copy: { flex: 1 },
    title: { color: color.text, fontSize: font.body, lineHeight: line.body, fontWeight: '500' },
    note: { color: color.textMuted, fontSize: font.label, lineHeight: line.label },
    link: { color: color.text, textDecorationLine: 'underline' },
    names: { color: color.text, fontSize: font.label, lineHeight: line.label },
  });
}
