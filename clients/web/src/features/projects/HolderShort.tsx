import { memberFor, type Directory } from "@momo/core/features/workspace/directory";
import { uuidEq } from "@momo/core/lib/api";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { useHolderName, useNames } from "./workWords";

/**
 * 좁은 칸의 쥔 쪽. 「○○ 님의 도구」는 뒤가 잘리면 사람이 하는 것처럼 읽혀서 「도구」가 앞에 선다. 온 이름은 낭독에 남는다.
 */
export function HolderShort({ id, me, directory }: { id: string; me: string; directory: Directory }) {
  const formatMessage = useFormatMessage();
  const nameOf = useNames(directory);
  const whole = useHolderName(directory)(id);
  if (memberFor(directory, id)?.kind !== "human") return <span className="max-w-full truncate">{whole}</span>;
  return (
    <span className="max-w-full truncate">
      <span className="sr-only">{whole}</span>
      <span aria-hidden="true">{uuidEq(id, me) ? formatMessage("workItems.flow.toolMine") : formatMessage("workItems.flow.toolShort", { name: nameOf(id) })}</span>
    </span>
  );
}
