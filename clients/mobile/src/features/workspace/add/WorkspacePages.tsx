import {memberFor} from '@momo/core/features/workspace/directory';
import {fetchProviderLink} from '@momo/core/features/settings/api';
import {isWorkspaceOperator} from '@momo/core/features/settings/model';
import {classifyScan} from '@momo/core/features/auth/entryInput';
import {DEVICE_LINK_SETTINGS_KEY} from '@momo/core/features/auth/deviceLinkModel';
import {useCameraPermissions} from 'expo-camera';
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {AccessibilityInfo, Linking, StyleSheet, View} from 'react-native';

import {FailureBanner, NoticeBlock} from '../../../design/atoms';
import {CONV_ICON_SIZE, CONV_ICONS} from '../../../design/icons';
import {WORKSPACE_ICON_SIZE, WORKSPACE_ICONS} from '../../../design/icons/workspaceIcons';
import {PickIcon, PickRow} from '../../../design/PickRow';
import {GroupCard} from '../../../design/sheetParts';
import {SHEET, WORKSPACE_PANE} from '../../../design/tokens';
import {useFormatMessage} from '../../../i18n/useFormatMessage';
import {EdgeSwipeBack, useLayerClose} from '../../../nav/EdgeSwipeBack';
import type {WorkspacePage} from '../../../nav/state';
import {useGuardedCachedQuery} from '../../../query/useGuardedCachedQuery';
import {useAccounts} from '../../../session/accounts';
import {useSession} from '../../../session/useSession';
import {TEAM_QUERY_KEY} from '../../aiConnect/AiConnectCard';
import {QrScannerSheet} from '../../deviceLink/QrScannerSheet';
import {InviteMemberPage} from '../../invite/InviteMemberPage';
import {CAMERA_DENIED_LINE_KEY} from '../../onboarding/phoneFlow';
import {useDirectory} from '../../workspace/queries';
import {CreateForm, JoinForm, MadeForm, SignInForm} from './AddForms';
import {AddPage} from './formParts';

// =============================================================================
// 워크스페이스의 장 (#4289, ADR-0227 D8 · 확정 시안 phone-home-3).
//
//   추가          초대로 참여 · QR 찍기 · 이미 계정이 있어요 / 새 워크스페이스 만들기(서버 운영자만)
//   초대로 참여   로그인된 폰에 온 초대 링크도 여기로 바로 온다(ADR-0243 D9)
//   다시 로그인   시트에서 로그인이 끝난 줄을 눌렀을 때
//   멤버 초대     설정과 같은 장(`InviteMemberPage`)
//
// 비밀번호와 초대 코드는 그 걸음의 상태에만 있고 걸음을 떠나면 사라진다. 되면 앱의 화면이 새로 서므로 여기서 어디로 보내지 않는다.
// =============================================================================

type Step =
  | {kind: 'join'; invite?: {serverUrl: string; inviteCode: string}}
  | {kind: 'signIn'}
  | {kind: 'create'}
  | {kind: 'made'; workspaceId: string; name: string};

export function WorkspacePages({page, onBack}: {page: WorkspacePage; onBack: () => void}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const {member, workspaceId} = useSession();
  const {directory} = useDirectory(workspaceId);
  const close = useLayerClose() ?? onBack;
  /** 지금 쓰는 이메일. 같은 서버라 대개 같은 이메일이다. 고칠 수 있다. */
  const email = memberFor(directory, member.id)?.email ?? '';
  const name = memberFor(directory, member.id)?.displayName ?? member.displayName;
  switch (page.kind) {
    case 'invite':
      return (
        <InviteMemberPage workspaceId={workspaceId} member={member} directory={directory} backLabel={formatMessage('auth.navigation.back')} onBack={onBack} />
      );
    case 'join':
      return <JoinForm invite={page} email={email} name={name} onDone={close} onBack={onBack} />;
    case 'signIn':
      return <SignInForm place={page} email={email} onDone={close} onBack={onBack} />;
    case 'add':
      return <AddHome email={email} name={name} operator={isWorkspaceOperator(memberFor(directory, member.id)?.role)} onDone={close} onBack={onBack} />;
  }
}

