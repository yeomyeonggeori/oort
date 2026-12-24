import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { CalendarDays, ChevronDown, Hash, ListChecks, X } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import { uuidEq } from "@momo/core/lib/api";
import { isChannelMember } from "@momo/core/features/channels/memberAdd";
import { createWorkItem, workItemQueryKeys } from "@momo/core/features/workItems/api";
import { updateWorkItem, WORK_ITEM_EDIT_ENABLED, writeFailureKey } from "@momo/core/features/workItems/write";
import { memberFor } from "@momo/core/features/workspace/directory";
import { useSession } from "@/app/session";
import { PRIMARY_ACTION_SHORTCUT } from "@/app/keyboardShortcuts";
import { Button } from "@/design/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/design/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/design/ui/dropdown-menu";
import { IconButton } from "@/design/ui/icon-button";
import { Input } from "@/design/ui/input";
import { useOffline } from "@/features/common/useOffline";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// Reading this as: 새 업무 창(업무 목록 위 가운데 창) for internal team users on web+Tauri, density 7/10, motion 1/10.
//
// 시안 W11 · ADR-0222 증보 H5 · H7, ADR-0229 R60. 주소 `?compose=1`이 열고(목록의 C · 「새 업무」), 닫으면 지운다.
// `?channel=`(지금 보던 채널)이 있으면 그 채널, 없으면 이 탭에서 마지막으로 만든 채널 — 저장소에 남기지 않는다(고르기 전에는 만들기 잠김).
// 만들기 본문은 서버에서 닫혀 있다(제목 · 집 채널뿐, 담당은 서버가 나로 채움). 설명 · 상태 · 기한은 고치기 길 표시가 켜질 때만 선다.
// 오른쪽 위 X는 이 창의 몫이다(시안 W11 — 집 다이얼로그의 「X 없음」 규칙과 다르다, 인계에 적음).

const lastChannel = new Map<string, string>();
const pill = "inline-flex h-control-sm items-center gap-1 rounded-full px-3 text-meta font-semibold text-ink";
const pressablePill = `${pill} bg-control control-edge hover:bg-control-hover focus-visible:focus-ring`;

