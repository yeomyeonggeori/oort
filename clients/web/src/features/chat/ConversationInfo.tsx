import { isComposingEvent, isWithinJustComposedWindow } from "@momo/core/features/chat/composerKeys";
import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight, LogOut, Pencil, UserPlus } from "lucide-react";
import { leaveOwnChannel } from "./channelActions";
import { renameGroupDm, uuidEq, type Channel, type ReadState, type RosterMember } from "@momo/core/lib/api";
import { runDmLeaveCleanup } from "@momo/core/features/channels/dmLeave";
import { groupDmError, groupDmName } from "@momo/core/features/directory/groupDm";
import { channelLabelParts, isAmbiguousName, memberFor, type Directory } from "@momo/core/features/workspace/directory";
import { Button } from "@/design/ui/button";
import { ConfirmStage } from "@/design/ui/confirm-dialog";
import { IconButton } from "@/design/ui/icon-button";
import { Input } from "@/design/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/design/ui/popover";
import { cn } from "@/design/lib/cn";
import { useOffline } from "@/features/common/useOffline";
import { ConversationPicker } from "@/features/directory/ConversationPicker";
import { GroupDmFaces, DmFace, HEAD_AVATAR_PX } from "@/features/sidebar/DmAvatar";
import { collectDmLeaveRootIds, webDmLeaveCleanupPort } from "@/features/sidebar/dmLeaveCleanup";
import { useFormatMessage } from "@/i18n/useFormatMessage";

type Stage = "info" | "edit" | "leave" | "add";

