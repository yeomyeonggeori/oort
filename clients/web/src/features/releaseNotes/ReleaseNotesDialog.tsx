import { useEffect, useId, useRef, useState } from "react";
import { Check, Sparkles } from "lucide-react";
import {
  DESKTOP_SURFACE,
  itemKind,
  itemsForSurface,
  RELEASE_NOTE_ITEM_KINDS,
  type ReleaseNote,
} from "@momo/core/features/releaseNotes/model";
import { CHIP_CLASS } from "@/features/common/chip";
import { Button } from "@/design/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/design/ui/dialog";
import { useReleaseNotesMessages } from "./useReleaseNotesMessages";

// =============================================================================
// 업데이트 뒤 처음 열 때 한 번 뜨는 작은 「업데이트 소식」 (#4937, owner 10-31).
//
// 작게 둔다: 제목, 판 번호 배지와 공개일, 한 문장 요약, **이 화면(데스크탑)에서 보이는** 변화의 제목, 그리고 닫기와
// 「자세히 보기」. 제목은 「새로 생긴 것 / 고친 것」으로 묶고 항목마다 아이콘 한 칸을 둔다(#6083, 2026-11-20 시안 장면 3 추천안). 항목의 바뀐 점·써 보는 방법은 설정의 버전별 내용에 있다(「자세히 보기」가 거기로 간다).
//
// 제목은 네 개까지 보이고, 넘치면 목록 아래 「더 보기」가 나머지를 **그 자리에서** 펼친다(owner 11-04, #5298: 「그 밖에 N가지」로
// 접지 않는다). 다시 접지는 않는다: 단추는 펼치는 순간 사라지므로 초점이 <body>로 떨어지지 않게 처음 새로 선 항목이 받는다
// (Tab 순서에는 끼지 않고 프로그램만 옮긴다). 낭독은 그 항목부터 읽고, 아래로 이어서 나머지를 읽는다.
//
// 초점 링(#5307 L3): 링은 상자 안쪽 2px 로 그려져(`focus-ring`) 글자에 바로 붙은 상자는 링이 글자 가장자리를 긋는다. 링은 글자를 감싸는 줄 안 `span`이 받고, 그
// `span`은 좌우 8px 숨 쉴 자리를 안으로 갖는다(바깥 여백으로 되돌려 글자와 불릿의 자리는 그대로). 링은 목록 폭 전체가 아니라 글자를 따라 둥글게 선다.
// 간격은 고정 눈금(4·8·12 …)이다 — 반 칸(`px-1.5`)은 눈금에 없어 아무 스타일도 만들지 않는다(캡처로 잰 값이 0이었다).
// 「더 보기」는 390 폭에서 손가락 크기(44)로 자란다(`tap-target`: 폭 600 미만에서만).
//
// 처음 포커스는 단추가 아니라 대화상자 자신에게 둔다. 이 창은 사람이 부르지 않고 뜬다: 입력창에서 글을 치는
// 도중에 뜨면 첫 단추에 포커스가 가서 다음 Enter·Space가 그 단추를 눌러 버린다. 대화상자 자신이 포커스를 받으면
// 낭독은 제목과 요약을 읽고, 키는 아무것도 누르지 않는다. 닫기는 Esc와 「닫기」 단추다(이 집 대화상자는 구석 ✕가 없다).
// 이 파일은 그리기만 한다: 열고 닫는 시점과 「봤다」 기록은 `ReleaseNotesHost`가 진다.
// =============================================================================

/** 작은 창에 제목을 몇 줄까지 처음 보일까. 넘치는 것은 「더 보기」가 한 번에 펼친다. */
const SHOWN_TITLES = 4;

