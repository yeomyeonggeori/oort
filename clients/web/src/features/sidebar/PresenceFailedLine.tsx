import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { TriangleAlert } from "lucide-react";
import { PRESENCE_MENU_LABEL_KEY } from "@momo/core/features/presence/model";
import { OPEN_OVERLAY_SELECTOR, useEscapeLayer } from "@/design/ui/escapeLayer";
import { InlineBanner } from "@/features/common/States";
import { useFormatMessage } from "@/i18n/useFormatMessage";

/** 실패 한 줄과 그것이 기대는 자리 사이 틈(메뉴의 `sideOffset`과 같다). */
const FAILED_LINE_GAP = 8;
/** 창 가장자리에서 띄우는 여백(팝오버의 `collisionPadding`과 같다). */
const FAILED_LINE_EDGE = 8;
/** 접힌 사이드바에서 대화 판의 왼쪽 끝과 한 줄 사이. 판이 좁을 때 입력창 카드가 서는 자리와 같다(`composer-dock`). */
const FAILED_LINE_INSET = 24;

/**
 * 접힌 사이드바에서 한 줄이 기대는 입력창: 대화 영역의 입력창 가운데 가장 왼쪽(스레드 판의 입력창이 아니라 본 대화의 것).
 * 왼쪽 끝은 입력창 카드(`.composer-card`)에 맞추되 판에서 24를 넘지 않는다: 큰 창의 카드는 대화와 함께 가운데 서므로(#8126 ⑤) 거기까지 따라가면
 * 내 얼굴에서 멀어지고 마지막 말풍선을 덮는다. 아래 끝은 독(`[data-composer-shell]`) 위 끝 위에 둔다 — 독 안의 예약 배너 · 상태 줄 · 링크 카드도
 * 덮지 않게.
 */
function composerAnchor(): { left: number; top: number } | null {
  let best: { left: number; top: number } | null = null;
  for (const shell of document.querySelectorAll("[data-composer-shell]")) {
    const box = shell.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    const card = shell.querySelector(".composer-card")?.getBoundingClientRect();
    const anchor = { left: card && card.width > 0 ? Math.min(card.left, box.left + FAILED_LINE_INSET) : box.left, top: box.top };
    if (best === null || anchor.left < best.left) best = anchor;
  }
  return best;
}

/** 펼친 사이드바에서 한 줄이 기대는 위 끝: 프로필 줄 바로 위에 「업데이트」 줄이 서 있으면 그 줄(#8126), 없으면 프로필 줄. */
function profileStackTop(trigger: HTMLElement): number {
  const update = trigger.closest(".safe-area-bottom")?.querySelector(".update-entry");
  return (update ?? trigger).getBoundingClientRect().top;
}

/**
 * 상태를 못 바꿨을 때의 한 줄(#6082 수리 1회차, r1 코드 H3 · 화면 H1 · H2). 규격은 README 「프로필 메뉴」.
 *
 * - **자리.** 펼친 사이드바에서는 프로필 줄 위(줄의 왼쪽 끝에 맞춤), 「업데이트」 줄이 서 있으면 그 줄 위. 접힌 사이드바(레일
 *   아바타)에서는 레일 오른쪽 대화 영역 안, 입력창 위(타임라인 아래 가장자리). 입력창의 단추 줄 · 입력 칸 · 「업데이트」를 덮지 않는다.
 *   입력창이 없는 화면에서는 레일 아바타 오른쪽에 아래 끝을 맞춘다. `position: fixed`라 어떤 줄도 밀지 않는다.
 * - **닫히는 길은 넷뿐.** 「다시 시도」 성공 · 메뉴를 다시 열 때 · 포인터로 바깥을 누를 때 · 이 줄에 초점이 있을 때의 Esc.
 *   초점이 밖으로 나갔다고 닫지 않는다 — 실패는 몇 초 뒤에 올 수 있고 그때 사람은 다른 곳에 있다. 다른 창(⌘K 등) 안을
 *   누르는 것은 바깥 누름으로 세지 않는다: 그 창이 닫히며 초점을 돌려줄 자리가 사라지지 않게. 접힘에서 한 줄이 기대는
 *   입력창을 누르는 것도 세지 않는다(누른 뒤 글을 쓰기 시작하면 한 줄만 걷힌다).
 * - **초점.** 실패가 왔을 때 초점이 프로필 줄에 있으면 「다시 시도」로 옮긴다. 다른 곳이면 훔치지 않고, 문서 차례(=탭
 *   차례)가 프로필 줄 바로 앞이라 Shift+Tab 한 번으로 닿는다. 초점이 이 줄 안에 있는 채 걷히면 프로필 줄로 돌려준다.
 * - **Esc는 초점이 이 줄 안에 있을 때만 이 줄의 것이다**(`useEscapeLayer`): 입력창의 Esc는 입력창의 것이다.
 * - 접힌 사이드바에서 입력창에 글을 쓰기 시작하면 한 줄은 걷힌다(`onHide`). 실패는 남아서 레일 아바타의 설명이 계속 말한다.
 */
