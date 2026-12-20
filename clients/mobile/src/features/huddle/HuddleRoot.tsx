import React, {useCallback, useMemo, type ReactNode} from 'react';
import {Linking} from 'react-native';
import {channelLabelParts} from '@momo/core/features/workspace/directory';
import {uuidEq} from '@momo/core/lib/api';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useSession} from '../../session/useSession';
import {useChannels, useDirectory} from '../workspace/queries';
import {HuddleCallProvider} from './huddleCallSession';
import {productionHuddleRuntime} from './productionRuntime';

/**
 * 셸의 허들 공급자 — 로그인한 작업공간 하나에 통화 하나(#2768). 채널 이름은 채널 목록에서 푼다(띠 · 통화 화면 · 옮길까요 물음이 읽는다).
 * 런타임은 `productionHuddleRuntime()`(1단계는 `null`)이라 지금 앱에서는 아무것도 그려지지 않는다.
 */
export function HuddleRoot({children}: {children: ReactNode}): React.JSX.Element {
  const {member, workspaceId} = useSession();
  const formatMessage = useFormatMessage();
  const channels = useChannels(workspaceId);
  const {directory} = useDirectory(workspaceId);
  const runtime = useMemo(productionHuddleRuntime, []);
  const channelTitle = useCallback(
    (channelId: string): string => {
      const channel = [...channels.groups.channels, ...channels.groups.dms].find(entry =>
        uuidEq(entry.id, channelId)
      );
      if (channel === undefined) return '';
      const label = channelLabelParts(formatMessage, channel, directory, member.id).text;
      return channel.kind === 'dm' ? label : `# ${label}`;
    },
    [channels.groups, directory, formatMessage, member.id]
  );
  return (
    <HuddleCallProvider workspaceId={workspaceId} runtime={runtime} channelTitle={channelTitle}>
      {children}
    </HuddleCallProvider>
  );
}

/** 「마이크 허용」은 시스템 설정을 연다. */
export function openSystemSettings(): void {
  void Linking.openSettings().catch(() => undefined);
}
