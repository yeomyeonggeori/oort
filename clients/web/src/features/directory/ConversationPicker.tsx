import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject } from "react";
import { useNavigate } from "react-router-dom";
import { Check, X } from "lucide-react";
import { uuidEq, type Channel, type RosterMember } from "@momo/core/lib/api";
import { isComposingEvent, isWithinJustComposedWindow } from "@momo/core/features/chat/composerKeys";
import { isAmbiguousName } from "@momo/core/features/workspace/directory";
import { Input } from "@/design/ui/input";
import { groupDirectory } from "@momo/core/features/directory/model";
import {
  dmRecipientDisabledReason, dmRecipientOptions, dmStart, MAX_DM_RECIPIENTS, seedDmRecipients, toggleDmRecipient,
} from "@momo/core/features/directory/groupDm";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { useSession } from "@/app/session";
import { applyKeyboardModality } from "@/design/focusModality";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { ListRow, ListRowSkeleton } from "@/design/ui/list-row";
import { LoadFailureBox } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { useOffline } from "@/features/common/useOffline";
import { Avatar } from "@/features/timeline/MessageRow";
import { memberFor, useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useGroupConversations } from "./groupConversations";
import { existingDmChannelId } from "./newDmModel";
import { useOpenDm } from "./useOpenDm";

