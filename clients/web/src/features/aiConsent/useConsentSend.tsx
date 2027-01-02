import { blockedWords } from "@momo/core/features/moderation/wordFilter";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { ApiError, fetchRoster, type RosterMember } from "@momo/core/lib/api";
import { mentionedAgents } from "@momo/core/features/routing/mentionTargets";
import { CONSENT_WAIT_MS, consentSendRoute, targetsFor, prepareConsentSend, type Submission } from "@momo/core/features/aiConsent/send";
import type { ConsentRead } from "@momo/core/features/aiConsent/api";
import type { Destination, RequestContext } from "@momo/core/features/aiConsent/model";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { adoptSentAttachments, peekSent, readSurface } from "@/features/attachments/draftStore";
import { acquireSendLine, type SendLine } from "@/features/timeline/sendLine";
import { useConsent } from "./useConsent";
import { LINE_STOPPED, type EditorDraft } from "./consentLine";

type Draft = Submission<EditorDraft>;
type Plan = ReturnType<typeof prepareConsentSend<EditorDraft>>;
interface Prepared {
  data: ConsentRead;
  route: string;
  plan: Plan;
  confirmedId?: string;
}
type Options = {
  viewerId?: string; workspaceId: string; channelId: string; rootId?: string; slot: number; trayKey: string;
  members: RosterMember[]; dmAgent?: RosterMember | null; offline: boolean;
  draft: EditorDraft;
  readText?: () => string;
  restore: (draft: EditorDraft) => void;
  enqueue: (line: SendLine, rows: readonly PendingMessage[]) => void;
  focus: () => void;
};

export type BeforeSend = (rows: readonly PendingMessage[], line: SendLine, sendNormally?: () => void) => void;

