import { Fragment, type ReactNode } from "react";
import { SLOT_MARKS } from "./messageSlots";

/** 표지(`SLOT_MARKS`)로 형식화한 사전 문장을 글 조각과 자리로 가른다. 자리 i는 `slots[i]`로 채운다. */
export function SlotText({ sentence, slots }: { sentence: string; slots: readonly ReactNode[] }) {
  const pieces: ReactNode[] = [];
  let text = "";
  for (const ch of sentence) {
    const slot = SLOT_MARKS.indexOf(ch as (typeof SLOT_MARKS)[number]);
    if (slot < 0) {
      text += ch;
      continue;
    }
    if (text) pieces.push(text);
    text = "";
    pieces.push(<Fragment key={`slot-${slot}`}>{slots[slot]}</Fragment>);
  }
  if (text) pieces.push(text);
  return <>{pieces}</>;
}
