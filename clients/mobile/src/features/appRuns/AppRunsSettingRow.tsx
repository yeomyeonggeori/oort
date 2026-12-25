import React from 'react';

import {ListRow} from '../../design/sheetParts';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import {useWorkspaceIdentity} from '../workspace/queries';
import {APP_RUNS_COUNTED, setAppRunsOn} from './appRuns';
import {useAppRunsOn} from './useAppRuns';

/**
 * 설정 › 정보 › 「앱이 꺼진 횟수 보내기」 (#8174, ADR-0238 D4). 이 기기만의 스위치다. 끄면 세기를 멈추고 안 보낸 것을 지운다.
 * 받지 않는 서버에서는 켤 것이 없어 스위치가 서지 않는다. 세지 않는 판(개발용 빌드)에는 줄이 없다.
 *
 * 여기서 켠 것은 홈의 알림에 답한 것이 아니다. 누구에게 가는지는 그 카드가 말하므로, 답하기 전이면 카드가 다시 선다(증보 1).
 */
export function AppRunsSettingRow({workspaceId}: {workspaceId: string}): React.JSX.Element | null {
  const formatMessage = useFormatMessage();
  const on = useAppRunsOn();
  const {appRunsEnabled} = useWorkspaceIdentity(workspaceId);
  if (!APP_RUNS_COUNTED) return null;
  const title = formatMessage('appRuns.setting.title');
  if (appRunsEnabled === false) {
    return <ListRow title={title} detail={formatMessage('appRuns.setting.notTaken')} testID="settings-app-runs-row" />;
  }
  const detail = formatMessage(on ? 'appRuns.setting.on' : 'appRuns.setting.off');
  return (
    <ListRow
      title={title}
      detail={detail}
      accessibilityLabel={title}
      accessibilityHint={detail}
      accessory="toggle"
      toggle={{value: on, onValueChange: setAppRunsOn}}
      testID="settings-app-runs-row"
    />
  );
}
