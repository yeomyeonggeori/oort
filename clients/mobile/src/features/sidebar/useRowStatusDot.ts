import {mayActOnLiveness} from '@momo/core/features/agents/liveness';
import {dmPeerStatusDot, type StatusDot as StatusDotModel} from '@momo/core/features/presence/statusDot';
import {memberFor, type Directory} from '@momo/core/features/workspace/directory';

import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';
import {useAgentLiveness} from '../agents/useAgentLiveness';
import type {SidebarRow} from './rows';

/**
 * DM 줄의 상대 상태 점 (#3964). 판정은 core 의 한 함수(`dmPeerStatusDot`)이고 웹 `DmAvatar` 와 같다:
 * 사람은 스스로 정한 자리 비움·방해 금지가 먼저이고 그 밖에는 서버가 명부에 실은 접속 여부(`online`, #4692),
 * 에이전트는 서버의 생존 판정(`useAgentLiveness`: 쿼리 키가 웹과
 * 같고 같은 에이전트를 묻는 다른 표면과 한 요청을 나눠 쓴다). 채널 줄에는 점이 없다. 모르면 점이 없다.
 *
 * 행마다 훅이지만 `SectionList` 가 보이는 줄만 그리므로 쿼리도 보이는 에이전트만큼만 선다. 사람 줄에는
 * 쿼리가 서지 않는다.
 */
export function useRowStatusDot(row: SidebarRow, directory: Directory): StatusDotModel | null {
  const formatMessage = useFormatMessage();
  const {member} = useSession();
  const peer =
    row.kind === 'channel' || row.avatarMemberId === null
      ? null
      : memberFor(directory, row.avatarMemberId);
  const agentId = peer?.kind === 'agent' ? peer.id : null;
  const read = useAgentLiveness(agentId);
  return dmPeerStatusDot({
    formatMessage,
    member: peer,
    liveness: agentId === null ? undefined : read.liveness,
    mayAct: mayActOnLiveness(memberFor(directory, member.id)?.role),
    nowMs: agentId === null ? Date.now() : read.nowMs,
  });
}
