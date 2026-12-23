import { cn } from "@/design/lib/cn";
import { ComettoMark } from "@/design/brand/ComettoMark";

/** 아직 멤버가 아닌 코메토의 얼굴. 부른 뒤 명부에 서는 얼굴과 같은 모서리다. */
export function ComettoTile({ className }: { className?: string }) {
  return (
    <span aria-hidden="true" className={cn("inline-flex size-6 shrink-0 overflow-hidden rounded-agent-face", className)}>
      <ComettoMark className="size-full object-cover" />
    </span>
  );
}
