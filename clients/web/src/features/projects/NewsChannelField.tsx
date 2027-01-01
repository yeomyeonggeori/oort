import { useId } from "react";
import { newsRoom, type NewsChannel } from "@momo/core/features/projects/news";
import { Button } from "@/design/ui/button";
import { ListboxSelect } from "@/design/ui/listbox-select";
import { useChannels } from "@/features/workspace/useWorkspace";
import { useFormatMessage } from "@/i18n/useFormatMessage";

// 시안 B의 한 칸. 선택한 채널을 저장하기 전에 볼 사람을 알린다.
export function NewsChannelField({ workspaceId, current, picked, onPick, busy, onDisconnect, onResume }: {
  workspaceId: string;
  current: NewsChannel;
  picked?: string;
  onPick: (id: string) => void;
  busy: boolean;
  onDisconnect: () => void;
  onResume: (id: string) => void;
}) {
  const format = useFormatMessage();
  const label = useId();
  const query = useChannels(workspaceId);
  const channels = query.groups.channels.filter(newsRoom);
  const linked = current.channel;
  const id = picked ?? linked?.channelId;
  const chosen = channels.find((channel) => channel.id === id);
  const stopped = current.stopped && id === linked?.channelId;
  const empty = !channels.length;
  const placeholder = query.isPending ? format("common.state.loading") : picked ? format("workItems.news.failed")
    : linked ? "#" + linked.name : current.linked ? format("workItems.news.hidden") : format("workItems.property.choose");
  return (
    <fieldset className="min-w-0">
      <legend id={label}>{format("workItems.news.channel")}</legend>
      <ListboxSelect
        value={id ?? ""}
        onValueChange={onPick}
        aria-labelledby={label}
        placeholder={placeholder}
        disabled={busy || empty}
        options={channels.map((channel) => ({ value: channel.id, label: "#" + channel.name + " · " + format(channel.kind === "public" ? "channels.create.public" : "channels.create.private") }))}
        data-testid="news-channel"
      />
      <div className="mt-1 grid gap-1 text-code text-ink-muted" aria-live="polite">
        {query.isError ? <div role="alert">{format("workItems.news.failed")} <Button type="button" size="sm" variant="ghost" onClick={() => void query.refetch()}>{format("common.action.retry")}</Button></div>
          : empty && !query.isPending && !current.linked ? <p>{format("workItems.news.empty")}</p> : null}
        {chosen && (
          <>
            <p>{format("workItems.news.audience")}</p>
            {chosen.kind === "public" && <p>{format("workItems.news.public")}</p>}
          </>
        )}
        {stopped && <p>{format("workItems.news.stopped")} · {format("workItems.news.reason")}</p>}
      </div>
      {current.linked && (
        <div className="mt-1 flex flex-wrap gap-1">
          {stopped && linked && (
            <Button type="button" size="sm" variant="secondary" disabled={busy || !chosen} onClick={() => onResume(linked.channelId)}>
              {format("workItems.news.resume")}
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" className="text-danger" disabled={busy} onClick={onDisconnect}>
            {format("workItems.news.disconnect")}
          </Button>
        </div>
      )}
    </fieldset>
  );
}

export function NewsChannelSummary({ current }: { current: NewsChannel }) {
  const format = useFormatMessage();
  return (
    <div className="grid gap-1 text-code">
      <b>{format("workItems.news.channel")}</b>
      {current.channel && <p className="truncate">#{current.channel.name} · {format(current.channel.kind === "public" ? "channels.create.public" : "channels.create.private")}</p>}
      {current.stopped && <p>{format("workItems.news.stopped")} · {format("workItems.project.archivedNow")}</p>}
    </div>
  );
}
