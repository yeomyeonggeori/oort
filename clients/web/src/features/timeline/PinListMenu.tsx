import { useRef, type KeyboardEvent, type RefObject } from "react";
import { missingMemberLabelKey } from "@momo/core/features/workspace/directory";
import { cn } from "@/design/lib/cn";
import { Button } from "@/design/ui/button";
import { type DialogFocusTarget } from "@/design/ui/dialog";
import { menuRowClass } from "@/design/ui/dropdown-menu";
import { Popover, PopoverAnchor, PopoverContent } from "@/design/ui/popover";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useHiddenVerdict } from "@/features/moderation/hiddenContext";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { appNote } from "@momo/core/features/timeline/appVoice";
import {
  PIN_LIST_EMPTY_SENTENCE_KEY,
  PIN_LIST_FAILED_SENTENCE_KEY,
  pinExcerpt,
  pinList,
  pinListHeaderLabel,
  pinStampLabel,
  pinStampSegments,
  type PinListStatus,
  type PinMap,
} from "@momo/core/features/timeline/pins";

// =============================================================================
// 채널의 고정 목록 (이슈 #1112 · 후속 #1146).
//
// **왜 패널이 아니라 메뉴인가.** 이 표면에서 사람이 하는 일은 하나다 — 고정된
// 메시지를 골라 그 자리로 간다. 고르고 나면 이 표면은 사라져야 하고, 남아 있을
// 이유가 없다. 스레드·작업 세션 패널은 반대다: 거기서는 읽고 쓰고 머문다. 그래서
// 그 둘은 채널 옆의 열이고 서로 배타적으로 열리는데(ChatShell의
// `thread && !workPanelOpen`), 세 번째 열을 그 춤에 넣는 것은 이 기능이 지불할
// 이유가 없는 복잡도다. 헤더 버튼에 달린 메뉴는 열고, 고르고, 닫힌다.
//
// **클릭 = 원본 점프.** 새 항법을 만들지 않는다. `onJump`는 ChatShell이 인용
// 점프와 인박스 점프에 이미 쓰는 `watchForMessageId` 감시자를 그대로 태우고,
// 못 찾았을 때의 문장도 그 자리(`chat-anchor-missed`)에 이미 있다. 고정 목록이
// 자기만의 "못 찾았습니다"를 새로 그리면 같은 사실을 두 군데서 말하게 된다.
//
// 목록은 항상 이 채널의 것이다 — 스레드 답글이 고정돼 있어도 `seq`로 본류에
// 착지한다(서버가 답글도 같은 채널의 메시지로 저장한다).
//
// ## #1146 M2 — 못 불러온 목록은 「없다」고 말하지 않는다
//
// 1차는 `/pins` 가 실패해도 조용히 빈 지도로 남았고, 그래서 오프라인에서 이 메뉴를
// 연 사람은 「고정한 메시지가 없습니다」를 읽었다. 채널에 고정이 열 개 있어도.
// 그것은 느린 것이 아니라 **틀린 말을 하는 것**이고, 읽은 사람은 고정이 지워졌다고
// 결론 내린다. 이제 상태를 받아 세 가지를 갈라 그린다 — 그리고 실패한 목록에
// 프레임으로 들어온 항목이 있으면 **둘 다** 그린다(가진 것을 숨기지 않고, 모르는
// 것을 아는 척하지 않는다).
//
// ## #1149 M1 — 스켈레톤은 **보여줄 것이 없을 때만** 선다
//
// 「가진 것을 숨기지 않는다」를 실패에는 지켰고 **재시도에는 지키지 못했다.**
// `reloadPins()` 가 상태를 `loading` 으로 되돌리므로, 「다시 시도」를 누른 사람의
// 화면에서는 방금까지 읽던 항목들이 회색 막대 뒤로 사라졌다 — 그 항목들은 여전히
// 지도에 있고 여전히 참이다. 폰은 같은 순간에 목록을 그대로 두므로(`FlatList` 의
// `data` 는 상태와 무관하다) 한 제품의 두 화면이 같은 클릭에 다르게 답하고 있었다.
//
// 스켈레톤이 하는 말은 「곧 무언가 올 자리다」이고, 그 말이 필요한 것은 그 자리가
// **비어 있을 때**뿐이다. 이미 채워진 목록 위에서는 아무것도 알리지 않으면서 읽던
// 것을 가져간다.
// =============================================================================

