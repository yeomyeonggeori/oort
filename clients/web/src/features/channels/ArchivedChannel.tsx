import { useEffect, useRef, useState, type FormEvent } from "react";
import { Hash } from "lucide-react";
import type { Channel, MembershipRole } from "@momo/core/lib/api";
import { canUnarchiveChannel } from "@momo/core/features/channels/archive";
import { channelNameIssue, normalizeChannelName } from "@momo/core/features/channels/model";
import { Button } from "@/design/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/design/ui/dialog";
import { useOffline } from "@/features/common/useOffline";
import { useLocaleService } from "@/i18n/useLocaleService";
import { ChannelNameField, useChannelNameField } from "./ChannelNameField";
import { channelFailureText } from "./channelFailureText";
import { focusComposerSoon } from "./useChannelBrowse";
import { useChannelArchive, useChannelArchiveSwitch, type ChannelArchiveHandle } from "./useChannelArchive";

// Reading this as: the foot of an archived channel, where the composer stood, for internal team users on web + Tauri, density 6/10, motion 1/10.

const FORM_ID = "restore-channel-form";
/** 이름 때문에 거절된 되살리기. 새 이름을 받아 다시 보낸다. */
const wantsName = (archive: ChannelArchiveHandle) => archive.failure?.kind === "nameTaken" || archive.failure?.kind === "generalLocked";

/** 보관된 채널의 입력창 자리(#8100). 모두에게 보관됐다고 말하고, 보관을 켠 서버의 관리자에게만 「되살리기」를 준다. */
export function ArchivedChannelFoot({ workspaceId, channel, selfRole }: { workspaceId: string; channel: Channel; selfRole: MembershipRole | undefined }) {
  const locale = useLocaleService();
  const formatMessage = locale.formatMessage;
  const offline = useOffline();
  const archive = useChannelArchive(workspaceId);
  const mayRestore = canUnarchiveChannel(channel, selfRole);
  const restorable = useChannelArchiveSwitch(workspaceId, mayRestore) === "on" && mayRestore;
  const [naming, setNaming] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const restore = async () => {
    if (await archive.restore(channel.id)) focusComposerSoon();
  };
  const asksName = wantsName(archive);
  useEffect(() => {
    if (asksName) setNaming(true);
  }, [asksName]);
  const failure = archive.failure !== null && !naming && !asksName ? channelFailureText(locale, archive.failure) : null;
  return (
    <div className="talk-lane-pad mt-2 flex shrink-0 items-center gap-3 border-t border-line px-4 py-3" data-testid="channel-archived-foot">
      {failure !== null ? (
        <p role="alert" className="min-w-0 flex-1 break-keep text-meta text-danger">{failure}</p>
      ) : (
        <p className="min-w-0 flex-1 break-keep text-body text-ink-muted">{formatMessage("channels.archive.note")}</p>
      )}
      {restorable && (
        <Button ref={button} variant="secondary" disabled={offline && !archive.pending} busy={archive.pending && !naming} onClick={() => void restore()} data-testid="channel-restore">
          {formatMessage(archive.pending && !naming ? "channels.archive.restoreBusy" : "channels.archive.restore")}
        </Button>
      )}
      <Dialog
        open={naming}
        onOpenChange={(next) => {
          if (next || archive.pending) return;
          setNaming(false);
          archive.clearFailure();
        }}
      >
        <DialogContent opener={button.current} data-testid="restore-channel-dialog">
          <RestoreForm
            channel={channel}
            archive={archive}
            onClose={() => {
              setNaming(false);
              archive.clearFailure();
            }}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}

function RestoreForm({ channel, archive, onClose }: { channel: Channel; archive: ChannelArchiveHandle; onClose: () => void }) {
  const locale = useLocaleService();
  const formatMessage = locale.formatMessage;
  const taken = channel.name ?? "";
  const [name, setName] = useState(taken);
  const field = useRef<HTMLInputElement>(null);
  // 창이 이름 겹침으로 열렸으므로 첫 거절은 제목 아래 문장이 이미 말했다. 칸 아래에는 새로 친 이름의 거절만 선다.
  const [tried, setTried] = useState(false);
  const { failure, pending } = archive;
  const saved = channelNameIssue(name) === null ? normalizeChannelName(name) : null;
  const blocked = saved === null || saved === taken;
  const status = useChannelNameField({
    name,
    attempted: false,
    serverError: tried && failure !== null ? channelFailureText(locale, failure) : null,
    previewKey: "channels.rename.preview",
    reserveExtra: [formatMessage("channels.rename.generalReserved"), formatMessage("channels.archive.networkFixed")],
  });
  useEffect(() => {
    field.current?.select();
  }, []);
  useEffect(() => {
    if (tried && failure !== null) field.current?.focus();
  }, [tried, failure]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    status.thaw();
    if (status.frozen || pending || blocked) return;
    setTried(true);
    if (!(await archive.restore(channel.id, saved))) return;
    onClose();
    focusComposerSoon();
  };
  return (
    <>
      <DialogHeader icon={<Hash aria-hidden="true" />} title={formatMessage("channels.archive.restoreTitle")} description={formatMessage("channels.archive.restoreDescription")} />
      <DialogBody>
        <form id={FORM_ID} onSubmit={(event) => void submit(event)}>
          <ChannelNameField
            id="restore-channel-name"
            label={formatMessage("channels.rename.fieldLabel")}
            placeholder={formatMessage("channels.nameRule.placeholder")}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              archive.clearFailure();
            }}
            field={status}
            inputRef={field}
            disabled={pending}
          />
        </form>
      </DialogBody>
      <DialogFooter
        cancelLabel={formatMessage("channels.rename.cancel")}
        onCancel={onClose}
        cancelDisabled={pending}
        primaryLabel={formatMessage(pending ? "channels.archive.restoreBusy" : "channels.archive.restore")}
        primaryType="submit"
        primaryForm={FORM_ID}
        primaryBusy={pending}
        primaryDisabled={blocked || status.frozen}
        primaryTestId="restore-channel-submit"
      />
    </>
  );
}
