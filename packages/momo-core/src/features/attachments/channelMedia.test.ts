import { afterEach, describe, expect, it, vi } from "vitest";
import { createMessageService } from "../../i18n";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { ApiError } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import {
  CHANNEL_MEDIA_TOTAL_CAP,
  channelMediaVideoDuration,
  formatChannelMediaTotal,
  formatVideoDuration,
  groupChannelMediaByDay,
  isChannelMediaAbsent,
  isChannelMediaSurfaceEnabled,
  listChannelMedia,
  mergeChannelMediaPages,
  resetChannelMediaSurface,
  settleChannelMediaError,
  type ChannelMediaItem,
  type ChannelMediaPage,
} from "./channelMedia";

const ko = createMessageService({ messageLocale: "ko-KR", catalog: koCatalog }).formatMessage;
const en = createMessageService({ messageLocale: "en-US", catalog: enCatalog }).formatMessage;

function at(year: number, month: number, day: number, hour = 12, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

function item(
  id: string,
  opts: {
    seq?: number;
    messageId?: string;
    createdAtMs?: number;
    mime?: string;
    media?: ChannelMediaItem["attachment"]["media"];
    rootId?: string;
  } = {}
): ChannelMediaItem {
  return {
    attachment: {
      id,
      name: `${id}.jpg`,
      mime: opts.mime ?? "image/jpeg",
      sizeBytes: 120_000,
      ...(opts.media === undefined ? {} : { media: opts.media }),
    },
    message: {
      id: opts.messageId ?? `msg-${id}`,
      seq: opts.seq ?? 1,
      authorMemberId: "00000000-0000-7000-8000-000000000101",
      createdAtMs: opts.createdAtMs ?? at(2026, 12, 5, 14, 0),
      ...(opts.rootId === undefined ? {} : { rootId: opts.rootId }),
    },
  };
}

function installHost(): void {
  const session: SessionPort = {
    getAccessToken: () => "access-token",
    getRefreshToken: () => null,
    getPersistedSession: () => null,
    applyLogin: () => {},
    applyRotation: () => {},
    markAuthExpired: () => {},
    clearSession: () => {},
  };
  installCoreHost({
    apiBase: () => "https://oort.test",
    absoluteApiBase: () => "https://oort.test",
    buildMode: () => "test",
    session,
  });
}

afterEach(() => {
  resetChannelMediaSurface();
  vi.unstubAllGlobals();
  resetCoreHost();
});

// ---- AC1: 쪽 둘을 이어 받아도 줄이 겹치거나 빠지지 않아요 --------------------

describe("mergeChannelMediaPages (AC1: 쪽 이어 받기)", () => {
  it("쪽 둘을 커서로 이어 받아도 줄이 겹치거나 빠지지 않고 첫 쪽의 total · totalCapped를 지킨다", () => {
    const page1: ChannelMediaPage = {
      items: [
        item("att-5", { seq: 50, createdAtMs: at(2026, 12, 5, 15, 0) }),
        item("att-4", { seq: 40, createdAtMs: at(2026, 12, 5, 12, 0) }),
        item("att-3", { seq: 30, createdAtMs: at(2026, 12, 4, 18, 0) }),
      ],
      nextCursor: "cur-1",
      total: 5,
      totalCapped: false,
    };
    const page2: ChannelMediaPage = {
      items: [
        item("att-2", { seq: 20, createdAtMs: at(2026, 12, 4, 9, 0) }),
        item("att-1", { seq: 10, createdAtMs: at(2026, 12, 1, 10, 0) }),
      ],
      nextCursor: null,
    };

    const feed = mergeChannelMediaPages([page1, page2]);

    expect(feed.items.map((row) => row.attachment.id)).toEqual([
      "att-5",
      "att-4",
      "att-3",
      "att-2",
      "att-1",
    ]);
    expect(feed.nextCursor).toBeNull();
    expect(feed.total).toBe(5);
    expect(feed.totalCapped).toBe(false);
  });

  it("쪽 경계에 같은 첨부 id가(대소문자 달라도) 겹쳐 오면 한 번만 남기고 빠뜨리지 않는다", () => {
    const page1: ChannelMediaPage = {
      items: [
        item("00000000-0000-7000-8000-0000000000aa", { seq: 10 }),
        item("00000000-0000-7000-8000-0000000000bb", { seq: 9 }),
      ],
      nextCursor: "cur-1",
      total: 3,
      totalCapped: false,
    };
    const page2: ChannelMediaPage = {
      items: [
        // 대소문자가 다른 같은 첨부가 쪽 경계에 겹침
        item("00000000-0000-7000-8000-0000000000BB", { seq: 9 }),
        item("00000000-0000-7000-8000-0000000000cc", { seq: 8 }),
      ],
      nextCursor: null,
    };

    const feed = mergeChannelMediaPages([page1, page2]);

    expect(feed.items.map((row) => row.attachment.id)).toEqual([
      "00000000-0000-7000-8000-0000000000aa",
      "00000000-0000-7000-8000-0000000000bb",
      "00000000-0000-7000-8000-0000000000cc",
    ]);
  });

  it("한 글에 붙은 여러 첨부가 쪽 경계에 걸쳐 나뉘어 와도 전부 남긴다(attachment.id 기준)", () => {
    const sharedMsg = { messageId: "msg-multi", seq: 42, createdAtMs: at(2026, 12, 5, 11, 0) };
    const page1: ChannelMediaPage = {
      items: [
        item("att-c", sharedMsg),
        item("att-b", sharedMsg),
      ],
      nextCursor: "cur-mid-message",
      total: 3,
      totalCapped: false,
    };
    const page2: ChannelMediaPage = {
      items: [item("att-a", sharedMsg)],
      nextCursor: null,
    };

    const feed = mergeChannelMediaPages([page1, page2]);
    expect(feed.items.map((row) => row.attachment.id)).toEqual(["att-c", "att-b", "att-a"]);
  });

  it("첫 쪽의 totalCapped: true를 둘째 쪽을 이어 받은 뒤에도 유지한다", () => {
    const page1: ChannelMediaPage = {
      items: [item("att-2", { seq: 2 })],
      nextCursor: "cur-1",
      total: CHANNEL_MEDIA_TOTAL_CAP,
      totalCapped: true,
    };
    const page2: ChannelMediaPage = {
      items: [item("att-1", { seq: 1 })],
      nextCursor: "cur-2",
    };

    const feed = mergeChannelMediaPages([page1, page2]);
    expect(feed.total).toBe(5000);
    expect(feed.totalCapped).toBe(true);
    expect(feed.nextCursor).toBe("cur-2");
  });

  it("실제 listChannelMedia 두 호출을 커서로 이어 받아 합치면 빠짐과 겹침이 0이다", async () => {
    installHost();
    const ws = "00000000-0000-7000-8000-000000000001";
    const ch = "00000000-0000-7000-8000-000000000201";
    const responses = [
      {
        items: [
          item("att-4", { seq: 40, createdAtMs: at(2026, 12, 5, 10, 0) }),
          item("att-3", { seq: 30, createdAtMs: at(2026, 12, 4, 21, 0) }),
        ],
        nextCursor: "cursor-page-2",
        total: 4,
        totalCapped: false,
      },
      {
        items: [
          item("att-2", { seq: 20, createdAtMs: at(2026, 12, 4, 8, 0) }),
          item("att-1", { seq: 10, createdAtMs: at(2026, 12, 3, 9, 0) }),
        ],
        nextCursor: null,
      },
    ];
    let callCount = 0;
    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      if (callCount === 0) {
        expect(parsed.searchParams.has("cursor")).toBe(false);
      } else {
        expect(parsed.searchParams.get("cursor")).toBe("cursor-page-2");
      }
      const body = responses[callCount++];
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const p1 = await listChannelMedia(ws, ch, { limit: 2 });
    const p2 = await listChannelMedia(ws, ch, { limit: 2, cursor: p1.nextCursor });
    const feed = mergeChannelMediaPages([p1, p2]);
    const groups = groupChannelMediaByDay(ko, feed.items, at(2026, 12, 5, 18, 0));

    expect(feed.items.map((r) => r.attachment.id)).toEqual(["att-4", "att-3", "att-2", "att-1"]);
    expect(feed.total).toBe(4);
    expect(feed.nextCursor).toBeNull();
    // 12월 4일이 p1 끝(att-3)과 p2 시작(att-2)에 걸쳐 있지만 하나의 「어제」 묶음으로 합쳐진다.
    expect(groups.map((g) => ({ title: g.title, ids: g.items.map((r) => r.attachment.id) }))).toEqual([
      { title: "오늘", ids: ["att-4"] },
      { title: "어제", ids: ["att-3", "att-2"] },
      { title: "12월 3일", ids: ["att-1"] },
    ]);
  });

  it("빈 쪽 목록은 빈 피드를 돌려준다", () => {
    expect(mergeChannelMediaPages([])).toEqual({
      items: [],
      nextCursor: null,
      total: null,
      totalCapped: false,
    });
  });
});

// ---- 날짜 머리 묶기 -----------------------------------------------------------

describe("groupChannelMediaByDay", () => {
  const now = at(2026, 12, 5, 18, 0);

  it("오늘 · 어제 · 올해 · 다른 해의 날짜 머리로 묶고 한국어 · 영어 라벨과 절대 날짜 낭독 라벨을 만든다", () => {
    const rows = [
      item("t1", { seq: 5, createdAtMs: at(2026, 12, 5, 16, 0) }),
      item("t2", { seq: 4, createdAtMs: at(2026, 12, 5, 9, 0) }),
      item("y1", { seq: 3, createdAtMs: at(2026, 12, 4, 23, 59) }),
      item("m1", { seq: 2, createdAtMs: at(2026, 8, 3, 14, 0) }),
      item("o1", { seq: 1, createdAtMs: at(2025, 12, 31, 10, 0) }),
    ];

    const koGroups = groupChannelMediaByDay(ko, rows, now);
    expect(koGroups.map((g) => g.title)).toEqual(["오늘", "어제", "8월 3일", "2025년 12월 31일"]);
    expect(koGroups.map((g) => g.accessibleLabel)).toEqual([
      "2026년 12월 5일, 오늘",
      "2026년 12월 4일, 어제",
      "2026년 8월 3일",
      "2025년 12월 31일",
    ]);
    expect(koGroups[0].items.map((r) => r.attachment.id)).toEqual(["t1", "t2"]);
    expect(koGroups[3].segments).toEqual([
      { kind: "figure", text: "2025" },
      { kind: "prose", text: "년 " },
      { kind: "figure", text: "12" },
      { kind: "prose", text: "월 " },
      { kind: "figure", text: "31" },
      { kind: "prose", text: "일" },
    ]);

    const enGroups = groupChannelMediaByDay(en, rows, now);
    expect(enGroups.map((g) => g.title)).toEqual(["Today", "Yesterday", "8/3", "12/31/2025"]);
  });

  it("자정 경계(23:59와 00:01)는 2분 차이라도 다른 날짜 묶음으로 가른다", () => {
    const rows = [
      item("after-midnight", { seq: 2, createdAtMs: at(2026, 12, 5, 0, 1) }),
      item("before-midnight", { seq: 1, createdAtMs: at(2026, 12, 4, 23, 59) }),
    ];

    const groups = groupChannelMediaByDay(ko, rows, now);
    expect(groups).toHaveLength(2);
    expect(groups[0].dayKey).toBe("2026-12-5");
    expect(groups[1].dayKey).toBe("2026-12-4");
  });

  it("줄이 없으면 빈 배열을 돌려준다", () => {
    expect(groupChannelMediaByDay(ko, [], now)).toEqual([]);
  });
});

// ---- 영상 길이 표기 -----------------------------------------------------------

describe("channelMediaVideoDuration / formatVideoDuration", () => {
  it("유효한 영상 요약이 있는 video/* 첨부의 길이를 「0:42」 · 「1:01:01」 꼴로 표기한다", () => {
    expect(
      channelMediaVideoDuration({
        mime: "video/mp4",
        media: { kind: "video", durationMs: 42_000, width: 1280, height: 720, hasPoster: true },
      })
    ).toBe("0:42");
    expect(
      channelMediaVideoDuration({
        mime: "video/quicktime",
        media: { kind: "video", durationMs: 3_661_000, width: 1920, height: 1080, hasPoster: false },
      })
    ).toBe("1:01:01");
    expect(formatVideoDuration(59_999)).toBe("0:59");
  });

  it("요약이 없거나 범위 밖인 영상, 그리고 사진에는 null을 돌려준다(모르는 길이를 0:00으로 지어내지 않는다)", () => {
    expect(channelMediaVideoDuration({ mime: "video/mp4" })).toBeNull();
    expect(
      channelMediaVideoDuration({
        mime: "video/mp4",
        media: { kind: "video", durationMs: -1, width: 100, height: 100, hasPoster: false },
      })
    ).toBeNull();
    expect(
      channelMediaVideoDuration({
        mime: "image/jpeg",
        media: { kind: "image", width: 800, height: 600 },
      })
    ).toBeNull();
    // 사진 mime에 영상 요약이 실린 어긋난 와이어에도 길이 배지를 붙이지 않는다.
    expect(
      channelMediaVideoDuration({
        mime: "image/jpeg",
        media: { kind: "video", durationMs: 42_000, width: 800, height: 600, hasPoster: false },
      })
    ).toBeNull();
    expect(channelMediaVideoDuration(null)).toBeNull();
  });
});

// ---- 셈 상한(5,000개 이상) ----------------------------------------------------

describe("formatChannelMediaTotal", () => {
  it("totalCapped가 참이면 「5,000개 이상」(ko) · 「5,000+ items」(en) 꼴로 푼다", () => {
    expect(formatChannelMediaTotal(ko, 5000, true)).toBe("5,000개 이상");
    expect(formatChannelMediaTotal(en, 5000, true)).toBe("5,000+ items");
  });

  it("totalCapped가 거짓이면 정확히 5,000개라도 상한 문구 없이 정확한 개수로 푼다", () => {
    expect(formatChannelMediaTotal(ko, 5000, false)).toBe("5,000개");
    expect(formatChannelMediaTotal(en, 5000, false)).toBe("5,000 items");
    expect(formatChannelMediaTotal(ko, 12, false)).toBe("12개");
    expect(formatChannelMediaTotal(en, 1, false)).toBe("1 item");
    expect(formatChannelMediaTotal(ko, 0, false)).toBe("0개");
    expect(formatChannelMediaTotal(en, 0, false)).toBe("0 items");
  });

  it("개수가 없거나 음수 · 비유한 값이면 null을 돌려준다", () => {
    expect(formatChannelMediaTotal(ko, null, false)).toBeNull();
    expect(formatChannelMediaTotal(ko, undefined, true)).toBeNull();
    expect(formatChannelMediaTotal(ko, -1, false)).toBeNull();
    expect(formatChannelMediaTotal(ko, Number.NaN, false)).toBeNull();
  });
});

// ---- AC2: 서버가 길을 모를 때 표면 열쇠가 꺼짐이에요(세 상태 코드마다 시험 1건) --

describe("표면 열쇠 — 404 · 405 · 501 접기 (AC2)", () => {
  const WS_A = "00000000-0000-7000-8000-00000000000a";
  const WS_B = "00000000-0000-7000-8000-00000000000b";

  it("404(운영자 스위치 꺼짐 · 옛 서버)를 받으면 표면 열쇠가 꺼짐이다", () => {
    const err = new ApiError(404, "HTTP 404");
    expect(isChannelMediaSurfaceEnabled(WS_A)).toBe(true);
    expect(isChannelMediaAbsent(err)).toBe(true);
    expect(isChannelMediaSurfaceEnabled(WS_A, err)).toBe(false);

    expect(settleChannelMediaError(WS_A, err)).toBe(false);
    expect(isChannelMediaSurfaceEnabled(WS_A)).toBe(false);
    expect(isChannelMediaSurfaceEnabled(WS_A.toUpperCase())).toBe(false);
  });

  it("405(다른 메서드만 등록된 경로)를 받으면 표면 열쇠가 꺼짐이다", () => {
    const err = new ApiError(405, "Method Not Allowed");
    expect(isChannelMediaSurfaceEnabled(WS_A)).toBe(true);
    expect(isChannelMediaAbsent(err)).toBe(true);
    expect(isChannelMediaSurfaceEnabled(WS_A, err)).toBe(false);

    expect(settleChannelMediaError(WS_A, err)).toBe(false);
    expect(isChannelMediaSurfaceEnabled(WS_A)).toBe(false);
  });

  it("501(미구현)을 받으면 표면 열쇠가 꺼짐이다", () => {
    const err = new ApiError(501, "Not Implemented");
    expect(isChannelMediaSurfaceEnabled(WS_A)).toBe(true);
    expect(isChannelMediaAbsent(err)).toBe(true);
    expect(isChannelMediaSurfaceEnabled(WS_A, err)).toBe(false);

    expect(settleChannelMediaError(WS_A, err)).toBe(false);
    expect(isChannelMediaSurfaceEnabled(WS_A)).toBe(false);
  });

  it("양성 대조: 권한(401 · 403) · 잘못된 인자(400) · 속도 제한(429) · 5xx · 네트워크 실패는 표면 열쇠를 끄지 않는다", () => {
    const nonAbsentErrors: unknown[] = [
      new ApiError(400, "invalid cursor"),
      new ApiError(401, "unauthorized"),
      new ApiError(403, "active channel membership required"),
      new ApiError(429, "rate limited", undefined, 10),
      new ApiError(500, "internal error"),
      new ApiError(502, "bad gateway"),
      new ApiError(503, "service unavailable"),
      new NetworkError("timeout", 15_000),
      new NetworkError("unreachable", 15_000),
      new WireShapeError(),
      new Error("unexpected"),
      null,
    ];

    for (const err of nonAbsentErrors) {
      expect(isChannelMediaAbsent(err)).toBe(false);
      expect(isChannelMediaSurfaceEnabled(WS_A, err)).toBe(true);
      expect(settleChannelMediaError(WS_A, err)).toBe(true);
      expect(isChannelMediaSurfaceEnabled(WS_A)).toBe(true);
    }
  });

  it("한 워크스페이스의 접기가 다른 워크스페이스를 끄지 않고, resetChannelMediaSurface로 복원된다", () => {
    expect(settleChannelMediaError(WS_A, new ApiError(404, "HTTP 404"))).toBe(false);
    expect(isChannelMediaSurfaceEnabled(WS_A)).toBe(false);
    expect(isChannelMediaSurfaceEnabled(WS_B)).toBe(true);

    resetChannelMediaSurface(WS_A);
    expect(isChannelMediaSurfaceEnabled(WS_A)).toBe(true);
  });
});
