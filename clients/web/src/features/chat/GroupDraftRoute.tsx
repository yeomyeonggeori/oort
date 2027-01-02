import { WordNotice } from "@/features/moderation/WordNotice";
import { useEffect, useRef, useState } from "react";
import { Navigate, useParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUp, Smile } from "lucide-react";
import { createGroupDm, sendMessage, uuidEq, type Channel, type ReadState } from "@momo/core/lib/api";
import { takesFinalForm } from "@momo/core/lib/koreanParticle";
import { isCurrentSession, sessionStamp } from "@momo/core/lib/sessionStamp";
import { useIsMobileShell } from "@/app/shellNav";
import { TryOnHeadSlot } from "@/features/settings/appearance/TryOnHeadSlot";
import { composerKeyIntent, isComposingEvent, isWithinJustComposedWindow } from "@momo/core/features/chat/composerKeys";
import { containsSecretKey } from "@momo/core/features/chat/secretKey";
import { editGroupDmDraft, sendFirstGroupMessage } from "@momo/core/features/directory/groupDm";
import { upsertChannel } from "@momo/core/features/directory/model";
import { useSession } from "@/app/session";
import { SidebarDrawerToggle } from "@/app/SidebarDrawerToggle";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import { AttachButton, AttachmentTray } from "@/features/attachments/AttachmentTray";
import {
  acknowledgeNotices, addFiles, clearSurface, dropDraft, retryDraft, surfaceKey,
  uploadFirstAttachments, useAttachmentSurface,
} from "@/features/attachments/draftStore";
import { useOffline } from "@/features/common/useOffline";
import { draftLabelChannel, useGroupConversations, type DraftEntry } from "@/features/directory/groupConversations";
import { EmojiPickerDialog } from "@/features/emoji/LazyEmojiPickerDialog";
import { GroupDmFaces } from "@/features/sidebar/DmAvatar";
import { Avatar } from "@/features/timeline/MessageRow";
import { COMPOSER_MAX_ROWS, useAutoGrow } from "@/features/timeline/useAutoGrow";
import { channelLabelParts, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { advertiseReadState } from "./advertiseReadState";
import { COMPOSER_TEXTAREA_CLASS, ComposerCard, ComposerTextArea } from "./ComposerCard";

export function GroupDraftRoute() {
  const { draftId } = useParams();
  const conversations = useGroupConversations();
  const entry = conversations?.entries.find(one => one.draft.clientRequestId === draftId);
  const sent = conversations?.sent;
  if (sent && sent.draftId === draftId) return <Navigate to={`/c/${sent.channelId}`} replace />;
  if (!entry || !conversations) return <Navigate to="/" replace />;
  return <GroupDraft key={draftId} entry={entry} conversations={conversations} />;
}

function GroupDraft({ entry, conversations }: {
  entry: DraftEntry;
  conversations: NonNullable<ReturnType<typeof useGroupConversations>>;
}) {
  const { session, workspaceId } = useSession();
  const selfId = session.member.id;
  const { directory } = useDirectory(workspaceId);
  const client = useQueryClient();
  const t = useFormatMessage();
  const offline = useOffline();
  const { draft, sending } = entry;
  const channel = draftLabelChannel(draft, workspaceId, selfId);
  const label = channelLabelParts(t, channel, directory, selfId);
  const agents = draft.recipients.filter(member => member.kind === "agent");
  const names = agents.map(agent => agent.displayName).join(", ");
  const input = useRef<HTMLTextAreaElement>(null);
  const isMobile = useIsMobileShell();
  const ended = useRef<number | null>(null);
  const pending = useRef(false);
  const [picker, setPicker] = useState<HTMLButtonElement | null>(null);
  const [secret, setSecret] = useState(false);
  const trayKey = surfaceKey(workspaceId, draft.clientRequestId);
  const tray = useAttachmentSurface(trayKey);
  const disabled = sending || offline || (!draft.body.trim() && !tray.drafts.length) ||
    tray.drafts.some(row => row.status === "failed");
  useAutoGrow(input, draft.body, { minRows: 1, maxRows: COMPOSER_MAX_ROWS });
  useEffect(() => {
    if (sending) return;
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [sending]);

  function edit(body: string) {
    setSecret(false);
    conversations.update(editGroupDmDraft(draft, body, () => crypto.randomUUID()));
  }

  function changeFiles(change: () => void) {
    if (sending) return;
    change();
    if (draft.channel) conversations.update({ ...draft, clientMsgId: crypto.randomUUID(), error: undefined });
  }

  async function send() {
    if (disabled || pending.current) return;
    if (containsSecretKey(draft.body)) return setSecret(true);
    const stamp = sessionStamp();
    pending.current = true;
    conversations.update(draft, true);
    const result = await sendFirstGroupMessage(workspaceId, draft, {
      createGroupDm,
      async sendMessage(ws, channelId, clientMsgId, body) {
        if (!isCurrentSession(stamp)) throw new Error("session");
        const attachmentIds = tray.drafts.length ? await uploadFirstAttachments(trayKey, { workspaceId: ws, channelId }) : [];
        if (!isCurrentSession(stamp)) throw new Error("session");
        return sendMessage(ws, channelId, clientMsgId, body, { attachmentIds });
      },
    }, tray.drafts.length > 0);
    pending.current = false;
    if (!isCurrentSession(stamp)) return;
    if (!result.sent) {
      conversations.update(result.draft);
      return;
    }
    // 내가 만든 줄과 첫 글은 이미 본 것이에요. 못 적어도 방이 열리면 다시 적으니 보내기는 끝난 것으로 봐요.
    const read = await advertiseReadState(workspaceId, result.channel.id, result.seq, "channel_open").catch(() => null);
    if (!isCurrentSession(stamp)) return;
    if (read) client.setQueryData<ReadState[]>(["read-state", workspaceId],
      rows => rows && [...rows.filter(row => !uuidEq(row.channelId, read.channelId)), read]);
    clearSurface(trayKey);
    client.setQueryData<Channel[]>(["channels", workspaceId], rows => upsertChannel(rows ?? [], result.channel));
    void client.invalidateQueries({ queryKey: ["channels", workspaceId] });
    void client.invalidateQueries({ queryKey: ["read-state", workspaceId] });
    conversations.finish(draft, result.channel.id);
  }

  const problem = offline ? t("chat.composer.offline") : secret ? t("chat.composer.secretKeyBlocked") :
    !sending && !draft.blocked && draft.error ? t(draft.error) : null;
  return (
    <div className="chat-region flex flex-1 flex-col" data-talk-lane="" data-testid="group-draft">
      <header className="channel-head flex min-w-0 items-center py-2">
        <div className="channel-head-main flex items-center gap-2">
          <SidebarDrawerToggle />
          <GroupDmFaces channel={channel} directory={directory} selfId={selfId} place="head" />
          <h1 className="channel-head-title min-w-0 truncate" title={label.text}>{label.group?.names ?? label.text}</h1>
        </div>
        <TryOnHeadSlot />
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto" />
      <div className="composer-dock safe-area-bottom shrink-0">
        <form data-dock-body="" className="relative p-3" onSubmit={event => { event.preventDefault(); void send(); }}>
          {agents.length > 0 && (
            <p className="mb-3 flex items-center justify-center gap-2 text-body">
              <Avatar member={agents[0]} faceSize={20} className="size-thread-face shrink-0" />
              <span className="min-w-0 break-words">
                {t("memberList.groupDm.waiting", { names, josa: takesFinalForm(names) ? "final" : "other" })}
              </span>
            </p>
          )}
          {problem && <p role="alert" className="mb-2 break-words text-meta text-danger">{problem}</p>}
          <WordNotice words={draft.blocked} />
          <ComposerCard testIdPrefix="composer" inputRef={input} sending={sending} warn={secret}
            tools={<div className="flex items-center gap-1">
              <AttachButton onPick={files => changeFiles(() => addFiles(trayKey, null, files))} disabled={sending || offline} />
              <IconButton label={t("chat.composer.insertEmoticon")} type="button" disabled={sending}
                onClick={event => setPicker(event.currentTarget)}><Smile aria-hidden="true" /></IconButton>
            </div>}
            send={<Button size="icon" type="submit" aria-label={t("chat.composer.sendMessage")} data-testid="composer-send"
              busy={sending} disabled={disabled}><ArrowUp aria-hidden="true" /></Button>}>
            <fieldset className="min-w-0" disabled={sending}>
              <AttachmentTray {...tray} deferred onRemove={id => changeFiles(() => dropDraft(trayKey, id))}
                onRetry={id => changeFiles(() => retryDraft(trayKey, null, id))}
                onClear={() => changeFiles(() => clearSurface(trayKey))}
                onAcknowledgeNotices={() => acknowledgeNotices(trayKey)} returnFocus={() => input.current?.focus()} />
            </fieldset>
            <ComposerTextArea words={draft.blocked} id="composer-input" data-testid="composer-input" ref={input} className={COMPOSER_TEXTAREA_CLASS}
              value={draft.body} rows={1} readOnly={sending} placeholder={t("chat.composer.sendMessage")}
              aria-label={t("chat.composer.placeholderPlace", { name: label.text })}
              onChange={event => edit(event.target.value)}
              onCompositionEnd={() => { ended.current = Date.now(); }}
              onKeyUp={() => { ended.current = null; }}
              onBlur={() => { ended.current = null; }}
              onKeyDown={event => {
                const { key, shiftKey, metaKey, ctrlKey, altKey } = event;
                const intent = composerKeyIntent(
                  { key, shiftKey, metaKey, ctrlKey, altKey, composing: isComposingEvent(event.nativeEvent) },
                  { mentionsOpen: false, justComposed: isWithinJustComposedWindow(ended.current, Date.now()), enterSends: !isMobile }
                );
                if (intent !== "send") return;
                event.preventDefault();
                if (!event.repeat) void send();
              }} />
          </ComposerCard>
        </form>
      </div>
      <EmojiPickerDialog open={picker !== null} opener={picker} purpose="insert" testId="draft-emoji"
        onOpenChange={open => { if (!open) setPicker(null); }}
        onPick={emoji => {
          const text = input.current;
          if (!text) return;
          const end = text.selectionStart + emoji.length;
          edit(draft.body.slice(0, text.selectionStart) + emoji + draft.body.slice(text.selectionEnd));
          requestAnimationFrame(() => { text.focus(); text.setSelectionRange(end, end); });
        }} />
    </div>
  );
}
