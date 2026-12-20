import type {RosterMember} from '@momo/core/lib/api';
import {idKey} from '@momo/core/features/workspace/directory';
import React from 'react';
import {StyleSheet, View} from 'react-native';

import {CloseCircle} from '../../design/SheetChrome';
import {useStyles} from '../../design/theme';
import {space} from '../../design/tokens';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {personalAgentRows} from '../ai/aiSheetModel';
import {MacAgentNote} from '../onboarding/PhoneFinish';
import {
  PHONE_HOME_MAC_AGENT_CLOSE_KEY,
  PHONE_HOME_MAC_AGENT_DETAIL_KEY,
} from '../onboarding/phoneFlow';
import {closeMacAgentCard, useMacAgentCardClosed} from '../onboarding/phoneOnboardingMarks';

// =============================================================================
// P4 첫 화면의 「내 에이전트 자리」 (ADR-0193 증보 2026-12-10 D27, 시안 온보딩 프로토타입 12-10 P4, #6785).
//
//   됨     내 개인 에이전트가 있다 → 홈 목록의 그 에이전트 줄(에이전트 자리) 아래에 「맥이 켜져 있을 때 답해요」.
//   0개    → 목록 끝(바닥 묶음)에 「에이전트 연결은 맥 앱에서」 카드. 닫을 수 있고, 닫으면 이 기기 · 이 워크스페이스 · 이 사람에게
//          다시 서지 않는다.
//   읽는 중 → 아무것도 세우지 않는다(자리 비움). 카드는 목록 **끝**에 서므로 나중에 서도 위의 줄이 밀리지 않는다.
//   못 읽음 → 카드도 줄도 세우지 않는다. 「없다」로 읽지 않는다(없다고 하면 거짓 안내다).
//
// 「내 개인 에이전트」의 판정은 AI 시트와 같은 한 함수다(`personalAgentRows` — 소유자가 나 · 켜짐 · 은퇴 안 함). 같은 명부
// 쿼리(`useDirectory`)를 쓰므로 요청이 늘지 않는다. 내 맥으로 보내는 길이 이 빌드에 꽂혀 있지 않으면(`myToolsGateOpen`)
// 「답해요」가 참이 아니므로 판정을 「모름」으로 둔다 — AI 시트가 개인 에이전트 구획을 세우지 않는 것과 같은 게이트다.
//
// 폰에서 에이전트를 연결하는 단추 · 로그인 단추는 없다(D27 「안내만」). 카드의 단추는 닫기 하나다.
// =============================================================================

export type MyAgentSpot =
  | {kind: 'reading'}
  | {kind: 'unknown'}
  | {kind: 'none'}
  | {kind: 'some'; ids: ReadonlySet<string>};

/**
 * 판정만 한다. `members`가 `undefined`면 명부가 아직 한 번도 오지 않았다(읽는 중이거나 못 읽음 — `failed`가 가른다).
 * 한 번 온 명부가 다시 읽기에서 실패해도 받아 둔 명부로 판정한다.
 */
export function myAgentSpot(input: {
  gateOpen: boolean;
  members: readonly RosterMember[] | undefined;
  failed: boolean;
  selfId: string;
}): MyAgentSpot {
  if (!input.gateOpen) return {kind: 'unknown'};
  if (input.members === undefined) return input.failed ? {kind: 'unknown'} : {kind: 'reading'};
  const rows = personalAgentRows(input.members, input.selfId);
  if (rows.length === 0) return {kind: 'none'};
  return {kind: 'some', ids: new Set(rows.map(row => idKey(row.id)))};
}

/** 이 홈 줄이 내 개인 에이전트의 자리인가(에이전트 줄이거나 그 에이전트와의 DM 줄). */
export function isMyAgentRow(
  spot: MyAgentSpot,
  row: {isAgent: boolean; avatarMemberId: string | null},
): boolean {
  return (
    spot.kind === 'some' &&
    row.isAgent &&
    row.avatarMemberId !== null &&
    spot.ids.has(idKey(row.avatarMemberId))
  );
}

/** 0개일 때 목록 끝에 서는 카드. 닫은 자리에서는 아무것도 그리지 않는다. */
export function MacAgentHomeCard({
  spot,
  workspaceId,
  memberId,
}: {
  spot: MyAgentSpot;
  workspaceId: string;
  memberId: string;
}): React.JSX.Element | null {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const closed = useMacAgentCardClosed(workspaceId, memberId);
  if (spot.kind !== 'none' || closed) return null;
  return (
    <View style={styles.wrap} testID="home-mac-agent-card">
      <MacAgentNote
        detail={formatMessage(PHONE_HOME_MAC_AGENT_DETAIL_KEY)}
        testID="home-mac-agent"
        trailing={
          // 공용 원형 X(시트 · 페이지의 닫기와 같은 부품). 눌림 영역 44는 부품이 채운다.
          <CloseCircle
            label={formatMessage(PHONE_HOME_MAC_AGENT_CLOSE_KEY)}
            onPress={() => closeMacAgentCard(workspaceId, memberId)}
            testID="home-mac-agent-close"
          />
        }
      />
    </View>
  );
}

const buildStyles = () =>
  StyleSheet.create({
    wrap: {marginTop: space.md},
  });