export function ConversationInfo({ channel, directory, selfId, name, fullName = name, peer, onProfile }: {
  channel: Channel;
  directory: Directory;
  selfId: string;
  name: string;
  fullName?: string;
  peer: RosterMember | null;
  onProfile: (anchor: HTMLElement) => void;
}) {
  const t = useFormatMessage();
  const client = useQueryClient();
  const navigate = useNavigate();
  const offline = useOffline();
  const { workspaceId, id } = channel;
  const group = channel.isGroup === true;
  const [open, setOpen] = useState(false);
  const [stage, setStage] = useState<Stage>("info");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ReturnType<typeof groupDmError>>();
  const trigger = useRef<HTMLButtonElement>(null);
  const ended = useRef<number | null>(null);
  const pencil = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const leaveButton = useRef<HTMLButtonElement>(null);
  const openingDirect = useRef(false);
  const openingProfile = useRef(false);
  const members = (channel.memberIds ?? []).flatMap(memberId => memberFor(directory, memberId) ?? [])
    .sort((a, b) => Number(uuidEq(b.id, selfId)) - Number(uuidEq(a.id, selfId)) ||
      Number(a.kind === "agent") - Number(b.kind === "agent"));
  const blocked = offline || busy;
  const failure = offline ? t("memberList.groupDm.offline") : error ? t(error) : null;

  function back() {
    const target = stage === "edit" ? pencil : stage === "leave" ? leaveButton : addButton;
    setStage("info");
    setError(undefined);
    requestAnimationFrame(() => target.current?.focus());
  }

  async function save() {
    if (blocked) return;
    const next = groupDmName(value);
    if (next === undefined) return setError("memberList.groupDm.badName");
    if (next === (channel.name ?? null)) return back();
    setBusy(true);
    setError(undefined);
    try {
      const updated = await renameGroupDm(workspaceId, id, next);
      client.setQueryData<Channel[]>(["channels", workspaceId], rows =>
        rows?.map(row => uuidEq(row.id, id) ? { ...row, name: updated.name } : row));
      void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
      back();
    } catch (reason) {
      setError(groupDmError(reason, "rename"));
    } finally {
      setBusy(false);
    }
  }

  async function leave() {
    if (blocked) return;
    setBusy(true);
    setError(undefined);
    const cleanup = webDmLeaveCleanupPort(client, workspaceId, selfId);
    const rootIds = collectDmLeaveRootIds(client, workspaceId, id);
    try {
      await leaveOwnChannel(workspaceId, id);
    } catch (reason) {
      setError(groupDmError(reason, "leave"));
      setBusy(false);
      return;
    }
    // 1:1과 달리 참여가 끝났으니 읽은 자리도 목록에서 빼요.
    runDmLeaveCleanup({
      ...cleanup,
      updateReadRow: () => client.setQueryData<ReadState[]>(["read-state", workspaceId],
        rows => rows?.filter(row => !uuidEq(row.channelId, id))),
    }, { channelId: id, seenSeq: 0, rootIds });
    if (trigger.current?.isConnected) navigate("/", { replace: true });
    client.setQueryData<Channel[]>(["channels", workspaceId], rows => rows?.filter(row => !uuidEq(row.id, id)));
    for (const key of ["channels", "read-state", "roster", "inbox"]) {
      void client.invalidateQueries({ queryKey: [key, workspaceId] });
    }
  }

  const info = t("chat.menu.infoConversation");
  return (
    <Popover open={open} onOpenChange={next => {
      if (busy || openingDirect.current) return;
      if (next) { setStage("info"); setError(undefined); }
      setOpen(next);
    }}>
      <h1 className="channel-head-title flex min-w-0 items-center" title={fullName}>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="sm" ref={trigger} type="button" data-testid="head-info-trigger"
            aria-label={t("chat.shell.openConversationInfo", { name: fullName })}
            className={cn("head-name-button block h-auto min-w-0 truncate rounded-sm p-0 text-left",
              peer?.kind === "agent" ? "text-agent" : "text-ink")}>{name}</Button>
        </PopoverTrigger>
      </h1>
      <PopoverContent align="start" sideOffset={16} data-testid="head-info"
        aria-label={stage === "add" ? t("memberList.groupDm.title") : info}
        className={cn("flex flex-col", stage === "add" ? "popover-fit max-h-pane-md-fit overflow-y-auto" : "agents-panel")}
        onEscapeKeyDown={event => {
          if (busy || openingDirect.current) event.preventDefault();
          else if (stage !== "info") { event.preventDefault(); back(); }
        }}
        onCloseAutoFocus={event => {
          if (openingProfile.current && trigger.current) {
            openingProfile.current = false;
            event.preventDefault();
            onProfile(trigger.current);
          }
        }}>
        {stage === "add" ? (
          <ConversationPicker source={channel} busyRef={openingDirect} onClose={() => setOpen(false)} />
        ) : (
          <>
            {group ? (
              <>
                <div className="flex min-w-0 shrink-0 items-center gap-2">
                  <GroupDmFaces channel={channel} directory={directory} selfId={selfId} place="info" />
                  {stage === "edit" ? (
                    <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={event => { event.preventDefault(); void save(); }}>
                      <Input autoFocus className="min-w-0" aria-label={t("memberList.groupDm.roomName")}
                        onCompositionEnd={() => { ended.current = Date.now(); }}
                        onKeyUp={() => { ended.current = null; }}
                        onKeyDown={event => {
                          if (event.key === "Enter" && (isComposingEvent(event.nativeEvent) ||
                            isWithinJustComposedWindow(ended.current, Date.now()))) event.preventDefault();
                        }}
                        value={value} readOnly={busy} autoComplete="off"
                        placeholder={channelLabelParts(t, { ...channel, name: undefined }, directory, selfId).group?.names}
                        onChange={event => { setValue(event.target.value); setError(undefined); }} />
                      <Button size="sm" type="submit" busy={busy} disabled={blocked}>{t("common.action.save")}</Button>
                    </form>
                  ) : (
                    <>
                      <span className="min-w-0 break-words font-semibold">{name}</span>
                      <IconButton ref={pencil} disabled={stage === "leave"} size="sm" label={t("channels.rename.action")}
                        onClick={() => { setValue(channel.name ?? ""); setStage("edit"); }}>
                        <Pencil aria-hidden="true" className="size-4" />
                      </IconButton>
                    </>
                  )}
                </div>
                {stage === "edit" && failure && <p role="alert" className="py-1 text-meta text-danger">{failure}</p>}
                <ul className="my-2 min-h-0 overflow-y-auto" tabIndex={0} aria-label={t("memberList.page.title")}>
                  {members.map(member => (
                    <li key={member.id} className="flex items-center gap-2 p-1">
                      <DmFace member={member} px={HEAD_AVATAR_PX} />
                      <span className={cn("min-w-0 flex-1 truncate", member.kind === "agent" && "text-agent")}>{member.displayName}{isAmbiguousName(directory, member) && ` @${member.handle}`}</span>
                      {uuidEq(member.id, selfId) && <span className="text-meta text-ink-muted">{t("memberList.row.self")}</span>}
                    </li>
                  ))}
                </ul>
              </>
            ) : peer && (
              <Button variant="ghost" size="sm" type="button" className="agents-panel-row h-auto justify-start row-wash focus-visible:focus-ring"
                onClick={() => { openingProfile.current = true; setOpen(false); }}>
                <DmFace member={peer} px={HEAD_AVATAR_PX} />
                <span className="min-w-0 flex-1 text-left">
                  <span className="block truncate font-semibold">{peer.displayName}</span>
                  <span className="block truncate text-meta text-ink-muted">@{peer.handle}</span>
                </span>
                <ChevronRight className="size-4" aria-hidden="true" />
              </Button>
            )}
            {stage === "leave" && (
              <ConfirmStage className="shrink-0 border-t border-line" title={t("memberList.groupDm.leave")}
                tone="destructive" busy={busy} error={offline ? null : failure} lockedReason={offline ? failure : undefined}
                confirmLabel={t("channels.dmLeave.confirm")} busyLabel={t("channels.dmLeave.busy")}
                cancelLabel={t("common.action.cancel")} onCancel={back} onConfirm={() => void leave()} testId="group-leave" />
            )}
            {stage === "info" && (
              <div className="shrink-0 border-t border-line pt-1">
                <Button variant="ghost" size="sm" ref={addButton} type="button" className="agents-panel-row h-auto justify-start row-wash focus-visible:focus-ring" onClick={() => setStage("add")}>
                  <UserPlus aria-hidden="true" className="size-4" />{t("memberList.groupDm.add")}
                </Button>
                {group && <Button variant="ghost" size="sm" ref={leaveButton} type="button" className="agents-panel-row h-auto justify-start row-wash text-danger focus-visible:focus-ring" onClick={() => setStage("leave")}>
                  <LogOut aria-hidden="true" className="size-4" />{t("channels.dmLeave.action")}
                </Button>}
              </div>
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