/** 한 줄이 감당할 만큼만. 나머지는 원본에 있고, 한 번 누르면 거기로 간다. */
const EXCERPT_MAX_CHARS = 60;

export function PinListMenu({
  open,
  onOpenChange,
  anchorRef,
  opener,
  pins,
  status,
  directory,
  onJump,
  onRetry,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** ⋮ 단추에 붙어 열리는 기준점(#6680). */
  anchorRef: RefObject<HTMLElement | null>;
  /** Esc · 항목 선택으로 닫힐 때 초점이 돌아갈 단추(⋮). */
  opener?: DialogFocusTarget | null;
  pins: PinMap;
  /** 이슈 #1146 M2 — 빈 지도가 무엇을 뜻하는지 아는 유일한 값. */
  status: PinListStatus;
  directory: Directory;
  /** 원본으로 간다. ChatShell의 기존 앵커 기계를 그대로 탄다. */
  onJump: (messageId: string, seq: number) => void;
  /** 목록만 다시 읽는다(채널 전체가 아니라). 실패 문장 뒤의 행동. */
  onRetry: () => void;
}) {
  const formatMessage = useFormatMessage();
  const verdictOf = useHiddenVerdict();
  const contentRef = useRef<HTMLDivElement | null>(null);
  // 닫힐 때 ⋮ 단추로 초점을 돌려줄지 허용 목록으로 판정한다(#6680):
  // Esc와 항목 선택(점프)만 ⋮로 돌려주고, 바깥 클릭 · ⋮ 다시 누르기 · 채널 이동 같은
  // 프로그래밍 닫힘에서는 초점을 빼앗지 않는다.
  const returnFocusOnClose = useRef(false);
  const entries = pinList(pins);
  // **셀 자격이 있을 때만** 센다 (#1146 M2): 목록을 못 불러온 채로 「고정 3개」라고
  // 적으면, 목록 안에서 고친 거짓말이 이름표로 옮겨 갈 뿐이다.
  const headerRef = pinListHeaderLabel(entries.length, status);
  const label = formatMessage(headerRef.key, headerRef.values as never);
  // 메뉴가 열리는 순간의 시각. `Timeline`의 날짜 구분선이 쓰는 것과 같은 값이고
  // 같은 이유다 — 이 표면은 고르면 닫히므로 째깍이는 시계를 살 이유가 없다.
  const nowMs = Date.now();

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>("[data-pin-action]")
    );
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(current + 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(current <= 0 ? items.length : current) - 1]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange} modal={false}>
      <PopoverAnchor virtualRef={anchorRef} />
      <PopoverContent
        ref={contentRef}
        align="end"
        opener={opener}
        aria-label={label}
        data-testid="pin-list"
        data-pin-status={status}
        // 채널마다 상한이 100이므로 목록은 스스로 스크롤한다. 화면을 넘기는
        // 목록은 마지막 항목에 닿을 수 없다.
        className="max-h-pane w-pane popover-fit overflow-y-auto rounded-lg p-1"
        onOpenAutoFocus={(event) => {
          returnFocusOnClose.current = false;
          const first = contentRef.current?.querySelector<HTMLElement>("[data-pin-action]");
          if (first) {
            event.preventDefault();
            first.focus();
          }
        }}
        onEscapeKeyDown={() => {
          returnFocusOnClose.current = true;
        }}
        onCloseAutoFocus={(event) => {
          if (!returnFocusOnClose.current) {
            event.preventDefault();
            return;
          }
          returnFocusOnClose.current = false;
        }}
        onKeyDown={onListKeyDown}
      >
        {/* 실패는 목록 **위에** 선다. 가진 항목이 있어도 지우지 않는 이유는,
            프레임으로 들어온 그 항목들이 실제로 고정돼 있기 때문이다 — 목록이
            반쪽이라는 사실과 그 반쪽은 둘 다 참이다.

            배너는 칸막이를 갖지 않고(`separator={false}` — 가를 것이 자기
            버튼뿐이다), 칸막이는 **실패 블록 전체와 목록 사이**에 한 번 선다(#1149 M3). */}
        {status === "failed" && (
          <>
            <InlineBanner
              message={formatMessage(PIN_LIST_FAILED_SENTENCE_KEY)}
              separator={false}
              testId="pin-list-failed"
            />
            <div className="px-2 pb-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="tap-target"
                data-testid="pin-list-retry"
                data-pin-action=""
                onClick={onRetry}
              >
                {formatMessage("timeline.pinList.retry")}
              </Button>
            </div>
            {entries.length > 0 && (
              <div
                role="separator"
                data-testid="pin-list-divider"
                className="my-1 h-px bg-line"
              />
            )}
          </>
        )}
        {/* 스켈레톤은 **보여줄 것이 없을 때만** (이슈 #1149 M1 — 머리말). 재시도
            중에도 상태는 `loading` 이고, 그때 이미 가진 항목을 회색 막대로 덮으면
            「가진 것을 숨기지 않는다」가 재시도 한 번에 무너진다. */}
        {status === "loading" && entries.length === 0 ? (
          // 로딩은 **문장을 갖지 않는다.** 한 번의 REST 왕복이고, 「불러오는 중…」은
          // 대개 읽히기 전에 사라진다. 요점은 이 순간에 빈 문장(「없습니다」)을
          // 그리지 않는 것이다 — 그것이 1차가 로딩과 빈 상태를 구별하지 못해 하던
          // 거짓말의 절반이다. 앱의 로딩 어휘 그대로: 높이를 지키는 중립 막대이고
          // 반짝이지 않는다.
          <Skeleton ready={false} rows={2} />
        ) : entries.length === 0 ? (
          status === "failed" ? null : (
            <p
              className="px-2 py-2 text-meta text-ink-muted"
              data-testid="pin-list-empty"
            >
              {formatMessage(PIN_LIST_EMPTY_SENTENCE_KEY)}
            </p>
          )
        ) : (
          entries.map((entry) => {
            const hidden = verdictOf(entry.messageId, entry) !== null;
            const author = hidden ? null : memberFor(directory, entry.authorMemberId);
            const name = hidden ? "" : (author?.displayName ?? formatMessage(missingMemberLabelKey(directory)));
            // 가린 글은 언제 고정됐는지만 남는다(ADR-0241 D5). 누르면 그 글의 자리로 가고, 거기서 펼친다.
            const excerpt = hidden
              ? { empty: true, text: formatMessage("moderation.hidden.text") }
              : pinExcerpt(formatMessage, entry.body, EXCERPT_MAX_CHARS);
            return (
              <button
                key={entry.messageId}
                type="button"
                data-testid="pin-list-item"
                data-message-id={entry.messageId}
                data-pin-action=""
                // 항목 하나가 두 줄이다 — 누구의 어떤 말인지 한 줄에 넣으면 발췌가
                // 열 글자로 줄어 어느 메시지인지 알아볼 수 없다.
                className={cn(
                  menuRowClass({ layout: "stack" }),
                  "w-full text-left hover:bg-surface-hover"
                )}
                onClick={() => {
                  returnFocusOnClose.current = true;
                  onOpenChange(false);
                  onJump(entry.messageId, entry.seq);
                }}
              >
                <span className="flex w-full items-baseline gap-2 text-meta text-ink-muted">
                  <span className="min-w-0 truncate">{name}</span>
                  {/* **고정된 때**이지 쓰인 때가 아니다 (#1146 N1): 이 열이
                      목록의 정렬 근거이고, 다른 값을 그리면 정렬이 깨진 것처럼
                      보인다. 자릿폭 표지는 숫자에만 — 한글 음절이 함께 잡히면
                      「8월  5일」로 벌어진다(`divider.ts` 실측). */}
                  <span
                    className="ml-auto shrink-0"
                    data-testid="pin-list-stamp"
                    aria-label={pinStampLabel(formatMessage, entry.pinnedAtMs)}
                  >
                    {pinStampSegments(formatMessage, entry.pinnedAtMs, nowMs).map(
                      (segment, index) =>
                        segment.kind === "figure" ? (
                          <span key={index} data-numeric>
                            {segment.text}
                          </span>
                        ) : (
                          <span key={index}>{segment.text}</span>
                        )
                    )}
                  </span>
                </span>
                {/* 이 줄이 **누구의 말인가** (이슈 #1149 M4). */}
                <span
                  className={cn(
                    "w-full truncate text-body",
                    excerpt.empty ? "text-ink-muted" : "text-ink"
                  )}
                  data-testid="pin-list-excerpt"
                  data-app-voice={excerpt.empty ? "" : undefined}
                >
                  {excerpt.empty ? (
                    <>
                      <span aria-hidden="true">{appNote("")}</span>
                      {excerpt.text}
                    </>
                  ) : (
                    excerpt.text
                  )}
                </span>
              </button>
            );
          })
        )}
      </PopoverContent>
    </Popover>
  );
}
