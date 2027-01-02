import { blockedWords } from '@momo/core/features/moderation/wordFilter';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { ApiError, fetchRoster, type RosterMember } from '@momo/core/lib/api';
import { mentionedAgents } from '@momo/core/features/routing/mentionTargets';
import { CONSENT_WAIT_MS, consentSendRoute, targetsFor, prepareConsentSend } from '@momo/core/features/aiConsent/send';
import type { ConsentRead } from '@momo/core/features/aiConsent/api';
import type { Destination, RequestContext } from '@momo/core/features/aiConsent/model';
import type { PendingMessage } from '@momo/core/features/timeline/model';
import type { Directory } from '@momo/core/features/workspace/directory';
import type { MessageAttachment } from '@momo/core/features/attachments/model';
import { OutlineButton, PrimaryButton, QuietButton } from '../../design/atoms';
import { GroupCard } from '../../design/sheetParts';
import { useStyles } from '../../design/theme';
import { font, line, space, type Palette } from '../../design/tokens';
import { Avatar } from '../conversation/Avatar';
import { buildPendingRows } from '../conversation/buildPendingRows';
import { sendLineDiscard } from '../conversation/sendLine';
import { deviceOnlineNow } from '../connection/deviceOnline';
import { useConsent } from './ConsentProvider';
import { LINE_STOPPED, OPEN_FAILED, consentLine, type Draft, type EditorDraft } from './consentLine';

type Plan = ReturnType<typeof prepareConsentSend<EditorDraft>>;
type Held = { submission: Draft; signature: string; targets?: readonly Destination[]; required?: boolean };
interface Options {
  viewerId?: string | null;
  channelId?: string;
  rootId?: string;
  directory: Directory;
  dmAgent?: RosterMember | null;
  draft: EditorDraft;
  attachments: MessageAttachment[];
  tray: string[];
  offline: boolean;
  readText?: () => string;
  restore: (draft: EditorDraft, attachments: MessageAttachment[]) => void;
  enqueue: (rows?: readonly PendingMessage[], editorDraft?: EditorDraft) => void;
  focus: () => void;
  /** 받는 쪽을 같은 자리에서 바꾸는 층(「시키기」). 바꾸면 기다리던 말은 보내지 않고 쓰던 말로 둔다. */
  picksReceiver?: boolean;
}

/** 지금 쓴 것을 보낼 행으로 만든다. */
function rowsOf({ channelId, rootId, draft, attachments }: Options, author: string) {
  return buildPendingRows({
    channel: channelId ?? '',
    authorMemberId: author,
    sinceSeq: null,
    rootId: rootId ?? draft.reply?.rootId,
    replyToId: draft.quote?.targetId,
    body: draft.text.trim(),
    attachments,
    flags: { expression: draft.expression ?? undefined, suppressUnfurl: draft.suppressUnfurl },
  });
}