export function PresenceFailedLine({
  lineRef: ref,
  triggerRef,
  compact,
  retrying,
  takeFocus,
  onRetry,
  onDismiss,
  onHide,
}: {
  lineRef: RefObject<HTMLDivElement>;
  triggerRef: RefObject<HTMLButtonElement>;
  compact: boolean;
  retrying: boolean;
  takeFocus: () => boolean;
  onRetry: () => void;
  onDismiss: () => void;
  onHide: () => void;
}) {
  const formatMessage = useFormatMessage();
  const [focusInside, setFocusInside] = useState(false);

  useEscapeLayer(focusInside, () => {
    triggerRef.current?.focus();
    onDismiss();
  });

  // 자리: 칠하기 전에 잰다(한 프레임도 다른 자리에 보이지 않게).
  useLayoutEffect(() => {
    const line = ref.current;
    if (line === null) return;
    const place = () => {
      const row = triggerRef.current;
      if (row === null) return;
      const trigger = row.getBoundingClientRect();
      const composer = compact ? composerAnchor() : null;
      const width = line.offsetWidth;
      const height = line.offsetHeight;
      let left: number;
      let top: number;
      if (!compact) {
        left = trigger.left;
        top = profileStackTop(row) - FAILED_LINE_GAP - height;
      } else if (composer !== null) {
        left = composer.left;
        top = composer.top - FAILED_LINE_GAP - height;
      } else {
        left = trigger.right + FAILED_LINE_GAP;
        top = trigger.bottom - height;
      }
      left = Math.min(Math.max(FAILED_LINE_EDGE, left), Math.max(FAILED_LINE_EDGE, window.innerWidth - width - FAILED_LINE_EDGE));
      top = Math.min(Math.max(FAILED_LINE_EDGE, top), Math.max(FAILED_LINE_EDGE, window.innerHeight - height - FAILED_LINE_EDGE));
      // fixed 의 기준 상자가 창이 아닐 수 있다(변형된 조상). 0,0 에 놓아 기준을 재고 그만큼 뺀다.
      line.style.left = "0px";
      line.style.top = "0px";
      const origin = line.getBoundingClientRect();
      line.style.left = `${Math.round(left - origin.left)}px`;
      line.style.top = `${Math.round(top - origin.top)}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    if (triggerRef.current) observer.observe(triggerRef.current);
    // 한 줄이 서 있는 동안 「업데이트」 줄이 뜨거나 지면 프로필 묶음의 높이가 바뀐다.
    const stack = triggerRef.current?.closest(".safe-area-bottom");
    if (stack) observer.observe(stack);
    for (const node of document.querySelectorAll("[data-composer-shell]")) observer.observe(node);
    observer.observe(line);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [compact, ref, triggerRef]);

  // 처음 설 때: 사람이 프로필 줄에 있었으면 「다시 시도」로 옮긴다. 메뉴의 닫힘 정리(초점 덫 풀기)가 끝난 뒤에 옮긴다.
  useEffect(() => {
    if (takeFocus()) ref.current?.querySelector<HTMLElement>("button")?.focus();
    // 처음 설 때만 묻는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 초점이 이 줄 안에 있는 채 걷히면(「다시 시도」 성공) 프로필 줄로 돌려준다: 초점이 문서 맨 앞으로 떨어지지 않게.
  useLayoutEffect(() => {
    const line = ref.current;
    const trigger = triggerRef.current;
    return () => {
      if (line?.contains(document.activeElement)) trigger?.focus();
    };
  }, [ref, triggerRef]);

  // 포인터로 바깥을 누르면 걷는다. 다른 창 · 메뉴 안의 누름은 바깥으로 세지 않는다. 접힘에서 한 줄이 기대는 입력창을 누르는 것도
  // 세지 않는다: 그 자리의 약속은 「글을 쓰기 시작하면 한 줄만 걷히고 실패는 남는다」이고, 마우스로 쓰는 사람은 먼저 입력창을 누른다.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (ref.current?.contains(target)) return;
      if (target.closest(OPEN_OVERLAY_SELECTOR) !== null) return;
      if (compact && target.closest("[data-composer-shell]") !== null) return;
      onDismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [compact, onDismiss, ref]);

  // 접힌 사이드바: 입력창에 글을 쓰기 시작하면 한 줄을 걷는다(입력창 위에 계속 서 있지 않게).
  useEffect(() => {
    if (!compact) return;
    const onInput = (event: Event) => {
      if (event.target instanceof Element && event.target.closest("[data-composer-shell]") !== null) onHide();
    };
    document.addEventListener("input", onInput, true);
    return () => document.removeEventListener("input", onInput, true);
  }, [compact, onHide]);

  return (
    <div
      ref={ref}
      // 대화 상자가 아니라 떠 있는 안내 한 줄이다: `role="dialog"`로 서 있으면 「다른 대화 상자가 열려 있다」는 판정
      // (`OPEN_DIALOG_SELECTOR` — ? 단축키 도움말 등)이 이 줄이 걷힐 때까지 막혔다. 이름은 트리거와 같은 「내 상태」다.
      role="group"
      aria-label={formatMessage(PRESENCE_MENU_LABEL_KEY)}
      data-testid="presence-failed"
      data-placement={compact ? "composer" : "profile"}
      className="fixed top-0 left-0 layer-overlay-surface w-menu-wide rounded-lg border border-line bg-surface-raised text-ink shadow-lg motion-enter motion-reduce:animate-none"
      onFocus={() => setFocusInside(true)}
      onBlur={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setFocusInside(false);
        }
      }}
    >
      <InlineBanner
        quiet
        separator={false}
        icon={<TriangleAlert className="size-4 text-danger" />}
        message={formatMessage("presence.write.failedLine")}
        actionLabel={formatMessage("common.action.retry")}
        onAction={onRetry}
        actionBusy={retrying}
        actionClassName="tap-target"
        className="items-center gap-2 py-2 pr-2 pl-3 text-meta"
        testId="presence-failed-line"
      />
    </div>
  );
}
