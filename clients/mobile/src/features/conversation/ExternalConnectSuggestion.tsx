import React from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {isSurfaceProvided} from '@momo/core/features/capabilities/serverSurfaces';
import {externalAgentEntry} from '@momo/core/features/hostedAgents/entry';
import type {externalConnectSuggestion} from '@momo/core/features/timeline/commandSuggest';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import {takesFinalForm} from '@momo/core/lib/koreanParticle';
import {Sentence} from '../../design/atoms';
import {useStyles} from '../../design/theme';
import {phoneEntry as spec, radius, space, type Palette} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useRegistrationEnabled} from '../hostedAgents/queries';

// =============================================================================
// 코메토 카드 「바깥 에이전트 연결」 — 폰 (입구 덧장 E-5e, ADR-0162 증보 14 EN4).
//
// 웹 `chat/ExternalConnectCard.tsx`의 폰 짝이다. 폰에서는 연결 걸음을 시작하지 않으므로 카드에 누를 것이
// 없고, 어디서 하는지를 말한다(시안 E-5e · 내 요청 카드와 같은 꼴). 데스크탑에서 같은 카드를 열면 「열기」가 있다.
//
// - 부탁한 사람(`for_member_id`)만 카드를 본다. 그 밖의 사람에게는 안내 한 줄, 조작 0.
// - 이 빌드 · 서버가 바깥 연결을 싣지 않으면 누구에게도 서지 않는다: 코메토의 글이 갈 곳을 말한다.
// - 입구 판정이 「데스크탑에서」가 아니면(등록 값 읽는 중 · 게스트 · 등록 꺼짐) 카드를 세우지 않는다.
// - 문장은 메시지의 글이 아니라 사전 키로 다시 만든다(「설정 열기」 카드와 같은 규칙).
// =============================================================================

type Suggestion = NonNullable<ReturnType<typeof externalConnectSuggestion>>;

export function ExternalConnectSuggestion({suggestion, directory, authorMemberId, viewerMemberId}: {
  suggestion: Suggestion;
  directory: Directory;
  /** 제안한 에이전트. 머리는 그 이름으로 짓는다(웹 카드와 같다 — 이름을 바꾼 공간에서도 맞게). */
  authorMemberId: string;
  viewerMemberId: string | undefined;
}): React.JSX.Element | null {
  if (!isSurfaceProvided('hostedAgentPairing')) return null;
  const target = viewerMemberId !== undefined && uuidEq(viewerMemberId, suggestion.forMemberId);
  return target
    ? <TargetCard directory={directory} authorMemberId={authorMemberId} viewerMemberId={viewerMemberId} />
    : <OtherLine suggestion={suggestion} />;
}

function OtherLine({suggestion}: {suggestion: Suggestion}) {
  const t = useFormatMessage();
  const s = useStyles(styles);
  const {name, handle} = suggestion.forMemberName;
  return (
    <View style={[s.wrap, s.oneline]} testID="external-connect-other">
      <Sentence style={s.meta} testID="external-connect-line">
        {t('hostedAgents.entry.otherSuggestion', {member: handle ? `${name}(${handle})` : name})}
      </Sentence>
    </View>
  );
}

function TargetCard({directory, authorMemberId, viewerMemberId}: {
  directory: Directory;
  authorMemberId: string;
  viewerMemberId: string;
}) {
  const t = useFormatMessage();
  const s = useStyles(styles);
  const viewer = memberFor(directory, viewerMemberId) ?? undefined;
  const role = viewer?.kind === 'human' && viewer.status === 'active' ? viewer.role : undefined;
  const registrationEnabled = useRegistrationEnabled(role && role !== 'guest' ? viewer : undefined);
  // 폰의 판정은 시작 채널과 상관없이 「데스크탑에서」다(걸음의 다음 자리는 데스크탑이 정한다).
  const entry = externalAgentEntry({device: 'phone', start: {source: 'card', channelId: null}, role, registrationEnabled});
  if (entry.kind !== 'desktopRequired') return null;
  const author = memberFor(directory, authorMemberId);
  const agentName = author === null ? '' : author.displayName.trim() === '' ? `@${author.handle}` : author.displayName;
  return (
    <View style={[s.wrap, s.card]} testID="external-connect-card">
      <Text style={s.meta}>
        {t('timeline.commandSuggest.head', {name: agentName, josa: takesFinalForm(agentName) ? 'final' : 'other'})}
      </Text>
      <View style={s.block}>
        <Text style={s.title} accessibilityRole="header">{t('hostedAgents.entry.channelTitle')}</Text>
        <Sentence style={s.meta}>{t('hostedAgents.entry.cardDetail')}</Sentence>
      </View>
      <Sentence style={s.reason} testID="external-connect-reason">{t(entry.reasonKey)}</Sentence>
    </View>
  );
}

const styles = (p: Palette) => StyleSheet.create({
  wrap: {marginTop: space.sm},
  card: {gap: spec.gap, padding: space.md, borderRadius: radius.card, backgroundColor: p.surface,
    borderWidth: StyleSheet.hairlineWidth, borderColor: p.border},
  block: {gap: space.xs},
  title: {...spec.label, color: p.text, fontWeight: '600'},
  meta: {...spec.meta, color: p.textMuted},
  reason: {...spec.meta, color: p.text},
  // 「설정 열기」 카드의 남에게 보이는 한 줄과 같은 회색 칸이다(값은 디자인 표의 이름).
  oneline: {backgroundColor: p.sheet, borderRadius: radius.badge, paddingVertical: space.sm, paddingHorizontal: spec.gap},
});