export function ReleaseNotesDialog({
  open,
  note,
  onClose,
  onDetails,
}: {
  open: boolean;
  note: ReleaseNote;
  onClose: () => void;
  onDetails: () => void;
}) {
  const { messages } = useReleaseNotesMessages();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const firstExtraRef = useRef<HTMLSpanElement | null>(null);
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const items = itemsForSurface(note, DESKTOP_SURFACE);

  // 눌린 「더 보기」는 펼치는 순간 사라진다: 초점이 <body>로 떨어지지 않게 처음 새로 선 항목이 받는다.
  useEffect(() => {
    if (expanded) firstExtraRef.current?.focus();
  }, [expanded]);

  // 접고 펼치는 「앞의 넷」은 소식의 차례(앞이 더 중요하다)로 센 넷이고, 보이는 것을 새로 생긴 것 → 고친 것으로 묶는다(#6083).
  // 펼친 뒤 처음 새로 선 항목(`index === SHOWN_TITLES`)이 초점을 받는다.
  const folded = items.length > SHOWN_TITLES && !expanded;
  const shown = (folded ? items.slice(0, SHOWN_TITLES) : items).map((item, index) => ({ item, index }));
  const groups = RELEASE_NOTE_ITEM_KINDS.map((kind) => ({
    kind,
    rows: shown.filter(({ item }) => itemKind(item) === kind),
  })).filter((group) => group.rows.length > 0);

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent
        ref={contentRef}
        className="gap-4 p-6"
        data-testid="release-notes-dialog"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current?.focus({ preventScroll: true });
        }}
      >
        {/* 머리: 제목 · 판 번호 배지 · 공개일(#6083, 시안 장면 3). 그림 자리는 두지 않는다. */}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <DialogTitle>{messages.formatMessage("releaseNotes.popup.title")}</DialogTitle>
          <span
            className={`${CHIP_CLASS} bg-signal-soft text-signal-text`}
            data-numeric
            data-testid="release-notes-dialog-version"
          >
            {note.version}
          </span>
          <span className="break-keep text-meta text-ink-muted" data-numeric data-testid="release-notes-dialog-date">
            {messages.formatMessage("releaseNotes.version.releasedOn", { date: note.releasedOn })}
          </span>
        </div>
        <DialogDescription className="break-keep">{messages.formatMessage(note.summary)}</DialogDescription>
        {shown.length > 0 ? (
          <div className="flex min-h-0 min-w-0 flex-col gap-1">
            {/* 짧은 창에서는 패널이 아니라 이 묶음이 스크롤한다(`dialog-panel`: 스크롤 상자는 호출부가 안에 둔다). */}
            <div
              id={listId}
              className="flex min-h-0 min-w-0 flex-col gap-4 overflow-y-auto"
              data-testid="release-notes-dialog-titles"
            >
              {groups.map((group) => (
                <section
                  key={group.kind}
                  aria-labelledby={`${listId}-${group.kind}`}
                  className="flex min-w-0 flex-col gap-2"
                  data-testid={`release-notes-group-${group.kind}`}
                >
                  <h3 id={`${listId}-${group.kind}`} className="text-meta font-semibold text-ink-muted">
                    {messages.formatMessage(group.kind === "fix" ? "releaseNotes.popup.groupFix" : "releaseNotes.popup.groupNew")}
                  </h3>
                  <ul className="flex min-w-0 flex-col gap-2">
                    {group.rows.map(({ item, index }) => {
                      const firstExtra = expanded && index === SHOWN_TITLES;
                      return (
                        <li key={item.id} className="flex min-w-0 items-start gap-3 break-keep text-body text-ink">
                          {/* 항목마다 아이콘 한 칸: 새로 생긴 것은 반짝임, 고친 것은 체크(소식에 항목별 그림이 없어 갈래로 고른다). */}
                          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-surface-muted text-ink-muted">
                            {group.kind === "fix" ? (
                              <Check aria-hidden="true" className="size-4" />
                            ) : (
                              <Sparkles aria-hidden="true" className="size-4" />
                            )}
                          </span>
                          <span
                            ref={firstExtra ? firstExtraRef : undefined}
                            tabIndex={firstExtra ? -1 : undefined}
                            className="-mx-2 min-w-0 rounded-sm px-2 font-semibold focus-visible:focus-ring"
                          >
                            {messages.formatMessage(item.title)}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </div>
            {folded ? (
              <Button
                variant="ghost"
                size="sm"
                className="tap-target ml-1 self-start"
                aria-expanded={expanded}
                aria-controls={listId}
                onClick={() => setExpanded(true)}
                data-testid="release-notes-dialog-more"
              >
                {messages.formatMessage("releaseNotes.popup.showMore")}
              </Button>
            ) : null}
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} data-testid="release-notes-close">
            {messages.formatMessage("releaseNotes.action.close")}
          </Button>
          <Button onClick={onDetails} data-testid="release-notes-details">
            {messages.formatMessage("releaseNotes.action.details")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
