import { useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { localDay, type Project } from "@momo/core/features/projects/model";
import { ApiError } from "@momo/core/lib/api";
import {
  capTransferTitle, changedInPreview, checkTransferTitle, confirmTransfer, previewTransfer, TransferConflict, transferConfirmation, transferUnsure,
  transferWords, type TransferConfirmation, type TransferItem, type TransferPreview, type TransferWords,
} from "@momo/core/features/workItems/transfer";
import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import { Button } from "@/design/ui/button";
import { ConfirmDialog } from "@/design/ui/confirm-dialog";
import { Input } from "@/design/ui/input";
import { RadioTile } from "@/design/ui/radio-tile";
import { Switch } from "@/design/ui/switch";
import { MemberAvatar } from "@/features/common/MemberAvatar";
import { Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useLocaleService } from "@/i18n/useLocaleService";
import { isDesktop, openExternalUrl } from "@/lib/tauri";

// Reading this as: the one confirmation before work leaves a channel for a project, for internal team users on web + Tauri, density 7/10, motion 0/10.
//
// 확인 한 장 (#8080, 확정 시안 5A · ADR-0236 증보 2027-01-01의 1 · 4절). 고른 업무와 프로젝트마다 미리 보기를 한 번 읽어 그대로 보이고, 본 것만
// 보낸다. 요청은 사람이 누를 때 한 번뿐이다. 409면 창을 그대로 두고 미리 보기만 새로 읽어 달라진 줄을 보인다. 적어 둔 제목과 스위치는 남고, 옮기는
// 것은 사람이 다시 누른다. 미리 보기는 조회 캐시에 두지 않는다: 사람이 읽는 동안 글이 말없이 바뀌지 않게.
//
// 답을 못 받은 확정은 옮겨졌을 수 있다. 서버는 이미 옮긴 묶음에 스위치와 제목을 견주지 않고 200을 주므로, 처음 보낸 것을 그대로 쥐고(`held`) 그것만
// 다시 보낸다. 바꾸려면 새로 읽어 확인부터 한다. 볼 수 없게 됐거나(403 · 404) 목적지가 목록에서 빠지면 명단을 지우고, 새로 읽기 전에는 확정이 없다.

const DAY = { month: "long", day: "numeric" } as const;

type Read = { projectId: string; preview: TransferPreview | null; changed: readonly number[]; words: TransferWords | null };

function Links({ links }: { links: TransferItem["links"] }) {
  const open = (event: MouseEvent, url: string) => {
    // 데스크탑 셸에서는 새 탭 링크가 열리지 않는다. 운영체제의 브라우저로 넘긴다.
    if (!isDesktop()) return;
    event.preventDefault();
    void openExternalUrl(url);
  };
  return links.map(({ id, url }) =>
    /^https?:\/\//i.test(url) ? (
      <a key={id} href={url} target="_blank" rel="noopener noreferrer" onClick={(event) => open(event, url)} className="break-all text-meta text-ink underline press focus-visible:focus-ring">{url}</a>
    ) : <span key={id} className="break-all text-meta text-ink-muted">{url}</span>
  );
}

function Row({ item, changed, title, onTitle, directory, disabled }: {
  item: TransferItem; changed: boolean; title: string; onTitle: (title: string) => void; directory: Directory; disabled: boolean;
}) {
  const formatMessage = useFormatMessage();
  const { formatDate } = useLocaleService();
  const assignee = memberFor(directory, item.assigneeMemberId);
  const day = item.dueDate === null ? null : localDay(item.dueDate);
  const name = formatMessage("workItems.transfer.itemTitle", { number: String(item.number) });
  return (
    <li className="flex min-w-0 items-start gap-2 p-3" data-testid={`work-transfer-item-${item.number}`}>
      <span className="w-8 shrink-0 font-mono text-meta text-ink-muted">{item.number}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {item.titleRequired ? (
          <Input value={title} readOnly={disabled} aria-label={name} aria-required="true" placeholder={formatMessage("workItems.create.titleLabel")} data-testid={`work-transfer-title-${item.number}`}
            // 한글을 짓는 동안에는 자르지 않는다. 다 지은 뒤에 센다.
            onChange={(event) => onTitle((event.nativeEvent as InputEvent).isComposing ? event.target.value : capTransferTitle(event.target.value))}
            onCompositionEnd={(event) => onTitle(capTransferTitle(event.currentTarget.value))} />
        ) : <b className="break-keep text-body font-semibold text-ink wrap-break-word">{item.title}</b>}
        {item.description === null ? null : <p className="whitespace-pre-wrap break-keep text-meta text-ink-muted wrap-break-word">{item.description}</p>}
        <Links links={item.links} />
        <span className="flex min-w-0 flex-wrap items-center gap-2 text-meta text-ink-muted">
          <span className="sr-only">{formatMessage("workItems.field.assignee")}</span>
          <MemberAvatar member={assignee} size="xs" />
          <span className="truncate">{assignee?.displayName ?? formatMessage("workItems.person.unknown")}</span>
          {day === null ? null : <span><span className="sr-only">{formatMessage("workItems.field.due")} </span>{formatDate(day, DAY)}</span>}
          {changed ? <span className="work-tag">{formatMessage("workItems.flow.changed")}</span> : null}
        </span>
      </div>
    </li>
  );
}

