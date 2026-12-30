import type { MessageService } from "../../i18n/types";
import type { AgentRunProgress } from "../../lib/api";

const SAID = {
  resting: "directory.waiting.resting",
  earlier_work: "directory.waiting.earlierWork",
  asking: "directory.waiting.asking",
} as const;

/**
 * 아직 받지 않은 부름의 까닭 한마디(ADR-0162 증보 22 WK9). 서버가 연결을 관리하는 사람에게만 주므로, 온 것이 곧 볼 수 있는 사람이라는
 * 뜻이다. 오지 않았거나 모르는 값이면 없다.
 */
export function waitingReasonText(
  { waitingReason }: Pick<AgentRunProgress, "waitingReason">,
  formatMessage: MessageService["formatMessage"]
): string | undefined {
  const key = SAID[waitingReason as keyof typeof SAID];
  return key && formatMessage(key);
}
