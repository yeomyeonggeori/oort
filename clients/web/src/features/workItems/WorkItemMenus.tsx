import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Bot, Check, Circle, CircleCheck, CircleDot, CircleX } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { uuidEq, type RosterMember } from "@momo/core/lib/api";
import { closeWorkItem, setWorkItemAssignee, workItemQueryKeys } from "@momo/core/features/workItems/api";
import type { WorkItem } from "@momo/core/features/workItems/model";
import {
  assigneeCandidates, listWorkItemHandoffs, participantCandidates, updateWorkItem, viewerRole, workItemRights,
  writeFailureKey, WORK_ITEM_EDIT_ENABLED, WORK_ITEM_PARTICIPANTS_ENABLED,
} from "@momo/core/features/workItems/write";
import { useSession } from "@/app/session";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { Input } from "@/design/ui/input";
import { InlineBanner } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: 업무 바꾸기 메뉴(상태 S · 담당 A · 함께 · 인계 대기 띠) for internal team users on web+Tauri, density 7/10, motion 1/10.
//
// 시안 W9 · W10 · W12, ADR-0222 증보 F1 · H2 · H3 · H5, ADR-0229 R61 · R71 · R98. 메뉴는 트리거를 children으로 받는다 — 업무 상세가
// 「상태」 · 「담당」 · 「함께」 칸을 넘기고 S · A를 `useWorkItemKeys`(옆 파일)로 잇는다. 고를 수 없는 줄은 흐리게 서고(설명 문장 없음),
// 서버가 거절하면 그 이유 한 줄이 메뉴 머리에 선다. 연결이 없으면 줄 대신 「연결되면 할 수 있어요」 한 줄이다.

function useRights(item: WorkItem) {
  const { workspaceId, session } = useSession();
  const { directory } = useDirectory(workspaceId);
  // 인계 대기는 채널로 묻는다 — 채널 없는 업무(#8084)는 묻지 않는다.
  const home = item.homeChannelId;
  const handoffs = useQuery({
    queryKey: [...workItemQueryKeys.all(workspaceId), "handoffs", home],
    queryFn: () => (home === null ? [] : listWorkItemHandoffs(workspaceId, home)),
    enabled: item.pendingHandoff && home !== null,
  });
  const handoff = handoffs.data?.find((h) => h.workItemNumber === item.number);
  const role = viewerRole(directory.members, session.member.id);
  return { rights: workItemRights(item, session.member.id, role, handoff), members: directory.members, me: session.member.id, workspaceId };
}

