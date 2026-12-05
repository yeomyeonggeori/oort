import { afterEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  ApiError,
  CHANNEL_MEDIA_LIMIT_DEFAULT,
  CHANNEL_MEDIA_LIMIT_MAX,
  CHANNEL_MEDIA_TOTAL_CAP,
  channelMediaPageFromWire,
  listChannelMedia,
} from "./api";
import { WireShapeError } from "./wire";

// ADR-0151 증보 11 (#6370): 한 대화의 사진 · 동영상 목록(`GET …/channels/{ch}/attachments?kind=media`)
// 와이어 계약 시험. 무엇을 어디로 보내는지(필수 `kind=media`, 선택 `limit` · `cursor`, 경로 인코딩, 베어러)와
// 첫 쪽(`total` · `totalCapped`) · 둘째 쪽(키 생략) · `message.rootId?` · 깨진 응답 거부를 고정한다.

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
  vi.unstubAllGlobals();
  resetCoreHost();
});

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function wireItem(overrides: {
  attachmentId?: string;
  name?: string;
  mime?: string;
  sizeBytes?: number;
  media?: unknown;
  messageId?: string;
  seq?: number;
  authorMemberId?: string;
  createdAtMs?: number;
  rootId?: unknown;
} = {}) {
  return {
    attachment: {
      id: overrides.attachmentId ?? "00000000-0000-7000-8000-0000000000a1",
      name: overrides.name ?? "photo.jpg",
      mime: overrides.mime ?? "image/jpeg",
      sizeBytes: overrides.sizeBytes ?? 123_456,
      ...(overrides.media === undefined ? {} : { media: overrides.media }),
    },
    message: {
      id: overrides.messageId ?? "00000000-0000-7000-8000-0000000000m1",
      seq: overrides.seq ?? 10,
      authorMemberId: overrides.authorMemberId ?? "00000000-0000-7000-8000-000000000101",
      createdAtMs: overrides.createdAtMs ?? 1_796_400_000_000,
      ...(overrides.rootId === undefined ? {} : { rootId: overrides.rootId }),
    },
  };
}

