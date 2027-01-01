import {signInFailureCopy} from '@momo/core/features/auth/connectModel';
import {classifyEntry, serverLabel} from '@momo/core/features/auth/entryInput';
import {failureMessageText} from '@momo/core/features/auth/failureMessage';
import {resolveServerBaseUrl} from '@momo/core/features/settings/api';
import {isOperatorDenied, isSlugConflict, slugError, workspaceNameError} from '@momo/core/features/settings/model';
import {ApiError} from '@momo/core/lib/api';
import {ClipboardPasteButton, isPasteButtonAvailable, type AcceptedContentType} from 'expo-clipboard';
import React, {useEffect, useRef, useState} from 'react';
import {Image, StyleSheet, Text, useWindowDimensions, View} from 'react-native';

import {Sentence, STACK_PILL_SCALE} from '../../../design/atoms';
import {FormClear, FormLine, FormRow, FormRowTold} from '../../../design/FormRow';
import {CONV_ICON_SIZE, CONV_ICONS} from '../../../design/icons';
import {WORKSPACE_ICON_SIZE, WORKSPACE_ICONS} from '../../../design/icons/workspaceIcons';
import {GroupCard} from '../../../design/sheetParts';
import {usePalette, useStyles} from '../../../design/theme';
import {BUTTON, font, line, SHEET, space, TOUCH_TARGET, WORKSPACE_PANE, type Palette} from '../../../design/tokens';
import {useFormatMessage} from '../../../i18n/useFormatMessage';
import {haptics} from '../../../lib/haptics';
import {createWorkspace, sameServer, useAccounts, type AccountFailure, type AddedAccount, type Result} from '../../../session/accounts';
import {useJoinConsent} from '../../aiConsent/useJoinConsent';
import {useOnline} from '../../inbox/useOnline';
import {WorkspaceLogoSlot} from '../../home/WorkspaceLogoSlot';
import {ENTRY_CLAIM_UNSUPPORTED_KEY} from '../../onboarding/phoneFlow';
import {accountFailureText, joinBesideCopy} from '../accountCopy';
import {AddPage, credentialRows, Submit} from './formParts';

type Failed = {readonly ok: false; readonly reason: AccountFailure; readonly cause?: unknown};

/** 한 번에 하나만 보내고, 안 된 까닭을 들고 있다. 되면 이 화면은 내려가거나(`onDone`) 앱째로 새로 선다. */
function useSend(say: (failed: Failed) => string): {
  busy: boolean;
  failure: string | null;
  clear: () => void;
  send: <T>(work: () => Promise<Result<T>>, done: (value: T) => void, refused?: (failed: Failed) => void) => Promise<void>;
} {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const out = useRef(false);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  return {
    busy,
    failure,
    clear: () => setFailure(null),
    send: async (work, done, refused) => {
      if (out.current) return;
      out.current = true;
      setBusy(true);
      setFailure(null);
      const result = await work();
      out.current = false;
      if (!here.current) return;
      setBusy(false);
      if (result.ok) return done(result.value);
      haptics.error();
      setFailure(say(result));
      refused?.(result);
    },
  };
}

/** 지금 쓰는 이메일로 채워 둔다. 명부가 늦게 와도 채워지고, 사람이 고치면 그 글이 이긴다. */
function useEmail(known: string): {email: string; setEmail: (next: string) => void} {
  const [typed, setEmail] = useState<string | null>(null);
  return {email: typed ?? known, setEmail};
}

/** 비밀번호가 틀렸다는 답이면 칸을 비운다. 다시 적는 것 말고 할 일이 없다. */
const wrongPassword = (failed: Failed): boolean => failed.cause instanceof ApiError && failed.cause.status === 401;

// ---- 초대로 참여 ----------------------------------------------------------------------

const PASTED: AcceptedContentType[] = ['plain-text', 'url'];
/** 한 번에 이만큼 넘게 늘면 친 것이 아니라 붙여 넣은 것이다. 친 글은 자판의 「이동」 에서 읽는다: 코드를 치는 도중에 넘어가지 않게. */
const PASTE_LEAP = 4;

