// =============================================================================
// 보내진 글의 시계가 180ms에 걸쳐 사라진다 (#6852, 시안 3판 ③ 「보내졌을 때 시계 · 점이 180ms에 걸쳐 사라져요」).
//
// 서버가 확정하면 대기 줄(`PendingRow`)은 다른 키의 새 줄(`MessageRow`)로 바뀐다 — 같은 컴포넌트가 아니라서 시계가 제자리에서 흐려질 수 없다.
// 그래서 확정으로 내려가는 대기 줄만, 내려가는 그 순간 서 있던 시계(점 포함)의 그림을 같은 화면 자리에 한 번 복제해 띄우고 `--motion-fast`로
// 흐리게 한 뒤 뗀다. 흐름 밖(`position: fixed`, 포인터 0, 낭독 0)이라 줄 높이 · 글 자리에 닿지 않는다. 동작 줄이기에서는 사다리가 0이라 곧바로 뗀다.
//
// 「확정으로 내려간다」는 보내기 줄 · 실시간 확정을 받는 훅(`useTimeline`)이 알린다(`noteSendConfirmed`). 지우기 · 대화 바꾸기로 내려가는 줄은
// 알림이 없어 흐려지지 않는다(그때는 시계가 곧바로 사라지는 것이 맞다).
// =============================================================================

/** 확정 알림을 들고 있는 시간(ms). 그 안에 줄이 내려가지 않으면(가상 목록 밖이라 그려지지 않던 줄) 버린다. */
const CONFIRM_NOTE_MS = 1_000;
/** 흐림이 끝났다는 사건이 오지 않아도(탭이 뒤에 있으면 애니메이션이 멈춘다) 이 시간 뒤에는 뗀다. */
const FADE_FALLBACK_MS = 400;

const confirmed = new Map<string, number>();

/** 이 글이 서버에 확정됐다: 곧 내려갈 대기 줄의 시계를 흐리게 사라지게 한다. */
export function noteSendConfirmed(clientMsgId: string, now: number = Date.now()): void {
  for (const [id, at] of confirmed) if (now - at > CONFIRM_NOTE_MS) confirmed.delete(id);
  confirmed.set(clientMsgId, now);
}

/**
 * 내려가는 대기 줄이 부른다. 확정 알림이 있고 시계가 서 있었으면 그 그림을 같은 화면 자리에 복제해 흐리게 한 뒤 떼고, 띄운 노드를 돌려준다.
 * 알림이 없거나(지우기 · 대화 바꾸기) 그릴 자리가 없으면 `null`.
 */
export function fadeConfirmedMark(clientMsgId: string, mark: HTMLElement | null, now: number = Date.now()): HTMLElement | null {
  const at = confirmed.get(clientMsgId);
  confirmed.delete(clientMsgId);
  if (at === undefined || now - at > CONFIRM_NOTE_MS || mark === null || !mark.isConnected) return null;
  const rect = mark.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const doc = mark.ownerDocument;
  const ghost = mark.cloneNode(true) as HTMLElement;
  // 복제본은 표시의 그림일 뿐이다: 시험 · 배치 규칙 · 초점 · 낭독이 이것을 줄의 표시로 읽지 않게 표지를 걷는다.
  ghost.removeAttribute("data-send-pending");
  ghost.removeAttribute("data-send-mark");
  for (const node of [ghost, ...Array.from(ghost.querySelectorAll("*"))]) {
    node.removeAttribute("data-testid");
    node.removeAttribute("tabindex");
    node.removeAttribute("role");
    node.removeAttribute("aria-label");
  }
  ghost.setAttribute("data-send-fade", "");
  ghost.setAttribute("aria-hidden", "true");
  ghost.style.setProperty("--send-fade-x", String(Math.round(rect.left * 100) / 100));
  ghost.style.setProperty("--send-fade-y", String(Math.round(rect.top * 100) / 100));
  ghost.style.setProperty("color", doc.defaultView?.getComputedStyle(mark).color ?? "");
  doc.body.append(ghost);
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    ghost.remove();
  };
  ghost.addEventListener("animationend", remove, { once: true });
  setTimeout(remove, FADE_FALLBACK_MS);
  return ghost;
}
