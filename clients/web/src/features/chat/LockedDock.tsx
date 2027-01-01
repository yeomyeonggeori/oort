import { useEffect, useRef, type FormEvent } from "react";
import { Ban, Check, Copy } from "lucide-react";
import { cn } from "@/design/lib/cn";
import { useClipboardCopy } from "@/design/hooks/useClipboardCopy";
import { Button } from "@/design/ui/button";
import { useBlock } from "@/features/moderation/useBlock";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import "@/features/moderation/block.css";

export interface LockedDockProps {
  surface: "composer" | "thread-composer";
  directory: Directory;
  /** 막은 것이 나면 그 사람. 없으면 까닭을 모르는 잠긴 칸이다. */
  blockedPeerId: string | null;
  /** 방금 풀었고 문이 다시 답하기를 기다린다. 단추는 바쁜 채다. */
  releasing?: boolean;
  /** 쓰던 글. 버리지 않고 칸 위에 두고, 풀리면 칸으로 돌아온다. */
  unsent: string;
}

/**
 * 새 말을 할 수 없는 1:1의 칸 (ADR-0241 D6 · D11, 시안 「신고와 차단」 물음 5).
 *
 * 막힌 쪽은 한 문장뿐이다: 까닭도, 빨간 표시도 없다. 떠나거나 멈춘 사람과의 1:1도 글자까지 같다. 막은 쪽에만 이름과 「차단 풀기」가 선다.
 */
export function LockedDock({ surface, directory, blockedPeerId, releasing = false, unsent }: LockedDockProps) {
  const t = useFormatMessage();
  const box = useRef<HTMLDivElement>(null);
  // 쓰던 칸이 사라지며 초점을 잃었으면 이 자리가 받는다.
  useEffect(() => {
    if (document.activeElement === document.body) box.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div ref={box} tabIndex={-1} className={cn("composer-dock safe-area-bottom shrink-0 outline-none focus-visible:focus-ring")} data-composer-shell="" data-testid={`${surface}-locked`}>
      <div className="door-body" data-wide={surface === "composer" ? "" : undefined} data-dock-body="">
        {unsent.trim() !== "" && <Unsent text={unsent} />}
        {blockedPeerId === null ? (
          <p role="status" className="door-bar" data-locked="" data-testid="door-locked">{t("moderation.dm.locked")}</p>
        ) : (
          <Mine memberId={blockedPeerId} directory={directory} releasing={releasing} />
        )}
      </div>
    </div>
  );
}

function Mine({ memberId, directory, releasing }: { memberId: string; directory: Directory; releasing: boolean }) {
  const t = useFormatMessage();
  const { unblock, busy: sending, error } = useBlock(memberId);
  const busy = sending || releasing;
  const name = memberFor(directory, memberId)?.displayName ?? t("moderation.block.left");
  return (
    <>
      {error !== null && <p role="alert" className="pb-2 text-meta text-danger" data-testid="door-error">{error}</p>}
      <div className="door-bar" data-testid="door-mine">
        <Ban aria-hidden="true" className="size-4 shrink-0 text-danger" />
        <span className="min-w-0 flex-1 break-words">{t("moderation.block.done", { name })}</span>
        <Button type="button" size="sm" variant="secondary" busy={busy} onClick={unblock} data-testid="door-unblock">
          {t(busy ? "moderation.block.undoBusy" : "moderation.block.undo")}
        </Button>
      </div>
    </>
  );
}

function Unsent({ text }: { text: string }) {
  const t = useFormatMessage();
  const { copied, copy } = useClipboardCopy(text);
  const onSubmit = (event: FormEvent) => event.preventDefault();
  return (
    <form className="door-kept" data-testid="door-unsent" onSubmit={onSubmit}>
      <div className="min-w-0 flex-1">
        <p className="text-meta font-semibold text-ink-muted">{t("moderation.dm.unsent")}</p>
        <p className="line-clamp-6 select-text whitespace-pre-wrap break-words text-body">{text}</p>
      </div>
      <Button type="button" size="sm" variant="secondary" className="shrink-0" onClick={() => void copy()} data-testid="door-copy">
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {t(copied ? "directory.profile.copied" : "settings.copy.label")}
      </Button>
    </form>
  );
}