export function JoinForm({invite: given, email: known, name, onDone, onBack}: {
  /** 링크나 QR 로 이미 온 초대. */
  invite?: {serverUrl: string; inviteCode: string};
  email: string;
  /** 지금 보고 있는 계정에서 쓰는 이름. 새 워크스페이스에서도 이 이름으로 시작한다: 이메일에서 짓지 않는다. */
  name: string;
  onDone: () => void;
  onBack: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const palette = usePalette();
  const {fontScale} = useWindowDimensions();
  const formatMessage = useFormatMessage();
  const {accounts, addByInvite} = useAccounts();
  const [invite, setInvite] = useState(given ?? null);
  const [text, setText] = useState('');
  const [unread, setUnread] = useState<string | null>(null);
  const {email, setEmail} = useEmail(known);
  const [password, setPassword] = useState('');
  const passwordRef = useRef<{focus: () => void} | null>(null);
  const sending = useSend(failed => accountFailureText(formatMessage, failed, joinBesideCopy));

  const read = (raw: string, pasted: boolean) => {
    setText(raw);
    setUnread(null);
    if (!pasted) return;
    const entry = classifyEntry(raw);
    if (entry.kind === 'empty') return;
    if (entry.kind === 'invite') return setInvite({serverUrl: entry.serverUrl, inviteCode: entry.inviteCode});
    setUnread(
      entry.kind === 'claim'
        ? formatMessage(ENTRY_CLAIM_UNSUPPORTED_KEY)
        : entry.kind === 'invalid'
          ? failureMessageText(formatMessage, entry.message)
          : formatMessage(sameServer(entry.base) ? 'mobile.workspaces.needInvite' : 'mobile.workspaces.otherServer'),
    );
  };
  const wipe = () => {
    setInvite(null);
    setText('');
    setPassword('');
    sending.clear();
  };
  const elsewhere = invite !== null && !sameServer(invite.serverUrl);
  const online = useOnline();
  const joinConsent = useJoinConsent(resolveServerBaseUrl(), online && invite && !elsewhere ? invite.inviteCode : '', sending.busy);
  const ready = invite !== null && !elsewhere && email.trim() !== '' && password !== '';
  const submit = () => {
    if (!ready) return;
    void sending.send<AddedAccount>(
      () => addByInvite({code: invite.inviteCode, aiConsents: joinConsent.aiConsents, email: email.trim(), password, displayName: name, server: invite.serverUrl === '' ? undefined : invite.serverUrl}),
      onDone,
    );
  };
  const problem = elsewhere ? formatMessage('mobile.workspaces.otherServer') : unread;

  return (
    <AddPage title={formatMessage('workspace.add.joinTitle')} onBack={onBack} busy={sending.busy} testID="workspace-join">
      <GroupCard>
        <View style={styles.paste}>
          <Text accessibilityElementsHidden={invite === null} style={styles.pasteLabel}>{formatMessage('workspace.add.joinField')}</Text>
          {invite === null ? (
            <View style={styles.pasteRow}>
              <FormLine
                value={text}
                onChangeText={next => read(next, next.length - text.length > PASTE_LEAP)}
                onSubmitEditing={() => read(text, true)}
                keyboardType="url"
                returnKeyType="go"
                accessibilityLabel={formatMessage('workspace.add.joinField')}
                testID="workspace-invite-input"
              />
              {/* 시스템의 붙여 넣기 단추다: 누를 때만 읽고, 허락을 묻는 창이 서지 않는다. */}
              {text === '' && isPasteButtonAvailable ? (
                <ClipboardPasteButton
                  acceptedContentTypes={PASTED}
                  // 큰 글자에서는 그림만 둔다: 자리가 모자라면 iOS 는 단추를 줄이지 않고 빈 상자로 그린다.
                  displayMode={fontScale >= STACK_PILL_SCALE ? 'iconOnly' : 'iconAndLabel'}
                  cornerStyle="capsule"
                  backgroundColor={palette.surfaceMuted}
                  foregroundColor={palette.text}
                  style={{width: WORKSPACE_PANE.paste * Math.max(1, Math.min(fontScale, STACK_PILL_SCALE)), height: BUTTON.smallHeight * Math.max(1, fontScale)}}
                  onPress={data => {
                    if (data.type === 'text') read(data.text, true);
                  }}
                  testID="workspace-invite-paste"
                />
              ) : null}
            </View>
          ) : (
            <View style={styles.pasteRow}>
              <Image accessibilityElementsHidden source={CONV_ICONS.link} style={styles.link} />
              {/* 줄이지 않고 접는다: 긴 주소의 뒤가 잘리면 어느 서버인지 알 수 없다. */}
              <Text style={styles.server} testID="workspace-invite-server">
                {formatMessage('mobile.workspaces.inviteTo', {server: serverLabel(invite.serverUrl || resolveServerBaseUrl())})}
              </Text>
              <FormClear
                icon={WORKSPACE_ICONS.clear}
                size={WORKSPACE_ICON_SIZE.clear}
                label={formatMessage('mobile.workspaces.clearInvite')}
                disabled={sending.busy}
                onPress={wipe}
                testID="workspace-invite-clear"
              />
            </View>
          )}
        </View>
      </GroupCard>
      {problem === null ? null : (
        <Sentence accessibilityRole="alert" style={styles.problem} testID="workspace-invite-problem">{problem}</Sentence>
      )}
      {elsewhere && accounts.length > 1 ? (
        <Sentence style={styles.problem} testID="workspace-invite-next">{formatMessage('mobile.inviteLink.nextAll')}</Sentence>
      ) : null}
      {invite === null || elsewhere ? null : (
        <>
          <GroupCard>
            {credentialRows({
              mode: 'join',
              email,
              onEmail: setEmail,
              password,
              onPassword: setPassword,
              onSubmit: submit,
              passwordRef,
              busy: sending.busy,
              labels: {email: formatMessage('auth.field.email'), password: formatMessage('auth.field.password')},
            })}
          </GroupCard>
          <Sentence style={styles.rule}>{formatMessage('auth.join.passwordHint')}</Sentence>
          {joinConsent.panel && <GroupCard><View style={styles.consent}>{joinConsent.panel}</View></GroupCard>}
          <Submit
            failure={sending.failure}
            label={formatMessage('workspace.add.joinSubmit')}
            busyLabel={formatMessage('connect.phoneJoin.joining')}
            busy={sending.busy}
            ready={ready}
            onPress={submit}
            testID="workspace-join-submit"
          />
        </>
      )}
    </AddPage>
  );
}

// ---- 이미 계정이 있어요 · 다시 로그인 ----------------------------------------------------

export function SignInForm({place, email: known, onDone, onBack}: {
  /** 다시 들어갈 곳. 없으면 영문 이름부터 적는다. */
  place?: {workspaceId: string; name: string; slug: string | null};
  email: string;
  onDone: () => void;
  onBack: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const {addByLogin} = useAccounts();
  const [slug, setSlug] = useState('');
  const {email, setEmail} = useEmail(known);
  const [password, setPassword] = useState('');
  const passwordRef = useRef<{focus: () => void} | null>(null);
  const sending = useSend(failed => accountFailureText(formatMessage, failed, signInFailureCopy));
  const name = place?.name.trim() ?? '';
  // 비워 보내면 서버의 기본 워크스페이스로 간다. 어디인지 모른 채 들어가지 않게 막는다.
  const workspace = place?.workspaceId ?? slug.trim();
  const ready = workspace !== '' && email.trim() !== '' && password !== '';
  const submit = () => {
    if (!ready) return;
    void sending.send<AddedAccount>(
      () => addByLogin({workspace, email: email.trim(), password}),
      onDone,
      failed => {
        if (wrongPassword(failed)) setPassword('');
      },
    );
  };
  return (
    <AddPage
      title={name === '' ? formatMessage('workspace.add.signInTitle') : formatMessage('workspace.add.enterTitle', {name})}
      onBack={onBack}
      busy={sending.busy}
      testID="workspace-sign-in">
      <GroupCard>
        {place === undefined ? (
          <FormRow
            // 웹 `AddWorkspaceDialog` 의 같은 화면(`sign-in`)과 같은 말이다(#4289).
            label={formatMessage('auth.signIn.workspaceId')}
            placeholder={formatMessage('workspace.add.signInExample')}
            value={slug}
            onChangeText={setSlug}
            keyboardType="ascii-capable"
            returnKeyType="next"
            editable={!sending.busy}
            testID="workspace-slug"
          />
        ) : (
          <FormRowTold
            label={formatMessage(place.slug === null ? 'workspace.menu.fallbackTitle' : 'workspace.add.slugLabel')}
            value={place.slug ?? (name || place.workspaceId)}
            testID="workspace-place"
          />
        )}
        {credentialRows({
          mode: 'signIn',
          email,
          onEmail: setEmail,
          password,
          onPassword: setPassword,
          onSubmit: submit,
          passwordRef,
          busy: sending.busy,
          labels: {email: formatMessage('auth.field.email'), password: formatMessage('auth.field.password')},
        })}
      </GroupCard>
      <Submit
        failure={sending.failure}
        label={formatMessage('auth.signIn.submit')}
        busyLabel={formatMessage('connect.phoneSignIn.signingIn')}
        busy={sending.busy}
        ready={ready}
        onPress={submit}
        testID="workspace-sign-in-submit"
      />
    </AddPage>
  );
}

// ---- 새 워크스페이스 만들기 ----------------------------------------------------------------

export function CreateForm({onMade, onBack}: {
  onMade: (made: {workspaceId: string; name: string}) => void;
  onBack: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const slugRef = useRef<{focus: () => void} | null>(null);
  const sending = useSend(failed => {
    if (isSlugConflict(failed.cause)) return formatMessage('mobile.workspaces.slugTaken');
    if (isOperatorDenied(failed.cause)) return formatMessage('workspace.create.operatorOnly');
    return accountFailureText(formatMessage, failed);
  });
  const badSlug = slug !== '' && slugError(slug) !== null;
  const ready = workspaceNameError(name) === null && slugError(slug) === null;
  const submit = () => {
    if (ready) void sending.send(() => createWorkspace({name, slug}), onMade);
  };
  return (
    <AddPage title={formatMessage('workspace.add.createTitle')} onBack={onBack} busy={sending.busy} testID="workspace-create">
      <GroupCard>
        <FormRow
          label={formatMessage('workspace.create.nameLabel')}
          value={name}
          onChangeText={setName}
          autoCapitalize="sentences"
          returnKeyType="next"
          submitBehavior="submit"
          onSubmitEditing={() => slugRef.current?.focus()}
          editable={!sending.busy}
          testID="workspace-name"
        />
        <FormRow
          ref={slugRef}
          label={formatMessage('workspace.add.slugLabel')}
          value={slug}
          onChangeText={setSlug}
          keyboardType="ascii-capable"
          accessibilityHint={formatMessage('mobile.workspaces.slugRule')}
          returnKeyType="go"
          onSubmitEditing={submit}
          editable={!sending.busy}
          testID="workspace-slug"
        />
      </GroupCard>
      <Sentence style={[styles.rule, badSlug && styles.ruleBroken]} testID="workspace-slug-rule">
        {formatMessage('mobile.workspaces.slugRule')}
      </Sentence>
      <Submit
        failure={sending.failure}
        label={formatMessage('workspace.create.submit')}
        busyLabel={formatMessage('common.state.creating')}
        busy={sending.busy}
        ready={ready}
        onPress={submit}
        testID="workspace-create-submit"
      />
    </AddPage>
  );
}

/** 만든 뒤: 비밀번호를 한 번 묻고 들어간다. 여기서 안 되어도 다시 만들지 않는다. */
export function MadeForm({made, email: known, onDone, onBack}: {
  made: {workspaceId: string; name: string};
  email: string;
  onDone: () => void;
  onBack: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const {addByLogin} = useAccounts();
  const {email, setEmail} = useEmail(known);
  const [password, setPassword] = useState('');
  const passwordRef = useRef<{focus: () => void} | null>(null);
  const sending = useSend(failed => accountFailureText(formatMessage, failed, signInFailureCopy));
  const ready = email.trim() !== '' && password !== '';
  const submit = () => {
    if (!ready) return;
    void sending.send<AddedAccount>(
      () => addByLogin({workspace: made.workspaceId, email: email.trim(), password}),
      onDone,
      failed => {
        if (wrongPassword(failed)) setPassword('');
      },
    );
  };
  return (
    <AddPage title={formatMessage('workspace.add.createTitle')} onBack={onBack} busy={sending.busy} testID="workspace-made">
      <View style={styles.hero}>
        <WorkspaceLogoSlot logo={{kind: 'brand'}} size={WORKSPACE_PANE.hero} corner={WORKSPACE_PANE.heroRadius} />
        <Text accessibilityRole="header" style={styles.heroName}>{made.name}</Text>
      </View>
      <GroupCard>
        {credentialRows({
          mode: 'signIn',
          email,
          onEmail: setEmail,
          password,
          onPassword: setPassword,
          onSubmit: submit,
          passwordRef,
          busy: sending.busy,
          labels: {email: formatMessage('auth.field.email'), password: formatMessage('auth.field.password')},
          passwordHint: formatMessage('mobile.workspaces.samePassword'),
        })}
      </GroupCard>
      <Sentence style={styles.rule}>{formatMessage('mobile.workspaces.samePassword')}</Sentence>
      <Submit
        failure={sending.failure}
        label={formatMessage('auth.signIn.submit')}
        busyLabel={formatMessage('connect.phoneSignIn.signingIn')}
        busy={sending.busy}
        ready={ready}
        onPress={submit}
        testID="workspace-made-submit"
      />
    </AddPage>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    paste: {paddingHorizontal: SHEET.cardInset, paddingVertical: space.md},
    pasteLabel: {fontSize: font.label, lineHeight: line.label, fontWeight: '600', color: color.textMuted},
    pasteRow: {flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: TOUCH_TARGET},
    link: {width: CONV_ICON_SIZE.link, height: CONV_ICON_SIZE.link, tintColor: color.icon},
    server: {flex: 1, minWidth: 0, fontSize: font.body, lineHeight: line.body, color: color.text},
    problem: {paddingHorizontal: space.xs, fontSize: font.label, lineHeight: line.label, color: color.dangerText},
    rule: {paddingHorizontal: space.xs, fontSize: font.label, lineHeight: line.label, color: color.textMuted},
    ruleBroken: {color: color.dangerText},
    consent: {paddingHorizontal: SHEET.cardInset, paddingVertical: space.md},
    hero: {alignItems: 'center', gap: space.md, paddingTop: space.md, paddingBottom: space.sm},
    heroName: {fontSize: font.title, lineHeight: line.title, fontWeight: '700', textAlign: 'center', color: color.text},
  });
