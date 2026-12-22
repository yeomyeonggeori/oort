import { useLayoutEffect, useRef, type RefObject } from "react";
import { Loader2 } from "lucide-react";
import type { Channel, RosterMember } from "@momo/core/lib/api";
import { idKey } from "@momo/core/features/workspace/directory";
import { cn } from "@/design/lib/cn";
import { InlineBanner } from "@/features/common/States";
import { dmPeer, memberFor, memberNameParts, type Directory } from "@/features/workspace/useWorkspace";
import { myPersonalAgent } from "@/features/work/personalAgentCalling";
import { DmAvatar, DmStatusText } from "./DmAvatar";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SIDEBAR_ROW_REST_CLASS } from "./SidebarRow";

// =============================================================================
// 아직 대화가 없는 내 개인 에이전트의 줄 (#8124, 시안 1-1 owner 확정 2026-12-22).
//
// 「에이전트」 묶음은 없다. 켜 둔 내 개인 에이전트도 사람과 똑같이 다이렉트 메시지에 서고, 누르면 그 자리에서
// 대화가 열린다(서버가 없으면 만들고 있으면 돌려준다, `useOpenDm`). 대화가 생기면 이 줄 대신 보통의 DM 줄이 선다.
//
// 「대화가 없다」는 **보이는** DM이 아니라 내 DM 전부로 판정한다: 목록에서 숨긴 대화의 에이전트가 이 줄로
// 되살아나면 숨기기가 무반응이 된다. 폰 홈의 `agentsWithoutDm`과 같은 규칙이다.
// 「나만」 표시는 달지 않는다. 나만 부를 수 있다는 것은 연 대화가 말한다(`emptyChannelCopy`의 `onlyMe`).
// =============================================================================

export function myAgentsWithoutDm(
  members: readonly RosterMember[],
  dms: readonly Channel[],
  directory: Directory,
  selfId: string
): RosterMember[] {
  // 게스트와 역할을 아직 모르는 사람에게는 내 에이전트의 길을 세우지 않는다(ADR-0193 D24 · D26).
  const role = memberFor(directory, selfId)?.role;
  if (role !== "owner" && role !== "admin" && role !== "member") return [];
  const mine = members.filter((member) => myPersonalAgent(member, selfId) !== null);
  if (mine.length === 0) return mine;
  const paired = new Set(
    dms.flatMap((channel) => {
      const peer = dmPeer(channel, directory, selfId);
      return peer ? [idKey(peer.id)] : [];
    })
  );
  return mine.filter((member) => !paired.has(idKey(member.id)));
}

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/**
 * 줄은 늘 구역의 맨 끝이라 목록이 차면 그 아래의 까닭이 스크롤 밖에 선다. 누른 줄과 함께 보이는 자리로 데려온다(#8219).
 *
 * 한 번으로는 모자란다(#8225): 바로 뒤에 사이드바 바닥의 연결 카드가 서면 목록이 그만큼 낮아지고, 스크롤은 그대로라 맨 끝의 까닭이
 * 다시 가려진다. 연결이 끊긴 때는 대화를 못 연 때와 자주 겹친다. 그래서 까닭이 선 동안 목록의 크기가 바뀌면 칠하기 전에 다시
 * 데려온다. 사람이 목록을 스스로 밀면 그때부터는 손대지 않는다.
 */
function useKeepInView(ref: RefObject<HTMLElement>, on: boolean): void {
  useLayoutEffect(() => {
    const item = ref.current;
    if (!on || item === null) return;
    const reveal = () => item.scrollIntoView?.({ block: "nearest" });
    reveal();
    let list = item.parentElement;
    while (list !== null && !/auto|scroll/.test(getComputedStyle(list).overflowY)) list = list.parentElement;
    if (list === null || typeof ResizeObserver === "undefined") return;
    const box = list;
    const sizes = new ResizeObserver(reveal);
    for (const part of [box, ...box.children]) sizes.observe(part);
    const hands = new AbortController();
    const release = () => {
      sizes.disconnect();
      hands.abort();
    };
    const listen = { passive: true, signal: hands.signal } as const;
    box.addEventListener("wheel", release, listen);
    box.addEventListener("touchmove", release, listen);
    box.addEventListener("keydown", (event) => SCROLL_KEYS.has(event.key) && release(), listen);
    // 스크롤 막대를 잡으면 누른 곳이 줄이 아니라 상자 자신이다.
    box.addEventListener("pointerdown", (event) => event.target === box && release(), listen);
    return release;
  }, [ref, on]);
}

export function SidebarAgentDmRow({
  member,
  directory,
  dim,
  opening,
  failed,
  nowMs,
  viewerMayAct,
  onOpen,
}: {
  member: RosterMember;
  directory: Directory;
  dim: boolean;
  opening: boolean;
  /** 방금 이 줄을 눌렀는데 대화를 열지 못했다. */
  failed: boolean;
  nowMs: number;
  viewerMayAct: boolean;
  onOpen: (member: RosterMember) => void;
}) {
  const formatMessage = useFormatMessage();
  const name = memberNameParts(directory, member.id, member.displayName);
  const itemRef = useRef<HTMLLIElement>(null);
  const rowRef = useRef<HTMLButtonElement>(null);
  useKeepInView(itemRef, failed);
  return (
    <li ref={itemRef}>
      <button
        ref={rowRef}
        type="button"
        data-sidebar-row=""
        data-testid="agent-dm-row"
        data-agent-id={idKey(member.id)}
        data-dim={dim ? "" : undefined}
        aria-busy={opening || undefined}
        className={SIDEBAR_ROW_REST_CLASS}
        onClick={() => {
          if (!opening) onOpen(member);
        }}
      >
        <span data-row-icon="" data-icon-kind="avatar" aria-hidden="true">
          <DmAvatar member={member} nowMs={nowMs} viewerMayAct={viewerMayAct} />
        </span>
        <span className="flex min-w-0 flex-1 items-baseline gap-1">
          <span className={cn("min-w-0 truncate", !dim && "text-agent")}>{name.name}</span>
          {name.handle ? (
            <span className="min-w-0 truncate text-meta text-ink-muted" data-row-handle="">
              {name.handle}
            </span>
          ) : null}
        </span>
        {opening ? (
          <Loader2 aria-hidden="true" className="spinner-busy ms-auto size-4 shrink-0 text-ink-muted" data-testid="agent-dm-opening" />
        ) : (
          <DmStatusText member={member} mayAct={viewerMayAct} nowMs={nowMs} />
        )}
      </button>
      {failed && (
        <InlineBanner
          message={formatMessage("sidebar.dms.openFailed")}
          actionLabel={formatMessage("common.action.retry")}
          onAction={() => {
            // 이 단추는 다시 여는 동안 사라진다. 캐럿은 줄이 받는다.
            rowRef.current?.focus();
            onOpen(member);
          }}
          separator={false}
          className="px-2"
          testId="agent-dm-error"
        />
      )}
    </li>
  );
}