export function WorkTransferDialog({ workspaceId, channel, numbers, projects, directory, opener, onClose, onMoved, onUnsure }: {
  workspaceId: string;
  channel: { id: string; name: string };
  /** 창을 연 때 고른 번호. */
  numbers: readonly number[];
  projects: readonly Project[];
  directory: Directory;
  opener: HTMLElement | null;
  onClose: () => void;
  onMoved: (numbers: readonly number[]) => void;
  /** 거절됐거나 답을 못 받았다. 목록이 옛것일 수 있다. */
  onUnsure: () => void;
}) {
  const formatMessage = useFormatMessage();
  const group = useId();
  const keepLabel = useId();
  const offline = useOffline();
  const [projectId, setProjectId] = useState(projects[0]!.id);
  const [keep, setKeep] = useState(true);
  const [titles, setTitles] = useState<ReadonlyMap<number, string>>(new Map());
  const [read, setRead] = useState<Read | null>(null);
  const [round, setRound] = useState(0);
  const [refused, setRefused] = useState<TransferWords | null>(null);
  const [busy, setBusy] = useState(false);
  /** 보냈지만 답을 못 받은 확정. */
  const [held, setHeld] = useState<TransferConfirmation | null>(null);
  // 그리기를 기다리지 않는 잠금이다. 한 그림 안의 두 번째 누름도 요청을 만들지 않는다.
  const sending = useRef(false);
  const last = useRef<{ projectId: string; preview: TransferPreview } | null>(null);
  const asked = useRef(numbers);
  const region = useRef<HTMLDivElement>(null);
  /** 고른 프로젝트가 아직 옮길 수 있는 곳인가. */
  const there = projects.some((p) => p.id === projectId);

  useEffect(() => {
    setHeld(null);
    if (!there) {
      // 돌아와도 옛 명단이 다시 서지 않는다. 새로 읽는다.
      last.current = null;
      setRead(null);
      return;
    }
    let here = true;
    const target = { channelId: channel.id, projectId, numbers: asked.current };
    previewTransfer(workspaceId, target).then(
      (preview) => {
        if (!here) return;
        // 같은 프로젝트를 다시 읽은 때만 견준다.
        const changed = last.current?.projectId === projectId ? changedInPreview(last.current.preview, preview) : [];
        last.current = { projectId, preview };
        setRead({ projectId, preview, changed, words: null });
      },
      (error: unknown) => { if (here) setRead({ projectId, preview: null, changed: [], words: transferWords(error, false) }); }
    );
    return () => { here = false; };
  }, [workspaceId, channel.id, projectId, round, there]);

  const shown: Read | null = !there ? { projectId, preview: null, changed: [], words: { key: "workItems.transfer.notFound" } } : read?.projectId === projectId ? read : null;
  const preview = shown?.preview ?? null;
  const body = preview === null ? null : transferConfirmation({ channelId: channel.id, projectId }, preview, titles, keep);
  const blank = preview?.items.some((item) => item.titleRequired && checkTransferTitle(titles.get(item.number)) === null) === true;

  const again = there ? held : null;
  const fixed = busy || again !== null;

  const pick = (id: string) => {
    if (sending.current || again !== null || id === projectId) return;
    setRefused(null);
    setRead(null);
    setProjectId(id);
  };
  /** 명단을 지우고 새로 읽는다. 초점은 새 명단이 설 자리에 둔다: 확정이나 취소에 두면 누르고 있던 키가 그것을 누른다. */
  const reread = () => {
    setRead(null);
    setRound((n) => n + 1);
    region.current?.focus();
  };
  const submit = async () => {
    const sent = again ?? body;
    if (sending.current || offline || sent === null) return;
    sending.current = true;
    setBusy(true);
    setRefused(null);
    try {
      onMoved(await confirmTransfer(workspaceId, sent));
    } catch (error) {
      const words = transferWords(error, true);
      const status = error instanceof ApiError ? error.status : 0;
      setRefused(words);
      if (transferUnsure(error)) setHeld(sent);
      else if (status === 403 || status === 404) {
        last.current = null;
        setHeld(null);
        setRead({ projectId, preview: null, changed: [], words });
        region.current?.focus();
      }
      // 401은 서버가 받지 않은 것이다. 새로 읽는 길이 토큰을 바꾸고, 보내는 것은 사람이 다시 누른다.
      else if (error instanceof TransferConflict || status === 401) reread();
      onUnsure();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const say = (words: TransferWords) => formatMessage(words.key, words.values as never);
  const count = numbers.length;
  const locked = offline ? formatMessage("workItems.offline.writeLater")
    : blank ? formatMessage("workItems.transfer.titleNeeded")
      : body === null ? formatMessage(shown === null ? "workItems.transfer.loading" : "workItems.transfer.previewFailed") : undefined;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      opener={opener}
      title={formatMessage("workItems.transfer.title", { count })}
      confirmLabel={formatMessage("workItems.transfer.submit", { count })}
      busyLabel={formatMessage("workItems.transfer.busy")}
      cancelLabel={formatMessage("workItems.create.cancel")}
      busy={busy}
      // 다시 읽지 못했으면 그 까닭이 목록 자리에서 말한다. 같은 말을 두 번 하지 않는다.
      error={refused === null || (shown !== null && preview === null) ? null : say(refused)}
      lockedReason={locked}
      armKey={preview}
      // 많이 골랐으면 빈 제목 칸이 목록 안쪽에 있을 수 있다. 왜 못 누르는지 글로 보인다.
      lockedReasonSrOnly={!offline && !blank}
      footnote={formatMessage("workItems.transfer.noReturn")}
      onConfirm={() => void submit()}
      testId="work-transfer"
    >
      <div role="radiogroup" aria-label={formatMessage("workItems.transfer.project")} className="flex max-h-pane-sm min-w-0 shrink-0 flex-wrap gap-2 overflow-y-auto">
        {projects.map((p) => (
          <RadioTile key={p.id} name={group} value={p.id} checked={p.id === projectId} disabled={fixed} onSelect={() => pick(p.id)} inputTestId={`work-transfer-project-${p.id}`}
            className="flex h-control min-w-0 max-w-full items-center rounded-full bg-control px-4 text-label font-semibold text-ink control-edge has-[:focus-visible]:focus-ring data-selected:bg-primary data-selected:text-on-primary data-selected:focus-ring-on-primary">
            <span className="truncate">{p.name}</span>
          </RadioTile>
        ))}
      </div>
      <div ref={region} tabIndex={-1} role="group" aria-label={formatMessage("workItems.transfer.title", { count })} className="-m-2 flex min-w-0 flex-col gap-4 rounded-lg p-2 focus-visible:focus-ring" data-testid="work-transfer-region">
        {shown === null ? <Skeleton ready={false} rows={Math.min(count, 5)} /> : preview === null ? (
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border border-line p-3">
            <p role="alert" className="min-w-0 flex-1 break-keep text-label text-danger wrap-break-word" data-testid="work-transfer-unread">{shown.words === null ? null : say(shown.words)}</p>
            {there ? <Button type="button" size="sm" variant="secondary" className="tap-target" onClick={() => { setRefused(null); reread(); }} data-testid="work-transfer-reread">{formatMessage("workItems.error.retry")}</Button> : null}
          </div>
        ) : (
          <>
            {/* 많이 골라도 누가 새로 보는지와 스위치가 접힌 아래로 밀리지 않게 목록만 안에서 굴린다. */}
            <ul tabIndex={0} aria-label={formatMessage("workItems.transfer.title", { count })} className="max-h-pane divide-y divide-line overflow-y-auto rounded-lg border border-line focus-visible:focus-ring" data-testid="work-transfer-items">
              {preview.items.map((item) => (
                <Row key={item.number} item={item} changed={shown.changed.includes(item.number)} title={titles.get(item.number) ?? ""} disabled={fixed} directory={directory}
                  onTitle={(title) => setTitles((old) => new Map(old).set(item.number, title))} />
              ))}
            </ul>
            {preview.newViewers.length > 0 ? (
              <p className="break-keep text-label text-ink wrap-break-word" data-testid="work-transfer-viewers">
                {formatMessage("workItems.transfer.newViewers", { count: preview.newViewers.length, names: preview.newViewers.map((v) => v.name).join(", ") })}
              </p>
            ) : null}
            {preview.isPrivate ? <p className="break-keep text-label text-ink" data-testid="work-transfer-private">{formatMessage("workItems.transfer.private")}</p> : null}
            {again === null ? null : (
              <Button type="button" size="sm" variant="secondary" className="tap-target self-start" disabled={busy} onClick={() => { setRefused(null); reread(); }} data-testid="work-transfer-reload">{formatMessage("common.action.reload")}</Button>
            )}
          </>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-3 rounded-lg bg-surface-muted p-3">
        <span id={keepLabel} className="min-w-0 flex-1 break-keep text-label font-semibold text-ink wrap-break-word">{formatMessage("workItems.transfer.keep", { channel: channel.name })}</span>
        <Switch checked={keep} onCheckedChange={setKeep} disabled={fixed} labelledBy={keepLabel} testId="work-transfer-keep" />
      </div>
    </ConfirmDialog>
  );
}
