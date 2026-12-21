// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message, MessageAttachment } from "@momo/core/lib/api";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { act, renderHook } from "@testing-library/react";
import { clearAllDrafts, readDraft, useDraftFilled, writeDraft } from "@/features/chat/draftStore";
import { readSurface, resetAttachmentDraftsForTest, surfaceKey } from "@/features/attachments/draftStore";
import { returnRejectedToComposer } from "./rejectedToComposer";

// =============================================================================
// 거절된 글의 연필 「입력창으로」 (#6852 W-7): 글 · 인용 · 첨부가 입력창으로 돌아가고 줄이 지워진다. 쓰던 것은 덮지 않는다.
// 입력창의 실제 저장소(초안 · 첨부 트레이)로 잰다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000002";
const ME = "00000000-0000-7000-8000-0000000001ff";
const QUOTED = "0199eeee-0000-7000-8000-000000000777";
const PDF: MessageAttachment = { id: "0199cccc-0000-7000-8000-0000000000f1", name: "quote.pdf", mime: "application/pdf", sizeBytes: 48_213 };

function rejected(over: Partial<PendingMessage> = {}): PendingMessage {
  return {
    clientMsgId: "k-pencil",
    channelId: CH,
    authorMemberId: ME,
    body: "Friday release notes",
    createdAtMs: 1,
    sinceSeq: 10,
    status: "failed",
    replyToId: QUOTED,
    attachments: [PDF],
    ...over,
  };
}

const quoted = { id: QUOTED, channelId: CH, seq: 3, body: "the original" } as Message;

afterEach(() => {
  clearAllDrafts();
  resetAttachmentDraftsForTest();
});

describe("입력창이 찼나 (연필의 막힘)", () => {
  it("빈 ↔ 찬이 바뀔 때만 값이 바뀌고, 글자마다 다시 그리지 않는다", () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useDraftFilled(WS, CH);
    });
    expect(result.current).toBe(false);
    act(() => writeDraft(WS, CH, "h"));
    expect(result.current).toBe(true);
    const afterFirst = renders;
    act(() => writeDraft(WS, CH, "he"));
    act(() => writeDraft(WS, CH, "hel"));
    expect(renders).toBe(afterFirst);
    act(() => writeDraft(WS, CH, ""));
    expect(result.current).toBe(false);
  });
});

describe("거절된 글을 입력창으로", () => {
  it("글 · 첨부 · 인용이 입력창으로 돌아가고 줄은 그 뒤에 지워진다", () => {
    const setQuote = vi.fn();
    const discard = vi.fn();
    const ok = returnRejectedToComposer(rejected(), {
      workspaceId: WS,
      occupied: false,
      findQuoted: (id) => (id === QUOTED ? quoted : undefined),
      setQuote,
      discard,
    });
    expect(ok).toBe(true);
    expect(readDraft(WS, CH)).toBe("Friday release notes");
    const tray = readSurface(surfaceKey(WS, CH)).drafts;
    expect(tray.map((draft) => [draft.attachmentId, draft.status, draft.name])).toEqual([[PDF.id, "uploaded", "quote.pdf"]]);
    expect(setQuote).toHaveBeenCalledWith(quoted);
    expect(discard).toHaveBeenCalledWith("k-pencil");
  });

  it("입력창에 쓰던 것이 있으면 덮지도 지우지도 않는다", () => {
    writeDraft(WS, CH, "half written");
    const discard = vi.fn();
    const ok = returnRejectedToComposer(rejected(), { workspaceId: WS, occupied: true, findQuoted: () => quoted, setQuote: vi.fn(), discard });
    expect(ok).toBe(false);
    expect(readDraft(WS, CH)).toBe("half written");
    expect(readSurface(surfaceKey(WS, CH)).drafts).toEqual([]);
    expect(discard).not.toHaveBeenCalled();
  });

  it("첨부 트레이가 차 있으면(막힘 판정이 늦은 순간에도) 줄을 지우지 않는다 — 글을 잃지 않는다", () => {
    returnRejectedToComposer(rejected({ clientMsgId: "first", body: "" }), { workspaceId: WS, occupied: false, findQuoted: () => undefined, setQuote: vi.fn(), discard: vi.fn() });
    const discard = vi.fn();
    const ok = returnRejectedToComposer(rejected(), { workspaceId: WS, occupied: false, findQuoted: () => undefined, setQuote: vi.fn(), discard });
    expect(ok).toBe(false);
    expect(discard).not.toHaveBeenCalled();
    expect(readDraft(WS, CH)).toBe("");
  });

  it("첨부만 보낸 글은 첨부만, 인용한 글이 화면에 없으면 글 · 첨부만 돌아온다", () => {
    const setQuote = vi.fn();
    const discard = vi.fn();
    const ok = returnRejectedToComposer(rejected({ body: "" }), { workspaceId: WS, occupied: false, findQuoted: () => undefined, setQuote, discard });
    expect(ok).toBe(true);
    expect(readDraft(WS, CH)).toBe("");
    expect(readSurface(surfaceKey(WS, CH)).drafts).toHaveLength(1);
    expect(setQuote).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(1);
  });
});
