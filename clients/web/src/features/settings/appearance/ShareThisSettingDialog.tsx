import { useId, useMemo, useRef, useState } from "react";
import { AtSign, Check, Hash } from "lucide-react";
import { exportWebThemeFile, themeFileNameFor } from "@momo/core/design/themeFile";
import { userThemeIdOf } from "@momo/core/design/userTheme";
import { channelLabel } from "@momo/core/features/workspace/directory";
import { completeAttachmentUpload, createAttachmentUpload, sendMessage, type Channel } from "@momo/core/lib/api";
import { isCurrentSession, sessionStamp, type SessionStamp } from "@momo/core/lib/sessionStamp";
import { useSession } from "@/app/session";
import { getAppearance, useAppearance } from "@/design/theme";
import { Button } from "@/design/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/design/ui/dialog";
import { Input } from "@/design/ui/input";
import { ListGroup, ListRow } from "@/design/ui/list-row";
import { useUserThemes } from "@/design/userThemes";
import { putAttachmentBytes } from "@/features/attachments/uploadTransport";
import { useChannels, useDirectory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { THIS_SETTING_TEST_ID } from "./thisSettingIds";

// 「이 세팅 공유하기」 창 (#6244, 시안 20 S4, ADR-0186 증보 2026-12-03 A C10-22 1 · C10-24).
//
// 받는 곳(채널 하나 또는 DM 하나)을 고르고 한마디를 적은 뒤 **사람이 「보내기」를 누를 때만** 기존 길로 메시지 한 건을 보낸다:
// 지금 모양을 `exportWebThemeFile`로 만든 파일 한 장을 기존 첨부 올리기(`createAttachmentUpload` → PUT → `completeAttachmentUpload`)로
// 올리고, 그 첨부를 묶어 `sendMessage`(REST send, `clientMsgId` 멱등)로 보낸다. 새 서버 길 · 새 메시지 종류는 없다. 창을 열거나
// 고르거나 적는 것만으로는 요청이 0건이다. 실패한 뒤 다시 누르면 같은 `clientMsgId`와 이미 올린 첨부를 다시 쓴다(두 번 가지 않는다).
// 전송은 「보내기」 단추를 직접 작동할 때만이다(검색 칸 · 한마디 칸의 Enter는 0건). 고른 곳이 검색에 걸러지면 선택이 풀린다(안 보이는 곳으로
// 보내지 않는다). 세 왕복(올리기 · 완료 · 전송)은 시작한 세션으로만 간다(첨부 초안과 같은 `sessionStamp`, #5816): 세션이 바뀌면 다음 요청
// 전에 멈추고, 다시 누르면 새 세션에서 처음부터 간다.
// 받는 쪽 카드는 손으로 올린 같은 파일과 같은 카드다(`ThemeFileCard`).

const FILE_MIME = "application/json";

interface Attempt {
  channelId: string;
  /** 이 시도를 시작한 세션. 달라지면 이 시도의 첨부 · 메시지 id는 쓰지 않는다. */
  stamp: SessionStamp;
  clientMsgId: string;
  attachmentId?: string;
}

function newClientMsgId(): string {
  return globalThis.crypto.randomUUID();
}

function matches(label: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return needle.length === 0 || label.toLowerCase().includes(needle);
}

interface ShareProps {
  /** 파일 이름으로 쓸 세팅 이름(내보내기 창의 처음 값과 같다). */
  name: string;
  onClose: () => void;
  /** 보낸 뒤 카드의 결과 한 줄에 쓸 받는 곳 이름. */
  onSent: (place: string) => void;
}

export function ShareThisSettingDialog({ open, opener, ...props }: ShareProps & { open: boolean; opener: HTMLElement | null }) {
  const [busy, setBusy] = useState(false);
  // 채널 목록 · 명부는 창이 열렸을 때만 읽는다(닫힌 카드는 요청 0).
  return (
    <Dialog open={open} onOpenChange={(next) => (!next && !busy ? props.onClose() : undefined)}>
      {open ? (
        <DialogContent opener={opener} data-testid={THIS_SETTING_TEST_ID.shareDialog} aria-describedby={undefined}>
          <ShareForm {...props} onBusy={setBusy} />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function ShareForm({ name, onClose, onSent, onBusy }: ShareProps & { onBusy: (busy: boolean) => void }) {
  const t = useFormatMessage();
  const { workspaceId, session } = useSession();
  const selfId = session?.member.id ?? "";
  const appearance = useAppearance();
  const themes = useUserThemes();
  const channelsQuery = useChannels(workspaceId);
  const { directory } = useDirectory(workspaceId);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusyState] = useState(false);
  const setBusy = (next: boolean) => {
    setBusyState(next);
    onBusy(next);
  };
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<Attempt | null>(null);
  const searchId = useId();
  const noteId = useId();
  const photo = appearance.wallpaper?.kind === "image";

  const labelOf = (channel: Channel): string => {
    const text = channelLabel(t, channel, directory, selfId);
    return channel.kind === "dm" ? text : `#${text}`;
  };
  const { channels, dms } = channelsQuery.groups;
  const shownChannels = useMemo(() => channels.filter((channel) => matches(labelOf(channel), query)), [channels, query, directory]); // eslint-disable-line react-hooks/exhaustive-deps -- labelOf는 directory · selfId만 읽는다.
  const shownDms = useMemo(() => dms.filter((channel) => matches(labelOf(channel), query)), [dms, query, directory]); // eslint-disable-line react-hooks/exhaustive-deps -- 위와 같다.
  const target = [...channels, ...dms].find((channel) => channel.id === picked) ?? null;

  const send = async () => {
    if (busy || target === null) return;
    setError(null);
    const userId = userThemeIdOf(getAppearance().theme);
    const out = exportWebThemeFile(getAppearance(), userId === null ? null : (themes.find((item) => item.id === userId) ?? null), name);
    if (!out.ok) return setError(t("settings.thisSetting.exportFailed"));
    // 받는 곳을 바꿨거나 세션이 바뀌었으면 앞 시도(그 채널에 올린 첨부 · 그 메시지 id)는 쓰지 않는다.
    if (attempt.current?.channelId !== target.id || !isCurrentSession(attempt.current.stamp)) {
      attempt.current = { channelId: target.id, stamp: sessionStamp(), clientMsgId: newClientMsgId() };
    }
    const current = attempt.current;
    // 다음 요청은 시작한 세션으로만 간다. 바뀌었으면 이 시도를 버리고 멈춘다.
    const stillSame = () => {
      if (isCurrentSession(current.stamp)) return;
      if (attempt.current === current) attempt.current = null;
      throw new Error("session");
    };
    setBusy(true);
    try {
      if (current.attachmentId === undefined) {
        const fileName = themeFileNameFor(name);
        const blob = new Blob([out.text], { type: FILE_MIME });
        const upload = await createAttachmentUpload(workspaceId, target.id, { name: fileName, mime: FILE_MIME, size: blob.size });
        stillSame();
        const put = await putAttachmentBytes(upload.uploadUrl, blob, FILE_MIME, () => {}).done;
        stillSame();
        if (!put.ok) throw new Error("upload");
        const done = await completeAttachmentUpload(workspaceId, target.id, upload.id);
        stillSame();
        current.attachmentId = done.id;
      }
      stillSame();
      await sendMessage(workspaceId, target.id, current.clientMsgId, note.trim(), { attachmentIds: [current.attachmentId] });
      attempt.current = null;
      onSent(labelOf(target));
      onClose();
    } catch {
      setError(t("settings.thisSetting.shareFailed"));
    } finally {
      setBusy(false);
    }
  };

  const row = (channel: Channel) => {
    const selected = channel.id === picked;
    const Icon = channel.kind === "dm" ? AtSign : Hash;
    return (
      <ListRow
        key={channel.id}
        aria-pressed={selected}
        onClick={() => {
          setPicked(channel.id);
          setError(null);
        }}
        data-testid={THIS_SETTING_TEST_ID.shareTarget}
        data-selected={selected ? "" : undefined}
        leading={
          <span aria-hidden="true" className="flex size-8 items-center justify-center rounded-full bg-surface-hover">
            <Icon className="size-4 text-ink-muted" />
          </span>
        }
        title={<span className="min-w-0 truncate">{labelOf(channel)}</span>}
        subtitle={
          channel.kind === "dm"
            ? t("settings.thisSetting.shareDm")
            : channel.memberIds !== undefined
              ? t("settings.thisSetting.shareMembers", { count: channel.memberIds.length })
              : t("settings.thisSetting.shareChannel")
        }
        trailing={selected ? <Check aria-hidden="true" className="size-4 text-ink" /> : undefined}
      />
    );
  };

  return (
    <>
      <DialogTitle className="px-4 pt-4">{t("settings.thisSetting.shareTitle")}</DialogTitle>
      {/* 폼 제출(검색 칸 · 한마디 칸의 Enter)은 아무것도 보내지 않는다: 전송은 「보내기」 단추를 직접 작동할 때만이다. */}
      <form className="flex min-h-0 flex-col gap-3 px-4 pb-4 pt-3" onSubmit={(event) => event.preventDefault()}>
        <p className="break-keep text-meta text-ink-muted">{t("settings.thisSetting.shareBody")}</p>
        <Input
          id={searchId}
          value={query}
          onChange={(event) => {
            const next = event.currentTarget.value;
            setQuery(next);
            // 고른 곳이 걸러져 안 보이게 되면 선택을 푼다(안 보이는 곳으로 보내지 않는다).
            const chosen = picked === null ? null : ([...channels, ...dms].find((channel) => channel.id === picked) ?? null);
            if (chosen !== null && !matches(labelOf(chosen), next)) setPicked(null);
          }}
          placeholder={t("settings.thisSetting.shareSearch")}
          aria-label={t("settings.thisSetting.shareSearch")}
          data-testid={THIS_SETTING_TEST_ID.shareSearch}
        />
        <div className="flex max-h-pane-sm min-h-0 flex-col gap-3 overflow-y-auto">
          {shownChannels.length > 0 ? (
            <ListGroup surface="sheet" label={t("settings.thisSetting.shareChannels")}>
              {shownChannels.map(row)}
            </ListGroup>
          ) : null}
          {shownDms.length > 0 ? (
            <ListGroup surface="sheet" label={t("settings.thisSetting.sharePeople")}>
              {shownDms.map(row)}
            </ListGroup>
          ) : null}
          {shownChannels.length === 0 && shownDms.length === 0 ? (
            <p className="break-keep text-meta text-ink-muted" role="status">
              {channelsQuery.isPending ? t("settings.thisSetting.shareLoading") : t("settings.thisSetting.shareEmpty")}
            </p>
          ) : null}
        </div>
        <label htmlFor={noteId} className="text-meta font-semibold text-ink-muted">
          {t("settings.thisSetting.shareNote")}
        </label>
        <Input
          id={noteId}
          value={note}
          onChange={(event) => setNote(event.currentTarget.value)}
          maxLength={500}
          data-testid={THIS_SETTING_TEST_ID.shareWords}
        />
        {photo ? <p className="break-keep text-meta text-ink">{t("settings.thisSetting.photoLeftOut")}</p> : null}
        {error ? (
          <p className="break-keep text-meta text-danger" role="alert" data-testid={THIS_SETTING_TEST_ID.shareError}>
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
            {t("settings.myTheme.cancel")}
          </Button>
          <Button type="button" onClick={() => void send()} disabled={target === null || busy} aria-busy={busy || undefined} data-testid={THIS_SETTING_TEST_ID.shareSend}>
            {t("settings.thisSetting.shareSend")}
          </Button>
        </div>
      </form>
    </>
  );
}