export function useConsentSend(options: Options) {
  const consent = useConsent();
  const { channelId, rootId, directory, dmAgent, draft, offline, tray } = options;
  const { height } = useWindowDimensions();
  const styles = useStyles(buildStyles);
  const viewer = consent?.id ?? options.viewerId;
  const [refused, setRefused] = useState<{ scope: string; text: string; words: readonly string[] }>();
  const scope = JSON.stringify([consent?.workspaceId, viewer, channelId, rootId, dmAgent?.id]);
  const words = refused?.scope === scope && refused.text === draft.text ? refused.words : undefined;
  useLayoutEffect(() => {
    if (refused && !words) setRefused(undefined);
  }, [words, refused]);
  const signature = JSON.stringify([
    scope,
    draft.text,
    draft.expression?.id,
    draft.quote?.targetId,
    draft.reply?.rootId,
    draft.suppressUnfurl,
    tray,
  ]);
  const latest = useRef(options);
  const session = useRef(consent);
  const current = useRef(signature);
  const [held, hold] = useState<Held>();
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [expanded, expand] = useState(false);
  const [error, setError] = useState<string>();
  const prepared = useRef<{
    plan: Plan;
    data: ConsentRead;
    route: string;
    confirmed: () => string | undefined;
  } | null>(null);
  const active = useRef<Plan | null>(null);
  const denied = consent?.q.denied;
  useLayoutEffect(() => {
    latest.current = options;
    session.current = consent;
    current.current = signature;
  });
  // 첫 조회를 기다리는 사이 대화나 계정을 떠나면 누른 글을 그때 보낸다. 아래 효과가 기다림을 걷기 전에 돌아야 한다.
  // 화면은 이미 다음 대화를 가리킬 수 있어서, 쓰던 대화의 행을 만들어 넘긴다.
  const place = JSON.stringify([consent?.workspaceId, viewer, !options.picksReceiver && channelId, rootId]);
  useLayoutEffect(
    () => () => {
      const from = session.current;
      if (pending.current === null || !from) return;
      clearTimeout(pending.current);
      pending.current = null;
      const last = latest.current;
      // 로그인이 이미 끝났으면 새 1:1은 열 수 없다. 글은 초안으로 남는다.
      if (!last.channelId && !from.actions.isCurrent()) return;
      const rows = rowsOf(last, from.id);
      if (rows.length) last.enqueue(rows, last.draft);
    },
    [place],
  );
  useLayoutEffect(() => {
    setWaiting(false);
    setBusy(false);
    setError(undefined);
    expand(false);
    hold(undefined);
    return () => {
      if (pending.current !== null) clearTimeout(pending.current);
      pending.current = null;
      prepared.current?.plan.cancel?.();
      active.current?.cancel?.();
      active.current = null;
      prepared.current = null;
      current.current = '';
    };
  }, [signature]);
  useLayoutEffect(() => {
    if (!denied) return;
    prepared.current?.plan.cancel?.();
    prepared.current = null;
    active.current?.cancel?.();
    active.current = null;
    setBusy(false);
    setError(undefined);
    expand(false);
  }, [denied]);

  const occupied = !!(draft.text || draft.quote || draft.reply || draft.expression || tray.length);
  const refetch = consent?.q.refetch;
  const restored = useRef<(Omit<Held, 'signature'> & { scope: string }) | null>(null);
  useEffect(() => {
    if (!viewer || !channelId || occupied) return;
    let consumed = false;
    function recover() {
      if (consumed || !channelId || !viewer || current.current !== signature || latest.current.readText?.()) return;
      const saved = consentLine.take(channelId, rootId, viewer);
      if (!saved) return;
      consumed = true;
      const { rows, draft: original, error: refusal } = saved;
      const hits = blockedWords(refusal);
      if (hits) {
        latest.current.restore(original, rows[rows.length - 1].attachments ?? []);
        setRefused({scope, text: original.text, words: hits});
        return;
      }
      const required = refusal instanceof ApiError && refusal.code === 'ai_consent_required';
      restored.current = {
        submission: saved,
        targets: required ? refusal.consentTargets : undefined,
        required,
        scope,
      };
      latest.current.restore(original, rows[rows.length - 1].attachments ?? []);
      if (!required || refusal.consentTargets?.length !== 0) void refetch?.();
    }
    const unsubscribe = consentLine.subscribe(recover);
    recover();
    return unsubscribe;
  }, [viewer, channelId, rootId, occupied, refetch, scope, signature]);
  useEffect(() => {
    const saved = restored.current;
    if (!saved || !occupied) return;
    restored.current = null;
    if (saved.scope === scope && saved.submission.draft.text === draft.text) hold({ ...saved, signature });
  }, [scope, signature, occupied, draft.text]);

  const data = consent?.data;
  const agents = data?.mode === 'off' ? [] : mentionedAgents(draft.text, directory.members);
  if (data?.mode !== 'off' && dmAgent && !agents.some(a => a.id === dmAgent.id)) agents.unshift(dmAgent);
  const saved = held?.signature === signature ? held : undefined;
  const targets = saved?.required ? saved.targets : targetsFor(agents, data?.mode === 'missing');
  const request: RequestContext = { targets: targets ?? [], channel: !dmAgent, agent: dmAgent?.displayName };
  const card = consent?.view?.composer(request);
  const missing = !targets || (saved?.required && !targets.length);
  const noRecipient = saved?.required && saved.targets?.length === 0;
  const show = saved && consent && (noRecipient || (consent.view && (card || missing)));
  const sendRoute = consentSendRoute(consent?.q, targets?.length !== 0 || !!saved);
  const blocked = !!show || waiting || busy || (!!denied && !!saved);

  function cancel() {
    prepared.current?.plan.cancel?.();
    prepared.current = null;
    hold(undefined);
    setError(undefined);
    expand(false);
    options.focus();
  }

  async function run(submission: Draft, allow: boolean) {
    if (!consent || !data || active.current || denied || (allow && offline)) return;
    const { locale, actions, server, device, api, q, workspaceId } = consent;
    const snapshot = { submission, signature, targets: saved?.targets, required: saved?.required };
    if (missing || (saved?.required && q.isFetching)) {
      hold(snapshot);
      if (!q.isFetching) void q.refetch();
      setError(undefined);
      return;
    }
    const route = JSON.stringify(request);
    let messageId: string | undefined;
    const cached = prepared.current;
    if (cached && (cached.data !== data || cached.route !== route)) {
      cached.plan.cancel?.();
      prepared.current = null;
    }
    const attempt = prepared.current ?? {
      data,
      route,
      plan: prepareConsentSend(submission, data, request, locale, {
        server,
        device,
        actions: {
          ...actions,
          async approve(previous, choices) {
            const change = await actions.approve(previous, choices);
            if (change.kind === 'saved') consent.replace(change.data);
            return change;
          },
        },
        async post(rows, canResume) {
          if (current.current !== signature || !actions.isCurrent()) return;
          const confirmed = consentLine.track(
            rows,
            async () => {
              if (!request.targets.length && !agents.length) return null;
              const fresh = await api.read();
              if (fresh.mode === 'off') return null;
              const members = await fetchRoster(workspaceId);
              // 사람이 바뀌었으면 묻지 않는다. 줄이 쓴 사람을 다시 보고 이 글을 붙든다.
              if (!actions.isCurrent()) return null;
              const next = agents.map(agent =>
                members.find(item => item.id === agent.id && item.status === 'active'),
              );
              const freshTargets = next.every(a => a !== undefined)
                ? targetsFor(next, fresh.mode === 'missing')
                : undefined;
              if (!freshTargets || !canResume(fresh, { ...request, targets: freshTargets }))
                return freshTargets ?? [];
              return null;
            },
            latest.current.offline || deviceOnlineNow() === false,
          );
          latest.current.enqueue(rows);
          hold(undefined);
          messageId = (await confirmed).id;
        },
      }),
      confirmed: () => messageId,
    };
    const { plan } = attempt;
    if (plan.kind === 'refresh' || (plan.kind === 'ask' && !allow)) {
      hold(snapshot);
      if (plan.kind === 'refresh') void q.refetch();
      else prepared.current = attempt;
      return;
    }
    if (allow && plan.kind !== 'ask') return;
    setBusy(true);
    setError(undefined);
    prepared.current = null;
    active.current = plan;
    const result = await (plan.kind === 'ask' ? plan.allowAndSend() : plan.send());
    if (active.current === plan) {
      active.current = null;
      setBusy(false);
    }
    if (!actions.isCurrent() || result.kind === 'expired') return;
    if (result.kind === 'sent') {
      const id = attempt.confirmed();
      if (result.receipt && id) consent.receipt(id, result.receipt);
      if (plan.kind === 'ask' && plan.card.kind === 'device') consent.refreshDevice();
    } else if (result.kind === 'required' || result.kind === 'sendFailed') {
      if (blockedWords(result.error)) {
        consentLine.restore(workspaceId, submission, result.error);
        return;
      }
      if (
        result.kind === 'sendFailed' &&
        (!request.targets.length || result.error === OPEN_FAILED || result.error === LINE_STOPPED)
      )
        return;
      if (result.kind === 'sendFailed') {
        for (const row of [...submission.rows].reverse()) sendLineDiscard(row.clientMsgId);
      }
      consentLine.restore(workspaceId, submission, result.error);
    } else if (result.kind === 'paused') {
      consent.apply(result.change);
      if ('message' in result.change) setError(result.change.message);
    } else if (result.kind === 'deviceFailed') setError(result.message);
    else if (result.kind === 'refresh') void q.refetch();
  }

  // 보통 전송 행만으로는 답글 머리말과 입력칸 위치를 복원할 수 없다.
  function sendNormally() {
    const { draft: original, enqueue } = latest.current;
    const keep = original.reply || original.quote || original.expression || original.text.trim() !== original.text;
    if (consent && keep) enqueue(undefined, original);
    else enqueue();
  }

  // 첫 조회는 화면이 이미 시작했다. 새 요청 없이 응답과 제한 시간 중 먼저 온 쪽만 보낸다.
  function resume(timedOut: boolean) {
    if (pending.current === null) return;
    clearTimeout(pending.current);
    pending.current = null;
    setWaiting(false);
    if (!consent?.actions.isCurrent()) return;
    if (timedOut) sendNormally();
    else sendNow();
  }
  useLayoutEffect(() => {
    if (sendRoute !== 'wait') resume(false);
  });

  function submit() {
    if (blocked || pending.current !== null) return;
    if (sendRoute === 'wait') {
      pending.current = setTimeout(() => resume(true), CONSENT_WAIT_MS);
      setWaiting(true);
      return;
    }
    sendNow();
  }

  function sendNow() {
    if (sendRoute === 'send' || !consent) return sendNormally();
    const rows = saved?.submission.rows ?? rowsOf(options, consent.id);
    if (rows.length) void run(saved?.submission ?? { rows, draft }, false);
  }

  const t = consent?.locale.formatMessage;
  const alert = error ?? (saved?.required === false ? t?.('chat.row.sendFailed') : undefined);
  const panel =
    !denied && t && (show || (data?.mode !== 'off' && alert)) ? (
      <GroupCard style={styles.gutter} testID="consent-card">
        <View style={styles.content}>
          <ScrollView keyboardShouldPersistTaps="always" style={{ maxHeight: height * 0.21 }}>
            {alert && (!show || !missing) && (
              <Text accessibilityRole="alert" style={styles.error}>
                {alert}
              </Text>
            )}
            {show && saved && (
              <View style={styles.contentBody}>
                <View style={styles.row}>
                  {agents[0] && <Avatar directory={directory} memberId={agents[0].id} size={40} />}
                  <View style={styles.copy} accessibilityLiveRegion="polite">
                    <Text style={styles.title}>{card?.line ?? t(noRecipient ? 'onboarding.aiConnectStage.nonAdminLine' : 'teamAi.consent.refresh')}</Text>
                    {card?.kind === 'ask' && <Text style={styles.body}>{card.team}</Text>}
                    {card?.effective && <Text style={styles.note}>{card.effective}</Text>}
                    {card?.kind === 'ask' && card.multiple && <Text style={styles.note}>{card.multiple}</Text>}
                  </View>
                </View>
                {card && card.kind !== 'refresh' && expanded && (
                  <Text style={styles.note}>
                    {card.detail}
                    {card.kind === 'ask' && card.router ? ' ' + card.router : ''}
                  </Text>
                )}
              </View>
            )}
          </ScrollView>
          {show && saved && (
            <View style={styles.buttons}>
              {card && card.kind !== 'refresh' && (
                <View style={styles.more}>
                  <QuietButton
                    size="small"
                    flush="start"
                    label={t('teamAi.consent.details')}
                    accessory="expand"
                    expanded={expanded}
                    onPress={() => expand(!expanded)}
                  />
                </View>
              )}
              <OutlineButton size="small" label={t('common.action.cancel')} disabled={busy} onPress={cancel} />
              {card && card.kind !== 'refresh' && (
                <PrimaryButton
                  size="small"
                  label={card.allow}
                  testID="consent-allow"
                  busy={busy}
                  disabled={offline || consent.busy || consent.q.isFetching}
                  onPress={() => void run(saved.submission, true)}
                />
              )}
            </View>
          )}
        </View>
      </GroupCard>
    ) : null;
  return { words, blocked, waiting, panel, submit };
}

function buildStyles(color: Palette) {
  return StyleSheet.create({
    gutter: { marginHorizontal: space.sm, marginBottom: space.sm },
    content: { padding: space.md, gap: space.sm },
    contentBody: { gap: space.sm },
    row: { flexDirection: 'row', alignItems: 'center', gap: space.md },
    copy: { flex: 1 },
    title: { color: color.text, fontSize: font.body, lineHeight: line.body, fontWeight: '600' },
    body: { color: color.text, fontSize: font.body, lineHeight: line.body },
    note: { color: color.textMuted, fontSize: font.label, lineHeight: line.label },
    error: { color: color.danger, fontSize: font.label, lineHeight: line.label },
    buttons: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      justifyContent: 'flex-end',
      gap: space.sm,
    },
    more: { marginRight: 'auto' },
  });
}
