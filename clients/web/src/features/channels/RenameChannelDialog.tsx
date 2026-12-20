import { useEffect, useRef, useState, type RefObject } from "react";
import { Hash } from "lucide-react";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  type DialogFocusTarget,
} from "@/design/ui/dialog";
import { PRIMARY_ACTION_SHORTCUT } from "@/app/keyboardShortcuts";
import type { Channel } from "@momo/core/lib/api";
import { channelNameIssue, normalizeChannelName } from "@momo/core/features/channels/model";
import { GENERAL_CHANNEL_NAME, type ChannelRenameFailure } from "@momo/core/features/channels/rename";
import { useLocaleService } from "@/i18n/useLocaleService";
import { ChannelNameField, useChannelNameField } from "./ChannelNameField";
import { useRenameChannel } from "./useRenameChannel";
import { channelFailureText } from "./channelFailureText";

// =============================================================================
// 채널 이름 바꾸기 창 (ADR-0225 D10 · D13, #5835). 채널 머리 ⋮ 메뉴의 「이름 바꾸기」가 연다(소유자 · 관리자에게만, `general` 에는 서지
// 않는다 — 코어 `canRenameChannel`). 이름 칸은 채널 만들기 창과 **같은 칸**(`ChannelNameField`)이다: 안내 글 · 친 그대로 · 친 것과
// 저장될 이름이 다를 때만 아래에 「#… 이름으로 바뀌어요」 · 거절 문장 · 자리 예약 · 조합 중 얼리기.
//
// 거절은 모두 칸 아래 같은 자리에서 말한다(409 `general` 잠금 · 409 겹침 · 404 · 403 · 400 · 429 · 망). 성공하면 응답의 `channel` 로
// 캐시를 고쳐(`useRenameChannel`) 사이드바와 채널 머리에 바로 새 이름이 서고 창이 닫힌다.
// =============================================================================

const FORM_ID = "rename-channel-form";
const FIELD_ID = "rename-channel-name";

export function RenameChannelDialog({
  workspaceId,
  channel,
  open,
  onOpenChange,
  opener,
}: {
  workspaceId: string;
  channel: Channel;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  opener?: DialogFocusTarget | null;
}) {
  const rename = useRenameChannel(workspaceId);
  const { clearFailure } = rename;
  const formRef = useRef<HTMLFormElement>(null);
  // 닫히면 앞 거절은 다음 열기까지 따라오지 않는다.
  useEffect(() => {
    if (!open) clearFailure();
  }, [open, clearFailure]);
  return (
    <Dialog open={open} onOpenChange={(next) => (next || !rename.pending) && onOpenChange(next)}>
      <DialogContent
        opener={opener}
        data-testid="rename-channel-dialog"
        onKeyDown={(event) => {
          if (PRIMARY_ACTION_SHORTCUT.matches(event)) {
            event.preventDefault();
            formRef.current?.requestSubmit();
          }
        }}
        onEscapeKeyDown={(event) => {
          if (rename.pending) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (rename.pending) event.preventDefault();
        }}
      >
        <RenameForm channel={channel} rename={rename} formRef={formRef} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function RenameForm({
  channel,
  rename,
  formRef,
  onClose,
}: {
  channel: Channel;
  rename: ReturnType<typeof useRenameChannel>;
  formRef: RefObject<HTMLFormElement>;
  onClose: () => void;
}) {
  const locale = useLocaleService();
  const formatMessage = locale.formatMessage;
  const { pending, failure, clearFailure } = rename;
  const current = channel.name ?? "";
  // 이 폼은 창이 열릴 때마다 새로 서므로 지금 이름이 채워진 채로 시작한다(앞 시도의 글이 따라오지 않는다).
  const [name, setName] = useState(current);
  const nameRef = useRef<HTMLInputElement>(null);

  // 거절이 돌아오면(보내는 중 칸이 잠겼다 풀릴 때 포함) 이름 칸으로 초점을 돌려준다(#5959).
  useEffect(() => {
    if (failure !== null) nameRef.current?.focus();
  }, [failure]);

  const issue = channelNameIssue(name);
  const saved = issue === null ? normalizeChannelName(name) : null;
  const failureText = (f: ChannelRenameFailure) =>
    f.kind === "generalLocked" && saved === GENERAL_CHANNEL_NAME
      ? formatMessage("channels.rename.generalReserved")
      : channelFailureText(locale, f);
  const serverError = failure ? failureText(failure) : null;
  const nameField = useChannelNameField({
    name,
    attempted: false,
    serverError,
    previewKey: "channels.rename.preview",
    // 이 자리에 설 수 있는 이 창만의 문장. 망 문장은 전송 계층의 실제 문장(가장 긴 시간 초과)으로 자리를 잡는다.
    reserveExtra: [
      formatMessage("channels.rename.generalLocked"),
      formatMessage("channels.rename.generalReserved"),
      formatMessage("channels.rename.notFound"),
      formatMessage("channels.rename.forbidden"),
      formatMessage("channels.rename.generic"),
      formatMessage("channels.rename.networkFixed"),
      formatMessage("channels.createFailure.rateLimited"),
    ],
  });

  // 이름이 그대로거나 거절이면 보낼 것이 없다(칸이 이유를 말한다).
  const unchanged = saved === current;
  const blocked = issue !== null || unchanged;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    nameField.thaw();
    if (nameField.frozen || pending || blocked || saved === null) return;
    const done = await rename.rename(channel.id, saved);
    if (done) onClose();
  }

  const busyTitle = formatMessage("channels.rename.busy");
  return (
    <>
      <DialogHeader
        icon={<Hash aria-hidden="true" />}
        title={formatMessage("channels.rename.title")}
        description={formatMessage("channels.rename.description")}
      />
      <DialogBody>
        <form
          id={FORM_ID}
          ref={formRef}
          onSubmit={submit}
          className="flex min-w-0 flex-col gap-4"
        >
          <ChannelNameField
            id={FIELD_ID}
            label={formatMessage("channels.rename.fieldLabel")}
            placeholder={formatMessage("channels.nameRule.placeholder")}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              clearFailure();
            }}
            field={nameField}
            inputRef={nameRef}
            disabled={pending}
          />
        </form>
      </DialogBody>
      <DialogFooter
        cancelLabel={formatMessage("channels.rename.cancel")}
        onCancel={onClose}
        cancelDisabled={pending}
        cancelTestId="rename-channel-cancel"
        primaryLabel={pending ? busyTitle : formatMessage("channels.rename.submit")}
        primaryType="submit"
        primaryForm={FORM_ID}
        primaryBusy={pending}
        primaryDisabled={blocked || nameField.frozen}
        primaryTestId="rename-channel-submit"
      />
    </>
  );
}
