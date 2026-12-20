import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { applyReactionDelta, chipsFor, emptyReactions, toggleDirection, type ReactionMap } from "@momo/core/features/timeline/reactions";
import type { ReactionChangeSource } from "@momo/core/features/timeline/reactionMotion";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { ReactionChips } from "@/features/timeline/ReactionChips";
import { ingestReactionChange } from "@/features/timeline/reactionChipMotion";
import { holdScrollPosition, plainListHold } from "@/features/timeline/scrollHold";
import "@/lib/coreHost";
import "@/design/tokens.css";

// 반응 칩의 움직임(R-1 ~ R-4, #6847)을 실제 엔진에서 재는 하네스. 진짜 `ReactionChips` 와, 대화 목록이 반응 지도를 바꾸는 바로 그 문
// (`ingestReactionChange` — `useTimeline` 이 부르는 것)을 쓴다. 목록 상자는 대화 목록과 같은 `scrollHold` 가 붙든다(스크롤 중 신호).
// 시험은 `src/features/timeline/reactionChipMotion.browser.test.ts` 다.
//
//   ?rows=N   글 줄 수(기본 30). 목록 상자의 크기는 시험 쪽 문서의 style 이 정한다(높이 480px — 뒤쪽 줄은 화면 밖이다).

const ME = "11111111-2222-3333-4444-555555555555";
const messageId = (row: number) => `00000000-0000-4000-8000-${String(row).padStart(12, "0")}`;
const other = (n: number) => `aaaaaaaa-bbbb-cccc-dddd-${String(n).padStart(12, "0")}`;

export interface HarnessChange {
  row: number;
  emoji: string;
  action: "added" | "removed";
  /** "me" 이거나 다른 사람 번호. */
  member: "me" | number;
  source: ReactionChangeSource;
  /** 일어난 지 이만큼 지난 변화(기본 0). */
  ageMs?: number;
}

declare global {
  interface Window {
    rx: {
      apply: (changes: HarnessChange[]) => void;
      /** 내 손의 누름(대화 목록의 `toggleReaction` 과 같은 방향 판정). */
      toggle: (row: number, emoji: string) => void;
      remount: () => void;
      /** 대화를 열 때 · 다시 맞출 때처럼 지도를 문 밖에서 바로 바꾼다(`useTimeline` 의 스냅숏 합치기 · 다시 맞추기와 같은 길). */
      load: (changes: HarnessChange[]) => void;
      ready: boolean;
    };
  }
}

export function Harness({ rows }: { rows: number }) {
  const [map, setMap] = useState<ReactionMap>(emptyReactions);
  const [epoch, setEpoch] = useState(0);
  const mapRef = useRef(map);
  const scrollerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) return undefined;
    const hold = holdScrollPosition(scroller, plainListHold("data-message-id"));
    return () => hold.stop();
  }, []);
  useEffect(() => {
    const commit = (next: ReactionMap) => {
      mapRef.current = next;
      flushSync(() => setMap(next));
    };
    window.rx = {
      apply: (changes) => {
        let next = mapRef.current;
        for (const change of changes) {
          next = ingestReactionChange(
            next,
            {
              messageId: messageId(change.row),
              memberId: change.member === "me" ? ME : other(change.member),
              emoji: change.emoji,
              action: change.action,
            },
            change.source,
            Date.now() - (change.ageMs ?? 0)
          );
        }
        commit(next);
      },
      toggle: (row, emoji) => {
        const action = toggleDirection(mapRef.current, messageId(row), ME, emoji);
        commit(ingestReactionChange(mapRef.current, { messageId: messageId(row), memberId: ME, emoji, action }, "mine"));
      },
      remount: () => flushSync(() => setEpoch((n) => n + 1)),
      load: (changes) => {
        let next = mapRef.current;
        for (const change of changes) {
          next = applyReactionDelta(next, {
            messageId: messageId(change.row),
            memberId: change.member === "me" ? ME : other(change.member),
            emoji: change.emoji,
            action: change.action,
          });
        }
        commit(next);
      },
      ready: true,
    };
  }, []);
  const directory = makeDirectory([]);
  return (
    <div ref={scrollerRef} id="scroller" className="timeline-scroller">
      {Array.from({ length: rows }, (_, row) => (
        <div key={`${epoch}:${row}`} data-message-id={messageId(row)} data-testid="message-row" data-row={row} className="group">
          <p>글 {row}</p>
          <ReactionChips
            messageId={messageId(row)}
            chips={chipsFor(map, messageId(row), ME)}
            directory={directory}
            myMemberId={ME}
            onToggle={(emoji) => window.rx.toggle(row, emoji)}
            onOpenPicker={() => {}}
          />
        </div>
      ))}
    </div>
  );
}

async function mountReactionMotionHarness() {
  const query = new URLSearchParams(window.location.search);
  const rows = Number(query.get("rows") ?? 30);
  const locale = await koreanLocale();
  createRoot(document.getElementById("root")!).render(
    <LocaleProvider locale={locale}>
      <Harness rows={rows} />
    </LocaleProvider>
  );
}

void mountReactionMotionHarness();
