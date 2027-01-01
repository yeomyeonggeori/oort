import { useEffect, useRef, useState, type RefObject } from "react";
import { DayDivider } from "./MessageRow";
import { readTalkInsets } from "./talkInsets";

type Source =
  | { scroller: HTMLElement | null; items: readonly { kind: string; atMs?: number }[]; thread?: never; rootAt?: never }
  | { thread: RefObject<HTMLElement | null>; rootAt: number; scroller?: never; items?: never };

// 날짜 줄 자체가 가상 목록 밖으로 나간 경우에도 맨 위 칸의 배열 첨자로 그날을 찾는다.
function visibleDay(node: HTMLElement, source: Source): number | null {
  const edge = node.getBoundingClientRect().top + readTalkInsets(node).top;
  let day = source.rootAt ?? null;
  for (const divider of node.querySelectorAll<HTMLElement>("[data-day-at]")) {
    const box = divider.getBoundingClientRect();
    if (box.bottom <= edge) day = Number(divider.dataset.dayAt);
    else if (box.top < edge + box.height) return null;
    else break;
  }
  if (day !== null || !source.items) return day;
  const rows = node.querySelectorAll<HTMLElement>("[data-item-index][data-index]");
  const first = Array.from(rows).find(row => row.getBoundingClientRect().bottom > edge);
  for (let i = Number(first?.dataset.index); i >= 0; i--) {
    const item = source.items[i];
    if (item?.kind === "day") return item.atMs ?? null;
  }
  return null;
}

export function FloatingDay(source: Source) {
  const [day, setDay] = useState<number | null>(null);
  const current = useRef(source);
  current.current = source;
  const { scroller, thread } = source;
  useEffect(() => {
    const node = thread?.current ?? scroller;
    if (!node) return;
    let timer = 0;
    let frame = 0;
    let manual = false;
    const release = () => {
      manual = false;
      setDay(null);
    };
    const arm = () => {
      manual = true;
      window.clearTimeout(timer);
      timer = window.setTimeout(release, 1200);
    };
    const scroll = () => {
      if (!manual) return;
      arm();
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        setDay(visibleDay(node, current.current));
      });
    };
    const gestures = ["wheel", "touchmove", "pointerdown", "keydown"];
    for (const event of gestures) node.addEventListener(event, arm, { passive: true });
    node.addEventListener("scroll", scroll, { passive: true });
    return () => {
      window.clearTimeout(timer);
      if (frame) cancelAnimationFrame(frame);
      for (const event of gestures) node.removeEventListener(event, arm);
      node.removeEventListener("scroll", scroll);
    };
  }, [scroller, thread]);
  return day === null ? null : (
    <div className={`pointer-events-none absolute inset-x-0 layer-content-float ${thread ? "thread-day" : "talk-pill-top"}`} data-day-overlay="">
      <DayDivider atMs={day} nowMs={Date.now()} floating />
    </div>
  );
}