/** 쓰기 한 번: 그 업무와 목록을 무효화하고, 거절되면 이유 열쇠를 남긴다. 끝나기 전 두 번째 누름은 보내지 않는다. */
function useWrite(workspaceId: string, number: number) {
  const client = useQueryClient();
  const busy = useRef(false);
  const [failure, setFailure] = useState<PlainMessageKey | null>(null);
  const [pending, setPending] = useState(false);
  const run = async (call: () => Promise<unknown>, done: () => void) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setFailure(null);
    try {
      await call();
      void client.invalidateQueries({ queryKey: workItemQueryKeys.lists(workspaceId) });
      void client.invalidateQueries({ queryKey: workItemQueryKeys.one(workspaceId, number) });
      done();
    } catch (error) {
      setFailure(writeFailureKey(error, "workItems.write.failed"));
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  return { failure, pending, run, clear: () => setFailure(null) };
}

function Notice({ offline, failure }: { offline: boolean; failure: PlainMessageKey | null }) {
  const formatMessage = useFormatMessage();
  if (offline) return <p className="px-2 py-1 text-meta text-ink-muted" data-testid="work-item-menu-offline">{formatMessage("workItems.offline.writeLater")}</p>;
  if (failure) return <p role="alert" className="px-2 py-1 text-meta text-danger" data-testid="work-item-menu-error">{formatMessage(failure)}</p>;
  return null;
}

interface MenuProps { item: WorkItem; children: ReactNode; open?: boolean; onOpenChange?: (open: boolean) => void }

function useOpen(props: MenuProps) {
  const [own, setOwn] = useState(false);
  const open = props.open ?? own;
  const set = (next: boolean) => (props.onOpenChange ? props.onOpenChange(next) : setOwn(next));
  return [open, set] as const;
}

/**
 * 상태 메뉴(W9): 예정 · 진행 중 · 완료 + 구분선 아래 위험한 줄 「취소하기」, 숫자 키 1 · 2 · 3.
 * 「완료」는 한 번에 닫고, 「취소하기」만 공용 확인 창을 거친다(되열기가 없는 위험한 행동 — 디자인 시스템 「위험한 행동은 확인」).
 */
export function WorkItemStatusMenu(props: MenuProps) {
  const { item } = props;
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const { rights, workspaceId } = useRights(item);
  const write = useWrite(workspaceId, item.number);
  const [open, setOpen] = useOpen(props);
  const [confirming, setConfirming] = useState(false);
  const cancelWrite = useWrite(workspaceId, item.number);
  const n = item.number;
  const askCancel = () => {
    if (!rights.cancel || offline) return;
    setOpen(false);
    setConfirming(true);
  };
  const move = (s: "planned" | "in_progress") => () => updateWorkItem(workspaceId, n, { openStatus: s });
  const rows = [
    { id: "planned", label: "workItems.group.planned", Icon: Circle, digit: "1", ok: rights.move && WORK_ITEM_EDIT_ENABLED, call: move("planned") },
    { id: "inProgress", label: "workItems.group.inProgress", Icon: CircleDot, digit: "2", ok: rights.move && WORK_ITEM_EDIT_ENABLED, call: move("in_progress") },
    { id: "done", label: "workItems.group.done", Icon: CircleCheck, digit: "3", ok: rights.close, call: () => closeWorkItem(workspaceId, n, "done") },
  ] as const;
  const pick = (ok: boolean, current: boolean, call: () => Promise<unknown>) => {
    if (!ok || offline) return;
    if (current) setOpen(false);
    else void write.run(call, () => setOpen(false));
  };
  const onKey = (e: KeyboardEvent) => {
    const row = rows.find((r) => r.digit === e.key);
    if (!row) return;
    e.preventDefault();
    pick(row.ok, item.status === row.id, row.call);
  };
  return (
    <DropdownMenu open={open} onOpenChange={(next) => (setOpen(next), write.clear())}>
      <DropdownMenuTrigger asChild>{props.children}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" onKeyDown={onKey} data-testid="work-item-status-menu">
        <DropdownMenuLabel>{formatMessage("workItems.status.change")}</DropdownMenuLabel>
        <Notice offline={offline} failure={write.failure} />
        {!offline && rows.map(({ id, label, Icon, digit, ok, call }) => (
          <DropdownMenuItem key={id} disabled={!ok} onSelect={(e) => (e.preventDefault(), pick(ok, item.status === id, call))} data-testid={`work-item-status-${id}`}>
            <Icon aria-hidden className="size-4" />
            {formatMessage(label)}
            <span className="ms-auto text-meta text-ink-muted">{item.status === id ? <Check aria-hidden className="size-4" /> : <kbd className="font-mono">{digit}</kbd>}</span>
          </DropdownMenuItem>
        ))}
        {!offline && <DropdownMenuSeparator />}
        {!offline && (
          <DropdownMenuItem tone="danger" disabled={!rights.cancel} onSelect={(e) => (e.preventDefault(), askCancel())} data-testid="work-item-status-cancel">
            <CircleX aria-hidden className="size-4" />
            {formatMessage("workItems.status.cancel")}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
      <ConfirmDialog
        open={confirming}
        onOpenChange={(next) => (setConfirming(next), cancelWrite.clear())}
        tone="destructive"
        title={formatMessage("workItems.cancelConfirm.title")}
        description={formatMessage("workItems.cancelConfirm.description")}
        confirmLabel={formatMessage("workItems.status.cancel")}
        busyLabel={formatMessage("workItems.cancelConfirm.busy")}
        cancelLabel={formatMessage("workItems.cancelConfirm.keep")}
        busy={cancelWrite.pending}
        error={cancelWrite.failure ? formatMessage(cancelWrite.failure) : null}
        lockedReason={offline ? formatMessage("workItems.offline.writeLater") : undefined}
        onConfirm={() => void (rights.cancel && !offline && cancelWrite.run(() => closeWorkItem(workspaceId, n, "cancelled"), () => setConfirming(false)))}
        testId="work-item-cancel-confirm"
      />
    </DropdownMenu>
  );
}

function Face({ member }: { member: RosterMember }) {
  if (member.kind === "agent") return <span className="grid size-6 shrink-0 place-items-center rounded-md bg-agent-soft text-agent"><Bot aria-hidden className="size-3" /></span>;
  return <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-surface-muted text-meta font-semibold text-ink">{member.displayName.slice(0, 1)}</span>;
}

function useHomeName(item: WorkItem) {
  const { workspaceId } = useSession();
  const { groups } = useChannels(workspaceId);
  const home = item.homeChannelId;
  return home === null ? "" : groups.channels.find((c) => uuidEq(c.id, home))?.name ?? "";
}

const typing = (e: KeyboardEvent) => void (e.key !== "Escape" && e.key !== "ArrowDown" && e.stopPropagation());

/** 담당 고르개(W10): 집 채널의 사람만(게스트 · 에이전트 없음). 인계 대기의 「담당 정하기」도 이 메뉴를 연다. */
export function WorkItemAssigneeMenu(props: MenuProps) {
  const { item } = props;
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const { rights, members, me, workspaceId } = useRights(item);
  const write = useWrite(workspaceId, item.number);
  const [open, setOpen] = useOpen(props);
  const [query, setQuery] = useState("");
  const channel = useHomeName(item);
  const q = query.trim().toLowerCase();
  const people = assigneeCandidates(members, item.homeChannelId).filter((m) => !q || m.displayName.toLowerCase().includes(q) || m.handle.toLowerCase().includes(q));
  const pick = (m: RosterMember) => {
    if (!rights.assign || offline) return;
    if (item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, m.id)) setOpen(false);
    else void write.run(() => setWorkItemAssignee(workspaceId, item.number, m.id), () => setOpen(false));
  };
  return (
    <DropdownMenu open={open} onOpenChange={(next) => (setOpen(next), setQuery(""), write.clear())}>
      <DropdownMenuTrigger asChild>{props.children}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-testid="work-item-assignee-menu">
        <div className="p-1">
          <Input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={typing} aria-label={formatMessage("workItems.picker.searchPeople")} placeholder={formatMessage("workItems.picker.searchPeople")} />
        </div>
        {item.homeChannelId !== null && <DropdownMenuLabel>{formatMessage("workItems.picker.channelPeople", { channel })}</DropdownMenuLabel>}
        <Notice offline={offline} failure={write.failure} />
        {!offline && people.map((m) => (
          <DropdownMenuItem key={m.id} disabled={!rights.assign} onSelect={(e) => (e.preventDefault(), pick(m))} data-testid={`work-item-assignee-${m.id}`}>
            <Face member={m} />
            <span className="truncate">{m.displayName}</span>
            {uuidEq(m.id, me) && <span className="text-meta text-ink-muted">{formatMessage("workItems.picker.meBadge")}</span>}
            {item.assigneeMemberId !== null && uuidEq(item.assigneeMemberId, m.id) && <Check aria-hidden className="ms-auto size-4" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** 인계 대기 띠(W10 · F1): 「담당 정하기」는 다시 맡길 수 있는 사람(서버 `canReassign` · R61)에게만 선다. */
export function WorkItemHandoffBand({ item, onSetAssignee }: { item: WorkItem; onSetAssignee: () => void }) {
  const formatMessage = useFormatMessage();
  const { rights } = useRights(item);
  if (!item.pendingHandoff) return null;
  return (
    <InlineBanner variant="band" tone="warn" message={formatMessage("workItems.handoff.assigneeLeft")} actionLabel={rights.assign ? formatMessage("workItems.handoff.setAssignee") : undefined} onAction={rights.assign ? onSetAssignee : undefined} testId="work-item-handoff" />
  );
}

/**
 * 「함께」 더하기(W12 · H2): 집 채널의 사람과 에이전트. 서버 길(W9-A2)이 없어 표시가 꺼진 동안은 그리지 않고, 더하기는
 * 부르는 쪽이 `onAdd`로 넘긴다(이 파일은 계약 없는 길을 부르지 않는다).
 */
export function WorkItemParticipantMenu({ item, onAdd, children }: { item: WorkItem; onAdd: (memberId: string) => Promise<unknown>; children: ReactNode }) {
  const formatMessage = useFormatMessage();
  const offline = useOffline();
  const { members, me, workspaceId } = useRights(item);
  const write = useWrite(workspaceId, item.number);
  const [open, setOpen] = useState(false);
  const channel = useHomeName(item);
  if (!WORK_ITEM_PARTICIPANTS_ENABLED) return null;
  const { people, agents } = participantCandidates(members, item.homeChannelId, me, item.participants.map((p) => p.memberId));
  const row = (m: RosterMember) => (
    <DropdownMenuItem key={m.id} onSelect={(e) => (e.preventDefault(), void write.run(() => onAdd(m.id), () => setOpen(false)))}>
      <Face member={m} />
      <span className="truncate">{m.displayName}</span>
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu open={open} onOpenChange={(next) => (setOpen(next), write.clear())}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-testid="work-item-participant-menu">
        <DropdownMenuLabel>{formatMessage("workItems.participants.addTitle")}</DropdownMenuLabel>
        <Notice offline={offline} failure={write.failure} />
        {!offline && item.homeChannelId !== null && <DropdownMenuLabel>{formatMessage("workItems.picker.channelPeople", { channel })}</DropdownMenuLabel>}
        {!offline && people.map(row)}
        {!offline && agents.length > 0 && <DropdownMenuSeparator />}
        {!offline && agents.length > 0 && <DropdownMenuLabel>{formatMessage("workItems.picker.channelAgents", { channel })}</DropdownMenuLabel>}
        {!offline && agents.map(row)}
        {!offline && agents.length > 0 && <p className="px-2 py-1 text-meta text-ink-muted">{formatMessage("workItems.participants.callNotice", { channel })}</p>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