export function NewWorkItemDialog() {
  const formatMessage = useFormatMessage();
  const formId = useId();
  const { workspaceId, session } = useSession();
  const { directory } = useDirectory(workspaceId);
  const { groups } = useChannels(workspaceId);
  const offline = useOffline();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const open = params.get("compose") === "1";
  const me = memberFor(directory, session.member.id);
  const mine = groups.channels.filter((c) => me !== null && isChannelMember(me, c.id));
  const memo = `${workspaceId}:${session.member.id.toLowerCase()}`;
  const pick = [params.get("channel"), lastChannel.get(memo)].find((id) => id && mine.some((c) => uuidEq(c.id, id))) ?? null;

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [due, setDue] = useState("");
  const [status, setStatus] = useState<"planned" | "in_progress">("planned");
  const [chosen, setChosen] = useState<string | null>(null);
  const [failure, setFailure] = useState<PlainMessageKey | null>(null);
  const [pending, setPending] = useState(false);
  // 요청 하나 = 열쇠 하나: 그 요청이 끝나기 전의 두 번째 ⌘↵ · 클릭은 같은 열쇠라 보내지 않는다(서버 계약에 요청 키 칸이 생기면 이 값을 싣는다).
  const inFlight = useRef<string | null>(null);
  // 요청이 서버에 가 있는 동안 참. 창을 닫았다 열어도 이 동안은 열쇠를 풀지 않는다(같은 업무가 둘 생기지 않게).
  const outstanding = useRef(false);
  // 창이 열리고 닫힐 때마다 하나씩: 앞 창에서 보낸 요청의 결과가 새 창을 닫거나 이유를 띄우지 않게 비교한다.
  const generation = useRef(0);

  useEffect(() => {
    generation.current += 1;
    if (open) return;
    // 닫으면 고치기 실패로 쥐고 있던 열쇠를 푼다 — 요청이 아직 가 있으면 그 요청이 끝날 때 푼다.
    if (!outstanding.current) inFlight.current = null;
    setTitle("");
    setDescription("");
    setDue("");
    setStatus("planned");
    setChosen(null);
    setFailure(null);
  }, [open]);

  const channelId = chosen ?? pick;
  const channelName = mine.find((c) => channelId !== null && uuidEq(c.id, channelId))?.name;
  const ready = !offline && channelId !== null && title.trim() !== "";

  const close = () =>
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete("compose");
      next.delete("channel");
      return next;
    });

  const submit = async () => {
    if (!ready || inFlight.current !== null || channelId === null) return;
    inFlight.current = crypto.randomUUID();
    outstanding.current = true;
    const sent = generation.current;
    const stale = () => generation.current !== sent;
    setPending(true);
    setFailure(null);
    try {
      const made = await createWorkItem(workspaceId, { title: title.trim(), homeChannelId: channelId });
      lastChannel.set(memo, channelId);
      void client.invalidateQueries({ queryKey: workItemQueryKeys.lists(workspaceId) });
      const patch = { ...(description.trim() ? { description: description.trim() } : {}), ...(due ? { dueDate: due } : {}), ...(status !== "planned" ? { openStatus: status } : {}) };
      if (made && WORK_ITEM_EDIT_ENABLED && Object.keys(patch).length > 0) {
        // 만들기는 이미 됐다: 고치기가 실패해도 열쇠를 쥔 채 이유만 보인다(다시 눌러 둘째 업무가 생기지 않게).
        const fixed = await updateWorkItem(workspaceId, made.number, patch).then(() => true, (error: unknown) => (stale() || setFailure(writeFailureKey(error, "workItems.write.failed")), false));
        if (!fixed && !stale()) return;
      }
      inFlight.current = null;
      if (!stale()) close();
    } catch (error) {
      if (!stale()) setFailure(writeFailureKey(error, "workItems.create.failed"));
      inFlight.current = null;
    } finally {
      outstanding.current = false;
      setPending(false);
    }
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submit();
  };
  const onKey = (e: KeyboardEvent<HTMLFormElement>) => {
    if (!PRIMARY_ACTION_SHORTCUT.matches(e.nativeEvent)) return;
    e.preventDefault();
    void submit();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => void (!next && close())}>
      <DialogContent aria-describedby={undefined} data-testid="new-work-item">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <ListChecks aria-hidden className="size-4 text-icon" />
            <DialogTitle className="me-auto">{formatMessage("workItems.create.title")}</DialogTitle>
            <IconButton type="button" size="md" label={formatMessage("workItems.icon.close")} onClick={close} data-testid="new-work-item-close">
              <X aria-hidden className="size-4" />
            </IconButton>
          </div>
        </DialogHeader>
        <DialogBody>
          <form id={formId} onSubmit={onSubmit} onKeyDown={onKey} className="flex flex-col gap-3">
            <Input autoFocus value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} aria-label={formatMessage("workItems.create.titleLabel")} placeholder={formatMessage("workItems.create.titleLabel")} data-testid="new-work-item-title" />
            {WORK_ITEM_EDIT_ENABLED && (
              // 공용 여러 줄 입력 부품이 아직 없어 한 줄 그릇(Input)으로 둔다 — 손 textarea는 잔량 천장(#6017)에 걸린다.
              <Input value={description} maxLength={4000} onChange={(e) => setDescription(e.target.value)} aria-label={formatMessage("workItems.create.descriptionPlaceholder")} placeholder={formatMessage("workItems.create.descriptionPlaceholder")} data-testid="new-work-item-description" />
            )}
            <div className="flex flex-wrap items-center gap-2">
              <DropdownMenu>
                <DropdownMenuTrigger className={pressablePill} aria-label={formatMessage("workItems.field.channel")} data-testid="new-work-item-channel">
                  <Hash aria-hidden className="size-4 text-icon" />
                  {channelName ?? formatMessage("workItems.field.channel")}
                  <ChevronDown aria-hidden className="size-4 text-icon" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuRadioGroup value={channelId ?? ""} onValueChange={setChosen}>
                    {mine.map((c) => (
                      <DropdownMenuRadioItem key={c.id} value={c.id} data-testid={`new-work-item-channel-${c.id}`}>
                        <Hash aria-hidden className="size-4 text-icon" />
                        <span className="truncate">{c.name}</span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
              {WORK_ITEM_EDIT_ENABLED ? (
                <DropdownMenu>
                  <DropdownMenuTrigger className={pressablePill} aria-label={formatMessage("workItems.field.status")}>
                    {formatMessage(status === "planned" ? "workItems.group.planned" : "workItems.group.inProgress")}
                    <ChevronDown aria-hidden className="size-4 text-icon" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    <DropdownMenuRadioGroup value={status} onValueChange={(v) => setStatus(v === "in_progress" ? "in_progress" : "planned")}>
                      <DropdownMenuRadioItem value="planned">{formatMessage("workItems.group.planned")}</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="in_progress">{formatMessage("workItems.group.inProgress")}</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <span className={`${pill} bg-muted-soft`} data-testid="new-work-item-status">{formatMessage("workItems.group.planned")}</span>
              )}
              {WORK_ITEM_EDIT_ENABLED && (
                <label className="inline-flex items-center gap-1">
                  <CalendarDays aria-hidden className="size-4 text-icon" />
                  <span className="sr-only">{formatMessage("workItems.field.due")}</span>
                  <Input type="date" value={due} onChange={(e) => setDue(e.target.value)} data-testid="new-work-item-due" />
                </label>
              )}
            </div>
          </form>
        </DialogBody>
        <DialogFooter
          leading={failure ? <p role="alert" className="text-meta text-danger" data-testid="new-work-item-error">{formatMessage(failure)}</p> : undefined}
          cancelLabel={formatMessage("workItems.create.cancel")}
          onCancel={close}
        >
          {offline ? (
            <span className="text-meta text-ink-muted" data-testid="new-work-item-offline">{formatMessage("workItems.offline.writeLater")}</span>
          ) : (
            <Button type="submit" form={formId} disabled={!ready} busy={pending} data-testid="new-work-item-submit">
              {formatMessage("workItems.create.submit")}
              <kbd className="font-mono text-meta opacity-70">⌘↵</kbd>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
