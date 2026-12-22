import { Command } from "cmdk";
import { itemClass } from "@/app/paletteItemClass";
import { ComettoTile } from "./ComettoTile";
import type { CallCometto } from "./useCallCometto";

/**
 * ⌘K의 「코메토 부르기」 한 줄 (#8182). 고르면 그 자리에서 부르고, 물음 · 까닭 · 결과도 이 줄이 말한다. 팔레트는 닫히지 않는다.
 * 줄의 오른쪽 글이 ↵가 할 일이다.
 */
export function CallComettoItem({ call }: { call: CallCometto }) {
  const offer = call.kind === "offer";
  return (
    <Command.Item
      role="option"
      className={itemClass}
      value="quick-ask-seat"
      data-testid="switcher-call-cometto"
      data-state={call.kind}
      aria-busy={call.kind === "calling" || undefined}
      forceMount
      onSelect={() => {
        if (call.action !== null || call.kind === "done") call.act();
      }}
    >
      <ComettoTile />
      <span role={offer ? undefined : "status"} className="min-w-0 truncate">
        {offer ? call.action : call.line}
      </span>
      {!offer && call.action !== null && (
        <span className="ml-auto shrink-0 text-meta text-ink-muted">{call.action}</span>
      )}
    </Command.Item>
  );
}
