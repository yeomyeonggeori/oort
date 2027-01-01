import { useCallback, useSyncExternalStore } from "react";
import { ChevronRight, Circle, CircleCheck } from "lucide-react";
import { Link } from "react-router-dom";
import type { ProjectNews } from "@momo/core/features/projects/news";
import type { Message } from "@momo/core/lib/api";
import { itemPath } from "@/features/projects/paths";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { SystemLineFrame } from "./SystemLine";
import type { SystemLineBeside } from "./systemLineRows";

// Reading this as a team timeline on web and Tauri, density 7/10, motion 1/10.
export function ProjectNewsCard({ news, message, beside }: {
  news: ProjectNews;
  message: Pick<Message, "id" | "seq">;
  beside?: SystemLineBeside;
}) {
  const format = useFormatMessage();
  const subscribe = useCallback((notify: () => void) => news.watch(message.id, notify), [news, message.id]);
  const card = useSyncExternalStore(subscribe, () => news.read(message.id));
  const content = card && (
    <>
      {card.stageName === null
        ? <CircleCheck size={20} className="shrink-0 text-ok" role="img" aria-label={format("workItems.group.done")} />
        : <Circle size={20} className="shrink-0 text-icon" aria-hidden="true" />}
      <span className="grid min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <b className="truncate font-semibold" dir="auto">{card.title}</b>
          {card.stageName && <span className="truncate text-code text-ink-muted" dir="auto">{card.stageName}</span>}
        </span>
        {card.result && <span className="truncate text-code text-ink-muted" dir="auto">{card.result}</span>}
      </span>
      {card.item && <ChevronRight size={18} className="shrink-0 text-icon" aria-hidden="true" />}
    </>
  );
  return (
    <SystemLineFrame message={message} clearsToolbarBand beside={beside}>
      {!card ? <p className="text-center text-meta text-ink-muted">{format("workItems.news.fallback")}</p>
        : card.item ? (
          <Link to={itemPath(`project=${card.item.projectId}`, card.item.number)} className="project-news bg-surface press-instant-fill active:bg-surface-pressed hover:bg-surface-hover focus-visible:focus-ring">{content}</Link>
        ) : <div className="project-news bg-surface">{content}</div>}
    </SystemLineFrame>
  );
}
