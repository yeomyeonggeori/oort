import { useState, type ReactNode } from "react";
import { RespondingDots } from "@/features/agents/RespondingIndicator";
import { typingLineParts } from "@/features/chat/typingLineParts";
import { memberFor, type Directory } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { Avatar } from "./MessageRow";

// 한 번 점으로 섰던 칸만 펼친다. 가상화로 다시 그린 과거 글에는 재생하지 않는다.
export function TypingSlot({ waiting, children }: { waiting: boolean; children: ReactNode }) {
  const [startedWithDots] = useState(waiting);
  return (
    <div className="contents" data-typing-slot="" data-typing-grow={startedWithDots && !waiting ? "" : undefined}>
      {children}
    </div>
  );
}

// 목록이 재활용하거나 두 창에 함께 서도 낭독은 본문의 이 한 자리에서만 한다.
export function TypingAnnouncement({ names }: { names: string[] }) {
  const parts = typingLineParts(useFormatMessage(), names);
  return <span role="status" aria-atomic="true" className="sr-only" data-testid="typing-announcement">{parts?.label}</span>;
}

export function TypingFaces({ writers, directory }: { writers: readonly { id: string; name: string }[]; directory: Directory }) {
  const parts = typingLineParts(useFormatMessage(), writers.map(s => s.name));
  if (writers.length >= 3 && parts) {
    return (
      <span aria-hidden="true" className="flex min-w-0" data-testid="typing-summary">
        <span className="min-w-0 truncate">{parts.lead.map(p => p.text).join("")}</span>
        <span className="whitespace-pre" data-numeric>{parts.tail}</span>
      </span>
    );
  }
  return (
    <span aria-hidden="true" className="flex items-center gap-1" data-testid="typing-faces">
      {writers.map(({ id }) => (
        <Avatar key={id} member={memberFor(directory, id)} className="size-6 -ms-2 first:ms-0" faceSize={24} testId="typing-face" />
      ))}
      <RespondingDots human />
    </span>
  );
}