/** 새 대화 창과 이름 아래 판이 같은 고르개를 써요. */
export function ConversationPicker({ source, onClose, busyRef }: {
  source?: Channel;
  onClose: () => void;
  busyRef: MutableRefObject<boolean>;
}) {
  const { session, workspaceId } = useSession();
  const selfId = session.member.id;
  const t = useFormatMessage();
  const roster = useDirectory(workspaceId);
  const channels = useChannels(workspaceId);
  const drafts = useGroupConversations();
  const direct = useOpenDm();
  const offline = useOffline();
  const navigate = useNavigate();
  const [selection, setSelection] = useState<RosterMember[] | null>(null);
  const picked = selection ?? (source ? seedDmRecipients(source, roster.directory, selfId) : []);
  const [query, setQuery] = useState("");
  const ended = useRef<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const candidates = useMemo(() => dmRecipientOptions(roster.directory.members, selfId), [roster.directory, selfId]);
  const { people, agents, matched } = useMemo(() => groupDirectory(candidates, query), [candidates, query]);
  const busy = direct.pendingMemberId !== null;
  const full = picked.length >= MAX_DM_RECIPIENTS;
  const hasPerson = picked.some(member => member.kind === "human");
  const current = picked.flatMap(member => memberFor(roster.directory, member.id) ?? []);
  const mode = current.length === picked.length ? dmStart(current, selfId) : "invalid";
  const existing = mode === "direct" ? existingDmChannelId(channels.groups.dms, selfId, current[0].id) : null;
  const blocked = busy || !drafts || (mode !== "direct" && mode !== "group") || (offline && !existing);

  useEffect(() => {
    input.current?.focus();
    return () => { busyRef.current = false; };
  }, [busyRef]);

  function toggle(member: RosterMember) {
    if (busy) return;
    direct.clearError();
    setSelection(previous => toggleDmRecipient(previous ?? picked, member, selfId));
    setQuery("");
    input.current?.focus();
  }

  async function start() {
    if (blocked || busyRef.current) return;
    if (mode === "group") {
      drafts.start(current, selfId);
    } else if (existing) {
      navigate(`/c/${existing}`);
    } else {
      busyRef.current = true;
      const opened = await direct.openDm(current[0]);
      busyRef.current = false;
      if (!opened) return;
    }
    onClose();
  }

  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    if (busy || isComposingEvent(event.nativeEvent) ||
        (event.key === "Enter" && isWithinJustComposedWindow(ended.current, Date.now()))) return;
    const fromInput = event.target === input.current;
    if (fromInput && event.key === "Backspace" && !query && picked.length) {
      event.preventDefault();
      toggle(picked[picked.length - 1]);
    } else if (fromInput && event.key === "Enter") {
      event.preventDefault();
      if (query && matched === 1) {
        const member = people[0] ?? agents[0];
        if (!full && !dmRecipientDisabledReason(member, selfId) && !picked.some(one => uuidEq(one.id, member.id))) toggle(member);
      } else if (!query) void start();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const rows = Array.from(list.current?.querySelectorAll<HTMLButtonElement>("[data-new-dm-row]:enabled") ?? []);
      const at = rows.indexOf(event.target as HTMLButtonElement);
      if (!fromInput && at === -1) return;
      event.preventDefault();
      applyKeyboardModality(document);
      if (event.key === "ArrowDown") rows[Math.min(rows.length - 1, at + 1)]?.focus();
      else if (at === 0) input.current?.focus();
      else rows[fromInput ? rows.length - 1 : at - 1]?.focus();
    }
  }

  const display = (member: RosterMember) => isAmbiguousName(roster.directory, member)
    ? `${member.displayName} @${member.handle}` : member.displayName;
  const section = (title: string, members: RosterMember[]) => members.length > 0 && (
    <section aria-label={title}>
      <h2 className="px-2 py-1 text-meta font-semibold text-ink-muted">{title}</h2>
      <ul>
        {members.map(member => {
          const selected = picked.some(one => uuidEq(one.id, member.id));
          const agent = member.kind === "agent";
          const reason = dmRecipientDisabledReason(member, selfId);
          const note = reason ? t(reason) : agent && selected && hasPerson ? t("memberList.groupDm.consent") : undefined;
          return (
            <ListRow key={member.id} role="checkbox" aria-checked={selected} data-new-dm-row=""
              aria-label={[`${member.displayName} @${member.handle}`, note].filter(Boolean).join(", ")}
              data-testid="new-dm-row" data-member-id={member.id}
              disabled={busy || !!reason || (full && !selected)} onClick={() => toggle(member)}
              className="press px-2 disabled:opacity-50"
              leading={<Avatar member={member} />}
              title={<span className={cn("truncate font-semibold", agent && "text-agent")}>{display(member)}</span>}
              subtitle={note}
              trailing={<span aria-hidden="true" className={cn("flex size-thread-face items-center justify-center rounded-full border",
                selected ? "border-primary bg-primary text-on-primary" : "border-line-strong")}>
                {selected && <Check className="size-4" />}
              </span>}
            />
          );
        })}
      </ul>
    </section>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-2" onKeyDown={onKey}>
      {/* 한 입력칸 안에서 칩과 검색어가 다음 줄로 이어져요. */}
      <div className="flex max-h-pane-sm shrink-0 flex-wrap items-center gap-1 overflow-y-auto rounded-lg border border-line-strong bg-sheet p-2 focus-visible-within:focus-ring">
        <label htmlFor="new-conversation-to" className="text-meta text-ink-muted">{t("memberList.newDm.toLabel")}</label>
        {picked.map(member => (
          <span key={member.id} className="inline-flex min-w-0 max-w-full rounded-full bg-accent-soft">
            <Button variant="ghost" size="sm" type="button" disabled={busy} data-testid="recipient-chip"
              aria-label={t("memberList.groupDm.remove", { name: display(member) })} onClick={() => toggle(member)}
              className="h-auto min-h-control-sm min-w-0 max-w-full gap-1 rounded-full px-2 text-meta">
              <Avatar member={member} faceSize={20} className="size-thread-face shrink-0" />
              <span className={cn("truncate font-semibold", member.kind === "agent" && "text-agent")}>{display(member)}</span>
              <X aria-hidden="true" className="size-3 shrink-0" />
            </Button>
          </span>
        ))}
        <Input ref={input} onCompositionEnd={() => { ended.current = Date.now(); }}
          onKeyUp={() => { ended.current = null; }} onBlur={() => { ended.current = null; }} id="new-conversation-to" data-testid="new-dm-search"
          aria-label={t("sidebar.newDm.findRecipient")} autoComplete="off" spellCheck={false}
          value={query} readOnly={busy || full} onChange={event => setQuery(event.target.value)}
          placeholder={picked.length ? "" : t("memberList.groupDm.name")}
          className="h-control-sm w-8 min-w-0 flex-1 rounded-sm border-0 bg-transparent px-1 text-body focus-visible:outline-none" />
      </div>
      <div aria-live="polite" className="shrink-0 text-meta empty:hidden">
        {full ? t("memberList.groupDm.full") : mode === "needsHuman" ? t("memberList.groupDm.human") :
          picked.length > 0 && mode === "invalid" ? t("memberList.groupDm.unavailable") : null}
      </div>
      {offline && <p role="status" className="text-meta text-ink-muted">{t("memberList.groupDm.offline")}</p>}
      {direct.error && <p role="alert" className="text-meta text-danger">{direct.error.message}</p>}
      <div ref={list} className="max-h-pane-md min-h-0 overflow-y-auto" data-testid="new-dm-list">
        {roster.isPending && !candidates.length ? (
          <ul aria-busy="true" aria-label={t("common.state.loading")}>
            {Array.from({ length: 6 }, (_, index) => <ListRowSkeleton key={index} />)}
          </ul>
        ) : roster.error && !candidates.length ? (
          <LoadFailureBox titleKey={CONNECTION_KEYS.loadMembersTitle} cause={loadCauseOf(roster.error)}
            onRetry={() => void roster.refetch()} testId="new-dm-roster-error" />
        ) : !matched ? (
          <p role="status" className="p-2 text-body text-ink-muted">
            {t(query ? "memberList.groupDm.noMatch" : "sidebar.newDm.empty")}
          </p>
        ) : <>{section(t("memberList.group.people"), people)}{section(t("memberList.group.agents"), agents)}</>}
      </div>
      {/* 창이 낮고 글자가 크면 창 전체가 흘러요. 시작 단추는 늘 보이게 아래에 붙여요. */}
      <div className="sticky bottom-0 flex shrink-0 justify-end border-t border-line bg-surface-raised pb-1 pt-2">
        <Button type="button" onClick={() => void start()} busy={busy} disabled={blocked} data-testid="start-conversation">
          {t(source ? "memberList.newDm.startAction" : mode === "direct" ? "memberList.groupDm.open" : "memberList.groupDm.start")}
        </Button>
      </div>
    </div>
  );
}
