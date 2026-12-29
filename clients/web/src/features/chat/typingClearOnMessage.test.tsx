// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageNewEvent, RealtimeHandle } from "@momo/core/lib/realtimeEvents";
import { useTimeline } from "@/features/timeline/useTimeline";
import { recordTyping, resetTyping, useTypists } from "./typingStore";

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    fetchMessages: vi.fn(async () => ({ messages: [], nextBefore: undefined })),
    fetchChannelPins: vi.fn(async () => []),
    fetchReactionSnapshot: vi.fn(async () => ({})),
    fetchMessageUnfurls: vi.fn(async () => ({})),
  };
});

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const ME = "00000000-0000-7000-8000-000000000101";
const AUTHOR = "00000000-0000-7000-8000-000000000102";
const OTHER = "00000000-0000-7000-8000-000000000103";
const MSG_ID = "0199aa11-0000-7000-8000-000000000011";

describe("새 글이 서면 작성 중을 같은 프레임에 걷는다 (웹)", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetTyping();
  });

  afterEach(() => {
    cleanup();
    resetTyping();
    vi.clearAllMocks();
  });

  // 고치기 전에는 message.new를 받아도 clearTyping을 부르지 않아 글이 선 뒤에도 그 사람의 작성 중이 남아 빨개진다.
  it("같은 방에 그 사람의 새 글이 서면 그 프레임에서 그 사람만 걷고 다른 사람의 작성 중은 남긴다", async () => {
    let onMessage: ((event: MessageNewEvent) => void) | undefined;
    const realtime = {
      subscribeChannel: vi.fn((_ws: string, _ch: string, handlers: { onMessage: (event: MessageNewEvent) => void }) => {
        onMessage = handlers.onMessage;
        return () => undefined;
      }),
    } as unknown as RealtimeHandle;

    const frames: Array<{ hasMessage: boolean; typists: string[] }> = [];
    const eligible = () => true;

    function Probe() {
      const timeline = useTimeline(realtime, WS, CH, ME);
      const typists = useTypists({ channelId: CH, myMemberId: ME, isEligible: eligible });
      frames.push({
        hasMessage: timeline.state.messages.some((m) => m.id === MSG_ID),
        typists,
      });
      return null;
    }

    render(<Probe />);
    await waitFor(() => expect(onMessage).toBeDefined());

    const now = Date.now();
    act(() => {
      recordTyping(
        {
          type: "ephemeral.typing",
          v: 1,
          ts: now,
          payload: { workspace_id: WS, channel_id: CH, member_id: AUTHOR, expires_at: now + 6_000 },
        },
        now
      );
      recordTyping(
        {
          type: "ephemeral.typing",
          v: 1,
          ts: now + 10,
          payload: { workspace_id: WS, channel_id: CH, member_id: OTHER, expires_at: now + 6_000 },
        },
        now
      );
    });
    expect(frames.at(-1)?.typists).toEqual([AUTHOR, OTHER]);

    frames.length = 0;
    act(() => {
      onMessage?.({
        type: "message.new",
        v: 1,
        ts: now + 20,
        seq: 1,
        payload: {
          id: MSG_ID,
          channel_id: CH,
          seq: 1,
          type: "text",
          body: "방금 보냈어요",
          author_member_id: AUTHOR,
          hlc_ts: now + 20,
          hlc_count: 0,
          created_at_ms: now + 20,
        },
      });
    });

    // 글이 선 프레임에 작성 중이 함께 보이는 중간 프레임이 없어야 한다.
    expect(frames.some((frame) => frame.hasMessage && frame.typists.includes(AUTHOR))).toBe(false);
    expect(frames.at(-1)).toEqual({ hasMessage: true, typists: [OTHER] });

    // 다른 사람의 작성 중은 시간이 지나도 그대로 남는다.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(frames.at(-1)?.typists).toEqual([OTHER]);
  });
});
