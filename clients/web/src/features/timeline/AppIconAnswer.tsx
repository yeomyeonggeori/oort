import { Suspense, lazy, type ReactNode } from "react";
import type { Message, MessageAttachment } from "@momo/core/lib/api";
import type { Directory } from "@/features/workspace/useWorkspace";

export interface AppIconAnswerProps {
  message: Message;
  /** 후보 넷(코어 `myAppIconPicturesOf`). */
  pictures: MessageAttachment[];
  directory: Directory;
  /** 카드를 받지 못했을 때 서는 보통 그림. */
  fallback: ReactNode;
}

const Card = lazy(() => import("@/features/appIcon/AppIconMakeCard").catch(() => ({ default: (props: AppIconAnswerProps) => <>{props.fallback}</> })));

/** 앱 아이콘 후보 카드의 자리(#8158). 카드는 필요할 때 받고, 받는 동안은 비슷한 높이의 빈 틀이 선다. */
export function AppIconAnswer(props: AppIconAnswerProps) {
  return (
    <div className="mt-2">
      <Suspense fallback={<div className="h-pane" />}>
        <Card {...props} />
      </Suspense>
    </div>
  );
}
