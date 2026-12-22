import { describe, expect, it } from "vitest";
import { ApiError, type Channel } from "../../lib/api";
import { channelActionAvailability, channelActionItemsForSurface } from "./actionModel";
import { canArchiveChannel, canUnarchiveChannel, channelArchiveFailure } from "./archive";

// 채널 보관 문과 거절의 말 (ADR-0229 R19 · R22, #8100).
const live: Pick<Channel, "kind" | "archivedAtMs" | "isDefault"> = { kind: "public" };
const keys = (archived: boolean) =>
  channelActionItemsForSurface(
    "header",
    channelActionAvailability({ channel: { kind: "public", topic: "일정" }, selfRole: "owner", unreadCount: 0, canArchive: !archived, canRename: !archived, hasMemorySettings: true, archived }),
    { muted: false, copiedLink: false, copiedName: false },
    ((key: string) => key) as never
  ).map((item) => item.key);

describe("채널 보관", () => {
  it("관리자의 살아 있는 채널에만 보관이, 보관된 채널에만 되살리기가 선다", () => {
    expect(canArchiveChannel(live, "admin")).toBe(true);
    for (const role of ["member", "guest", undefined] as const) expect(canArchiveChannel(live, role)).toBe(false);
    expect(canArchiveChannel({ ...live, isDefault: true }, "owner")).toBe(false);
    expect(canArchiveChannel({ kind: "dm" }, "owner")).toBe(false);
    expect(canArchiveChannel({ ...live, archivedAtMs: 1 }, "owner")).toBe(false);
    expect(canUnarchiveChannel({ ...live, archivedAtMs: 1 }, "owner")).toBe(true);
    expect(canUnarchiveChannel({ ...live, archivedAtMs: 1 }, "member")).toBe(false);
    expect(canUnarchiveChannel(live, "owner")).toBe(false);
  });

  it("머리 메뉴: 살아 있으면 나가기 바로 위에 보관, 보관됐으면 주제만 남는다", () => {
    expect(keys(false)).toEqual(["topic", "rename", "mute", "memory", "archive", "leave"]);
    expect(keys(true)).toEqual(["topic"]);
  });

  it("서버의 거절을 까닭마다 가른다", () => {
    const kind = (status: number, code?: string) => channelArchiveFailure(new ApiError(status, "x", code)).kind;
    expect(kind(409, "default_channel_not_archivable")).toBe("defaultLocked");
    expect(kind(409, "channel_name_conflict")).toBe("nameTaken");
    expect(kind(409, "general_channel_locked")).toBe("generalLocked");
    expect([kind(404), kind(403), kind(429), kind(500)]).toEqual(["unavailable", "forbidden", "rateLimited", "generic"]);
  });
});
