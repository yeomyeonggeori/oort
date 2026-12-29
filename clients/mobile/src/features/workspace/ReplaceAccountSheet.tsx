import React, {useEffect, useRef, useState} from 'react';

import {PageSheet} from '../../design/PageSheet';
import {SheetHeader} from '../../design/SheetChrome';
import {CONFIRM_ARM_MS, ConfirmStep, SheetScroll} from '../../design/sheetParts';
import {usePresentAgain} from '../../design/usePresentAgain';
import {useFormatMessage} from '../../i18n/useFormatMessage';
import type {Newcomer} from '../../session/accountMove';
import {useAccounts, type Result} from '../../session/accounts';
import {ignoreDiscard} from '../sidebar/DmLeaveConfirm';
import {accountFailureText, placeName} from './accountCopy';

type Failed = Extract<Result, {ok: false}>;

/**
 * 이미 든 워크스페이스에 다른 멤버로 로그인했다(#4289, ADR-0227 D1). 바꾸면 먼저 든 사람이 쓰던 글이 지워지므로 한 번 묻는다. 로그인 화면에서만 선다.
 *
 * 「바꾸기」 말고 이 시트가 내려가는 길은 모두 「그만두기」 다: 방금 받은 로그인은 서버에서 끝나고 먼저 든 계정은 그대로다.
 */
export function ReplaceAccountSheet({newcomer, onTaken, onClose}: {
  newcomer: Newcomer;
  /** 바뀌었다. 로그인 화면은 이미 내려가 있다. */
  onTaken: () => void;
  /** 이 시트를 걷는다. 바꾸려다 안 됐으면 그 까닭이 온다. */
  onClose: (failed?: Failed) => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const {attempt, onShow} = usePresentAgain();
  const {accounts} = useAccounts();
  // 바꾸는 사이 먼저 든 줄이 먼저 빠진다. 머리의 이름은 선 때의 것이다.
  const [place] = useState(() =>
    placeName(formatMessage, accounts.find(account => account.workspaceId === newcomer.workspaceId) ?? {workspaceName: ''}),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  useEffect(() => () => newcomer.giveUp(), [newcomer]);

  const takeOver = async () => {
    if (started.current) return;
    started.current = true;
    setPending(true);
    setError(null);
    const taken = await newcomer.takeOver();
    if (taken.ok) return onTaken();
    if (taken.reason !== 'busy') return onClose(taken);
    started.current = false;
    setPending(false);
    setError(accountFailureText(formatMessage, taken));
  };

  const headline = formatMessage('mobile.workspaces.replaceAsk', {name: newcomer.name});
  const keep = formatMessage('mobile.workspaces.replaceKeep');
  return (
    <PageSheet
      key={attempt}
      height="fit"
      onClose={() => onClose()}
      onShow={onShow}
      // 바꾸는 동안에는 몸짓으로 닫히지 않는다: 이미 시작한 일이라 그만둘 수 없다.
      dirty={pending}
      onDiscardPrompt={ignoreDiscard}
      accessibilityLabel={headline}
      scrimLabel={keep}
      scrimTestID="workspace-replace-backdrop"
      testID="workspace-replace">
      <SheetHeader title={place} closeLabel={keep} closeDisabled={pending} closeTestID="workspace-replace-close" />
      <SheetScroll>
        <ConfirmStep
          headline={headline}
          detail={formatMessage('mobile.workspaces.replaceDetail')}
          error={error}
          confirmLabel={formatMessage('mobile.workspaces.replaceGo')}
          pendingLabel={formatMessage('mobile.workspaces.replacing')}
          pending={pending}
          confirmArmMs={CONFIRM_ARM_MS}
          cancelLabel={keep}
          cancelDisabled={pending}
          onCancel={() => onClose()}
          onConfirm={() => void takeOver()}
          testID="workspace-replace-step"
          errorTestID="workspace-replace-error"
          cancelTestID="workspace-replace-keep"
          confirmTestID="workspace-replace-go"
        />
      </SheetScroll>
    </PageSheet>
  );
}