describe("listChannelMedia", () => {
  it("exports OpenAPI defaults and caps (ADR-0151 증보 11 VD7 · VD8)", () => {
    expect(CHANNEL_MEDIA_LIMIT_DEFAULT).toBe(60);
    expect(CHANNEL_MEDIA_LIMIT_MAX).toBe(100);
    expect(CHANNEL_MEDIA_TOTAL_CAP).toBe(5000);
  });

  it("GETs …/attachments?kind=media with bearer auth and parses first-page total/totalCapped and optional rootId", async () => {
    installHost();
    const firstPageWire = {
      items: [
        wireItem({
          attachmentId: "att-2",
          name: "clip.mp4",
          mime: "video/mp4",
          sizeBytes: 5_000_000,
          media: { kind: "video", durationMs: 42_000, width: 1280, height: 720, hasPoster: true },
          messageId: "msg-2",
          seq: 20,
          rootId: "msg-root-1",
        }),
        wireItem({
          attachmentId: "att-1",
          name: "pic.png",
          mime: "image/png",
          sizeBytes: 250_000,
          media: { kind: "image", width: 800, height: 600 },
          messageId: "msg-1",
          seq: 19,
        }),
      ],
      nextCursor: "OpaqueCursor_AbC-123",
      total: 42,
      totalCapped: false,
    };
    const fetchMock = vi.fn(async () => json(firstPageWire));
    vi.stubGlobal("fetch", fetchMock);

    const page = await listChannelMedia(WS, CH);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://oort.test/v1/workspaces/${WS}/channels/${CH}/attachments?kind=media`);
    expect(init.method ?? "GET").toBe("GET");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer access-token");

    expect(page).toEqual({
      items: [
        {
          attachment: {
            id: "att-2",
            name: "clip.mp4",
            mime: "video/mp4",
            sizeBytes: 5_000_000,
            media: { kind: "video", durationMs: 42_000, width: 1280, height: 720, hasPoster: true },
          },
          message: {
            id: "msg-2",
            seq: 20,
            authorMemberId: "00000000-0000-7000-8000-000000000101",
            createdAtMs: 1_796_400_000_000,
            rootId: "msg-root-1",
          },
        },
        {
          attachment: {
            id: "att-1",
            name: "pic.png",
            mime: "image/png",
            sizeBytes: 250_000,
            media: { kind: "image", width: 800, height: 600 },
          },
          message: {
            id: "msg-1",
            seq: 19,
            authorMemberId: "00000000-0000-7000-8000-000000000101",
            createdAtMs: 1_796_400_000_000,
          },
        },
      ],
      nextCursor: "OpaqueCursor_AbC-123",
      total: 42,
      totalCapped: false,
    });
    expect("rootId" in page.items[0].message).toBe(true);
    expect("rootId" in page.items[1].message).toBe(false);
  });

  it("passes limit and opaque cursor on page 2, and leaves total/totalCapped omitted when absent", async () => {
    installHost();
    const fetchMock = vi.fn(async () =>
      json({
        items: [wireItem({ attachmentId: "att-0", messageId: "msg-0", seq: 5 })],
        nextCursor: null,
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const page2 = await listChannelMedia(WS, CH, { limit: 6, cursor: "OpaqueCursor_AbC-123" });

    const [url] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe(`/v1/workspaces/${WS}/channels/${CH}/attachments`);
    expect(parsed.searchParams.get("kind")).toBe("media");
    expect(parsed.searchParams.get("limit")).toBe("6");
    expect(parsed.searchParams.get("cursor")).toBe("OpaqueCursor_AbC-123");

    expect(page2.nextCursor).toBeNull();
    expect("total" in page2).toBe(false);
    expect("totalCapped" in page2).toBe(false);
    expect(page2.total).toBeUndefined();
    expect(page2.totalCapped).toBeUndefined();
  });

  it("omits cursor query param when cursor is null or empty string", async () => {
    installHost();
    const fetchMock = vi.fn(async () => json({ items: [], nextCursor: null, total: 0, totalCapped: false }));
    vi.stubGlobal("fetch", fetchMock);

    await listChannelMedia(WS, CH, { cursor: null });
    await listChannelMedia(WS, CH, { cursor: "" });

    for (const call of fetchMock.mock.calls) {
      const [url] = call as unknown as [string];
      expect(new URL(url).searchParams.has("cursor")).toBe(false);
    }
  });

  it("encodes workspaceId and channelId into the path", async () => {
    installHost();
    const fetchMock = vi.fn(async () => json({ items: [], nextCursor: null, total: 0, totalCapped: false }));
    vi.stubGlobal("fetch", fetchMock);

    await listChannelMedia("w/s", "c?h#1");

    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe("https://oort.test/v1/workspaces/w%2Fs/channels/c%3Fh%231/attachments?kind=media");
  });

  it("forwards AbortSignal so an already-aborted caller cancels the request", async () => {
    installHost();
    const controller = new AbortController();
    controller.abort();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal?.aborted).toBe(true);
      throw new DOMException("Aborted", "AbortError");
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(listChannelMedia(WS, CH, { signal: controller.signal })).rejects.toThrow();
  });

  it("drops an unknown or out-of-range media summary while keeping the attachment item", async () => {
    installHost();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          items: [
            wireItem({ attachmentId: "a1", media: { kind: "hologram", width: 100, height: 100 } }),
            wireItem({ attachmentId: "a2", media: { kind: "video", durationMs: 0, width: 100, height: 100, hasPoster: false } }),
          ],
          nextCursor: null,
          total: 2,
          totalCapped: false,
        })
      )
    );

    const page = await listChannelMedia(WS, CH);
    expect(page.items).toHaveLength(2);
    expect("media" in page.items[0].attachment).toBe(false);
    expect("media" in page.items[1].attachment).toBe(false);
  });

  it("rejects with ApiError carrying status on server refusals and plain-text 404/405/501", async () => {
    installHost();
    for (const status of [400, 403, 404, 405, 429, 500, 501]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          status === 404 || status === 405 || status === 501
            ? new Response("", { status })
            : json({ error: { message: "refused" } }, status)
        )
      );
      await expect(listChannelMedia(WS, CH)).rejects.toSatisfy(
        (err: unknown) => err instanceof ApiError && err.status === status
      );
    }
  });
});

describe("channelMediaPageFromWire", () => {
  it("throws WireShapeError when required fields or types are invalid", () => {
    const valid = wireItem();
    const invalidPayloads: unknown[] = [
      null,
      [],
      "not-an-object",
      { nextCursor: null }, // items missing
      { items: "not-array", nextCursor: null },
      { items: [], total: 0, totalCapped: false }, // nextCursor missing (undefined)
      { items: [], nextCursor: 123 },
      { items: [], nextCursor: null, total: -1 },
      { items: [], nextCursor: null, total: 1.5 },
      { items: [], nextCursor: null, total: "10" },
      { items: [], nextCursor: null, total: 10, totalCapped: "true" },
      { items: [null], nextCursor: null },
      { items: [{ attachment: { ...valid.attachment, id: "" }, message: valid.message }], nextCursor: null },
      { items: [{ attachment: { ...valid.attachment, sizeBytes: -5 }, message: valid.message }], nextCursor: null },
      { items: [{ attachment: valid.attachment, message: { ...valid.message, seq: -1 } }], nextCursor: null },
      { items: [{ attachment: valid.attachment, message: { ...valid.message, seq: 1.2 } }], nextCursor: null },
      { items: [{ attachment: valid.attachment, message: { ...valid.message, rootId: 42 } }], nextCursor: null },
    ];
    for (const payload of invalidPayloads) {
      expect(() => channelMediaPageFromWire(payload)).toThrow(WireShapeError);
    }
  });

  it("omits rootId when wire carries null or empty string", () => {
    const page = channelMediaPageFromWire({
      items: [
        wireItem({ attachmentId: "a1", rootId: null }),
        wireItem({ attachmentId: "a2", rootId: "" }),
      ],
      nextCursor: null,
    });
    expect("rootId" in page.items[0].message).toBe(false);
    expect("rootId" in page.items[1].message).toBe(false);
  });
});