function AddHome({email, name, operator, onDone, onBack}: {
  email: string;
  name: string;
  /** 소유자나 관리자다. 서버 운영자인지는 서버만 안다. */
  operator: boolean;
  onDone: () => void;
  onBack: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const {canAdd} = useAccounts();
  const [step, setStep] = useState<Step | null>(null);
  const toList = useCallback(() => setStep(null), []);
  // 만들기 줄은 서버가 운영자라고 답한 뒤에만 선다. 이 읽기는 만들기와 같은 문을 지키는 길이라, 읽혔으면 만들 수 있다(`AiConnectTeamSection` 과 같은 판정).
  const instance = useGuardedCachedQuery({queryKey: TEAM_QUERY_KEY, queryFn: fetchProviderLink, retry: false, enabled: operator});
  const canCreate = operator && instance.isSuccess;

  const [scanning, setScanning] = useState(false);
  const [denied, setDenied] = useState(false);
  const [unread, setUnread] = useState<string | null>(null);
  const [, askCamera, getCamera] = useCameraPermissions({get: false, request: false});
  const opening = useRef(false);
  // 카메라는 이 줄을 누른 때에만 묻는다.
  const openScanner = async () => {
    if (opening.current) return;
    opening.current = true;
    setUnread(null);
    try {
      const known = await getCamera();
      const now = known?.granted === true ? known : await askCamera();
      setDenied(!now.granted);
      setScanning(now.granted);
    } finally {
      opening.current = false;
    }
  };
  /** 찍은 QR 하나. 종류는 코어가 가르고, 찍은 주소로는 아무것도 보내지 않는다(ADR-0243 D10). */
  const onScan = (data: string) => {
    setScanning(false);
    const scanned = classifyScan(data);
    if (scanned.kind === 'invite') return setStep({kind: 'join', invite: scanned});
    setUnread(
      formatMessage(
        scanned.kind === 'incomplete'
          ? 'connect.phoneScan.incompleteInvite'
          : // 로그인 QR 로 더하는 문은 아직 없다(`session/accounts.ts`). 생기면 이 갈래에서 잇는다.
            scanned.kind === 'deviceLink'
            ? 'mobile.workspaces.loginQr'
            : // 데스크탑을 로그인시키는 QR 도 아직 폰에 할 일이 없다(로그인 화면의 스캐너와 같다).
              'connect.phoneScan.unknown',
      ),
    );
  };
  const notice = denied ? formatMessage(CAMERA_DENIED_LINE_KEY) : unread;
  useEffect(() => {
    if (notice !== null) AccessibilityInfo.announceForAccessibility(notice);
  }, [notice]);

  return (
    <View style={layout.fill}>
      <AddPage title={formatMessage('workspace.add.title')} onBack={onBack} testID="workspace-add-page">
        <GroupCard inset={CONV_ICON_SIZE.link + WORKSPACE_PANE.rowGap - SHEET.iconGap}>
          <PickRow
            lead={<PickIcon source={CONV_ICONS.link} size={CONV_ICON_SIZE.link} />}
            title={formatMessage('workspace.add.joinTitle')}
            disabled={!canAdd}
            onPress={() => setStep({kind: 'join'})}
            testID="workspace-add-join"
          />
          <PickRow
            lead={<PickIcon source={WORKSPACE_ICONS.scan} size={WORKSPACE_ICON_SIZE.scan} />}
            title={formatMessage('mobile.workspaces.scan')}
            disabled={!canAdd}
            onPress={() => void openScanner()}
            testID="workspace-add-scan"
          />
          <PickRow
            lead={<PickIcon source={WORKSPACE_ICONS.signIn} size={WORKSPACE_ICON_SIZE.signIn} />}
            title={formatMessage('workspace.add.signInTitle')}
            disabled={!canAdd}
            onPress={() => setStep({kind: 'signIn'})}
            testID="workspace-add-sign-in"
          />
        </GroupCard>
        {canCreate ? (
          <GroupCard>
            <PickRow
              lead={<PickIcon source={CONV_ICONS.plus} size={CONV_ICON_SIZE.plus} />}
              title={formatMessage('workspace.add.createTitle')}
              disabled={!canAdd}
              onPress={() => setStep({kind: 'create'})}
              testID="workspace-add-create"
            />
          </GroupCard>
        ) : null}
        {denied ? (
          <FailureBanner
            message={formatMessage(CAMERA_DENIED_LINE_KEY)}
            retryLabel={formatMessage(DEVICE_LINK_SETTINGS_KEY)}
            onRetry={() => void Linking.openSettings()}
            testID="workspace-scan-denied"
          />
        ) : unread === null ? null : (
          <NoticeBlock flush headline={unread} testID="workspace-scan-unread" />
        )}
      </AddPage>
      {step === null ? null : (
        <EdgeSwipeBack accessibilityViewIsModal style={StyleSheet.absoluteFill} onBack={toList} enter="push" enterKey={step.kind} testID="workspace-add-step">
          {step.kind === 'join' ? (
            <JoinForm invite={step.invite} email={email} name={name} onDone={onDone} onBack={toList} />
          ) : step.kind === 'signIn' ? (
            <SignInForm email={email} onDone={onDone} onBack={toList} />
          ) : step.kind === 'create' ? (
            <CreateForm onMade={made => setStep({kind: 'made', ...made})} onBack={toList} />
          ) : (
            <MadeForm made={step} email={email} onDone={onDone} onBack={toList} />
          )}
        </EdgeSwipeBack>
      )}
      {scanning ? (
        <QrScannerSheet
          onClose={() => setScanning(false)}
          onScan={onScan}
          onAddressFallback={() => {
            setScanning(false);
            setStep({kind: 'join'});
          }}
        />
      ) : null}
    </View>
  );
}

const layout = StyleSheet.create({fill: {flex: 1}});
