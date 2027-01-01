import { authedRequest } from "../../lib/api";
import { record, WireShapeError } from "../../lib/wire";
import { newsChannelFromWire, ProjectNews } from "./news";

const headers = { "Content-Type": "application/json" };

export function projectNewsFor(workspaceId: string, channelId: string): ProjectNews {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/project-news/lookup`;
  return new ProjectNews(async (messageIds) => {
    const response = await authedRequest(path, {
      method: "POST", headers, cache: "no-store", body: JSON.stringify({ messageIds }),
    });
    return response.json<unknown>();
  });
}

export async function setNewsChannel(workspaceId: string, projectId: string, channelId: string | null) {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/news-channel`;
  const response = await authedRequest(path, {
    method: "PUT", headers, body: JSON.stringify({ channelId }),
  });
  const next = newsChannelFromWire(record(response.json<unknown>())?.newsChannel);
  if (!next || next.linked !== (channelId !== null)) throw new WireShapeError();
  return next;
}