export function useConsentSend(options: Options) {
  const consent = useConsent();
  const {workspaceId, channelId, rootId, slot, draft, trayKey, members, dmAgent, offline} = options;
  const viewer = consent?.id ?? options.viewerId;
  const [refused, setRefused] = useState<{ scope: string; text: string; words: readonly string[] }>();
  const scope = JSON.stringify([workspaceId, viewer, slot, channelId, rootId, dmAgent?.id]);
  const words = refused?.scope === scope && refused.text === draft.text ? refused.words : undefined;
  useLayoutEffect(() => {
    if (refused && !words) setRefused(undefined);
  }, [words, refused]);
  const signature = JSON.stringify([scope, draft.text, draft.expression?.id, draft.quote?.targetId,
    draft.suppressUnfurl, peekSent(trayKey).attachmentIds, readSurface(trayKey).drafts.map(item => item.localId)]);
  const [held, hold] = useState<{submission: Draft; signature: string; line: SendLine; targets?: readonly Destination[]; required?: boolean}>();
  const pending = useRef<{submission: Draft; line: SendLine; sendNormally: () => void; timer: ReturnType<typeof setTimeout>} | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [expanded, expand] = useState(false);
  const latest = useRef(options);
  const current = useRef(signature);
  const active = useRef<Plan | null>(null);
  const prepared = useRef<Prepared | null>(null);
  function discardPlan() {
    const plan = prepared.current?.plan;
    if (plan?.kind === "ask") plan.cancel();
    prepared.current = null;
  }
  useLayoutEffect(() => { latest.current = options; current.current = signature; });
  // 첫 조회를 기다리는 사이 대화나 계정을 떠나면 누른 글을 그때 보낸다. 아래 정리가 기다림을 걷기 전에 돌아야 한다.
  const place = JSON.stringify([workspaceId, viewer, slot, channelId, rootId]);
  useLayoutEffect(() => () => {
    const next = pending.current;
    if (!next || next.line.stopped()) return;
    clearTimeout(next.timer);
    pending.current = null;
    next.sendNormally();
  }, [place]);
  useLayoutEffect(() => () => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
    discardPlan();
    if (active.current?.kind === "ask") active.current.cancel();
    active.current = null;
  }, [signature]);
  useLayoutEffect(() => { setWaiting(false); hold(undefined); setError(undefined); expand(false); setBusy(false); }, [signature]);

  const occupied = !!(draft.text || draft.quote || draft.expression || readSurface(trayKey).drafts.length);
  const refetch = consent?.q.refetch;
  const restored = useRef<(Omit<NonNullable<typeof held>, "signature"> & {scope: string}) | null>(null);
  useEffect(() => {
    if (!viewer || occupied) return;
    const handle = acquireSendLine({workspaceId, memberId: viewer, slot});
    const {line} = handle;
    let consumed = false;
    function recover() {
      if (consumed || current.current !== signature || latest.current.readText?.()) return;
      const saved = line.consent.take(channelId, rootId);
      if (!saved) return;
      consumed = true;
      const {rows, draft: original, error: refusal} = saved;
      const last = rows[rows.length - 1];
      adoptSentAttachments(trayKey, last.attachments ?? []);
      latest.current.restore(original);
      const hits = blockedWords(refusal);
      if (hits) {
        setRefused({ scope, text: original.text, words: hits });
        return;
      }
      const required = refusal instanceof ApiError && refusal.code === "ai_consent_required";
      const targets = required ? refusal.consentTargets : undefined;
      restored.current = {submission: saved, line, targets, required, scope};
      if (required && targets?.length !== 0) void refetch?.();
    }
    const unsubscribe = line.consent.subscribe(recover);
    recover();
    return () => { unsubscribe(); handle.release(); };
  }, [viewer, workspaceId, channelId, rootId, slot, trayKey, occupied, refetch, scope, signature]);
  useEffect(() => {
    const saved = restored.current;
    if (!saved || !occupied) return;
    restored.current = null;
    if (saved.scope === scope && saved.submission.draft.text === draft.text) hold({...saved, signature});
  }, [scope, signature, occupied, draft.text]);

  const data = consent?.data;
  const agents = data?.mode === "off" ? [] : mentionedAgents(draft.text, members);
  if (data?.mode !== "off" && dmAgent && !agents.some(a => a.id === dmAgent.id)) agents.unshift(dmAgent);
  const legacy = data?.mode === "missing";
  const saved = held?.signature === signature ? held : undefined;
  const targets = saved?.required ? saved.targets : targetsFor(agents, legacy);
  const request: RequestContext = {targets: targets ?? [], channel: !dmAgent, agent: dmAgent?.displayName};
  const card = consent?.view?.composer(request);
  const missing = data?.mode !== "off" && (!targets || (saved?.required && !targets.length));
  const noRecipient = saved?.required && saved.targets?.length === 0;
  const show = saved && consent && (noRecipient || (consent.view && (card || missing)));
  const locked = offline || busy || (agents.length > 0 && consent?.busy);
  useEffect(() => {
    if (consent?.q.denied) {
      discardPlan();
      setError(undefined);
    }
  }, [consent?.q.denied]);

  // The inbox keeps an ordinary reply in the editor until confirmation. A server-only
  // destination can still require consent even though there was no explicit mention.
  function recoverRetained(line: SendLine, clientMsgId: string) {
    if (current.current !== signature) return false;
    const returned = line.consent.take(channelId, rootId, clientMsgId);
    if (!returned) return false;
    const hits = blockedWords(returned.error);
    if (hits) {
      setRefused({scope, text: draft.text, words: hits});
      return true;
    }
    if (!consent) return false;
    const targets = returned.error instanceof ApiError ? returned.error.consentTargets : undefined;
    hold({submission: {rows: returned.rows, draft}, signature, line, targets, required: true});
    if (targets?.length !== 0) void consent.q.refetch();
    return true;
  }

  function cancel() {
    discardPlan();
    hold(undefined);
    setError(undefined);
    expand(false);
    options.focus();
  }

  async function run(submission: Draft, line: SendLine, allow: boolean) {
    if (!consent || !data || locked || active.current) return;
    const {locale, actions, server, device, api, q} = consent;
    if (missing || (q.isFetching && saved?.required)) {
      if (!q.denied) {
        hold({submission, signature, line, targets: saved?.targets, required: saved?.required});
        if (missing) setError(locale.formatMessage("teamAi.consent.refresh"));
      }
      if (!q.isFetching) void q.refetch();
      return;
    }
    const route = JSON.stringify(request);
    const cached = prepared.current;
    if (cached && (cached.data !== data || cached.route !== route)) discardPlan();
    const attempt: Prepared = prepared.current ?? {data, route, plan: prepareConsentSend(submission, data, request, locale, {
      server, device,
      actions: {
        ...actions,
        async approve(previous, choices) {
          const change = await actions.approve(previous, choices);
          // A grant survives even if the subsequent post is delayed or fails.
          if (change.kind === "saved") consent.replace(change.data);
          return change;
        },
      },
      async post(rows, canResume) {
        if (current.current !== signature || line.stopped()) return;
        const confirmed = line.consent.track(rows, async () => {
          if (!request.targets.length) return null;
          const fresh = await api.read();
          if (fresh.mode === "off") return null;
          const roster = await fetchRoster(workspaceId);
          // 사람이 바뀌었으면 묻지 않는다. 줄이 세션을 다시 보고 이 글을 붙든다.
          if (!actions.isCurrent()) return null;
          const next = agents.map(agent => roster.find(item => item.id === agent.id && item.status === "active"));
          const freshTargets = next.every(a => a !== undefined) ? targetsFor(next, fresh.mode === "missing") : undefined;
          if (!freshTargets || !canResume(fresh, {...request, targets: freshTargets})) return freshTargets ?? [];
          return null;
        });
        latest.current.enqueue(line, rows);
        hold(undefined);
        attempt.confirmedId = (await confirmed).id;
      },
    })};
    const {plan} = attempt;
    if (plan.kind === "refresh" || (plan.kind === "ask" && !allow)) {
      hold({submission, signature, line, targets: saved?.targets, required: saved?.required});
      if (plan.kind === "refresh") void q.refetch();
      else prepared.current = attempt;
      return;
    }
    if (allow && plan.kind !== "ask") return;
    setBusy(true);
    setError(undefined);
    prepared.current = null;
    active.current = plan;
    const result = await (plan.kind === "ask" ? plan.allowAndSend() : plan.send());
    if (active.current === plan) {
      active.current = null;
      setBusy(false);
    }
    if (!actions.isCurrent() || result.kind === "expired") return;
    if (result.kind === "sent") {
      if (result.receipt && attempt.confirmedId) consent.receipt(attempt.confirmedId, result.receipt);
      if (plan.kind === "ask" && plan.card.kind === "device") consent.refreshDevice();
    } else if (result.kind === "required" || result.kind === "sendFailed") {
      if (blockedWords(result.error)) {
        line.consent.restore(submission, result.error);
        return;
      }
      if (result.kind === "sendFailed" && (!request.targets.length || result.error === LINE_STOPPED)) return;
      for (const row of [...submission.rows].reverse()) line.discard(row.clientMsgId);
      line.consent.restore(submission, result.error);
      if (result.kind === "sendFailed") void q.refetch();
    } else if (result.kind === "paused") {
      consent.apply(result.change);
      if ("message" in result.change) setError(result.change.message);
    } else if (result.kind === "deviceFailed") setError(result.message);
    else if (result.kind === "refresh") void q.refetch();
  }

  // Only observe the provider's guarded read. A timer and a completed read consume the same slot.
  const sendRoute = consentSendRoute(consent?.q, targets?.length !== 0 || !!saved);
  function resume(timedOut: boolean) {
    const next = pending.current;
    if (!next) return;
    pending.current = null;
    clearTimeout(next.timer);
    setWaiting(false);
    if (!consent?.actions.isCurrent() || next.line.stopped() || latest.current.offline) return;
    if (timedOut || sendRoute === "send") {
      next.sendNormally();
    } else {
      void run(next.submission, next.line, false);
    }
  }
  useLayoutEffect(() => {
    if (sendRoute !== "wait") resume(false);
  });

  const beforeSend: BeforeSend | undefined = sendRoute !== "send" ? (rows, line, sendNormally) => {
    if (show || pending.current) return;
    const submission = saved?.submission ?? {rows, draft};
    if (sendRoute === "wait") {
      pending.current = {
        submission, line,
        sendNormally: sendNormally ?? (() => latest.current.enqueue(line, rows)),
        timer: setTimeout(() => resume(true), CONSENT_WAIT_MS),
      };
      setWaiting(true);
    } else {
      void run(submission, line, false);
    }
  } : undefined;
  const t = consent?.locale.formatMessage;
  const panel = show && saved && t ? (
    <Card className="mb-2 flex w-full max-w-pane-command flex-col gap-3 p-4 shadow-lg wrap-anywhere" data-testid="consent-card">
      <div className="flex items-center gap-3" role="status">
        {agents[0] && <MemberAvatar member={agents[0]} size="lg" />}
        <div className="min-w-0 text-body">
          <p className="font-semibold">{card?.line ?? t(noRecipient ? "onboarding.aiConnectStage.nonAdminLine" : "teamAi.consent.refresh")}</p>
          {card?.kind === "ask" && <p>{card.team}</p>}
          {card?.effective && <p className="text-meta text-ink-muted" data-numeric="">{card.effective}</p>}
          {card?.kind === "ask" && card.multiple && <p className="text-meta text-ink-muted">{card.multiple}</p>}
        </div>
      </div>
      {card && card.kind !== "refresh" && expanded && <p className="text-meta text-ink-muted">
        {card.detail} {card.kind === "ask" && card.router}
      </p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {card && card.kind !== "refresh" && <Button className="me-auto" variant="ghost" type="button" size="sm"
          aria-expanded={expanded} onClick={() => expand(!expanded)}>
          {t("teamAi.consent.details")}{expanded ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
        </Button>}
        <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={cancel}>{t("common.action.cancel")}</Button>
        {card && card.kind !== "refresh" && <Button type="button" size="sm" busy={busy} disabled={offline || consent.busy || consent.q.isFetching}
          onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
          onClick={() => void run(saved.submission, saved.line, true)}>{card.allow}</Button>}
      </div>
    </Card>
  ) : null;
  // Losing access while a card is open must not submit its held draft.
  const denied = !!consent?.q.denied && !!saved;
  const editorDraft = (draft.quote || draft.expression || draft.text !== draft.text.trim()) ? draft : undefined;
  return {words, beforeSend, editorDraft, recoverRetained, waiting, blocked: !!show || waiting || busy || denied, panel: <>
    {saved?.required === false && !error && <p role="alert" className="mb-2 text-meta text-danger">{t?.("chat.row.sendFailed")}</p>}
    {error && !consent?.q.denied && !missing && error !== card?.line && <p role="alert" className="mb-2 text-meta text-danger">{error}</p>}
    {panel}
  </>};
}
