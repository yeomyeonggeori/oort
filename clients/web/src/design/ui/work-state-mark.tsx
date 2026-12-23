import { Circle, CircleCheck, CircleDashed, CircleDot, MessageCircleQuestion, OctagonAlert, type LucideIcon } from "lucide-react";
import { WORK_STATE_KEY, type WorkState } from "@momo/core/features/workItems/workState";
import { cn } from "@/design/lib/cn";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// 업무의 상태 표시 여섯 (#8146, 규격: docs/design-system/work-parts.md 「상태 표시」). 뜻과 이름은 코어 `workState.ts`에 있고
// 여기는 그림과 색만 정한다. 모양이 여섯 다 달라서 색을 못 봐도 갈린다.
//
// 색은 셋만 뜻을 가진다: 주황 = 내 답이 필요함, 빨강 = 막힘, 파랑 = 하고 있음. 나머지 셋은 조용한 회색이다.
// 한 줄에 하나, 이름 바로 앞에 선다. 얼굴 모서리에는 붙이지 않는다.

const LOOK: Record<WorkState, { Icon: LucideIcon; className: string }> = {
  needsReply: { Icon: MessageCircleQuestion, className: "text-signal-text" },
  blocked: { Icon: OctagonAlert, className: "text-danger" },
  doing: { Icon: CircleDot, className: "text-agent" },
  // 아직인 둘은 옅다. 곁의 글자(「○○ 다음」 · 「맡길 수 있어요」)나 낭독 이름이 늘 함께 뜻을 말한다.
  waiting: { Icon: Circle, className: "text-icon opacity-60" },
  ready: { Icon: CircleDashed, className: "text-icon opacity-60" },
  done: { Icon: CircleCheck, className: "text-ink-muted" },
};

export function WorkStateMark({ state, named = false, className }: {
  state: WorkState;
  /** 곁에 상태를 말하는 글자가 없을 때 켠다. 낭독기가 상태의 이름을 읽는다. */
  named?: boolean;
  className?: string;
}) {
  const formatMessage = useFormatMessage();
  const { Icon, className: tone } = LOOK[state];
  const name = named ? { role: "img", "aria-label": formatMessage(WORK_STATE_KEY[state]) } : { "aria-hidden": true };
  return <Icon {...name} data-work-state={state} className={cn("size-4 shrink-0", tone, className)} />;
}
