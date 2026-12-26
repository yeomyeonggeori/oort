// @vitest-environment jsdom

import { act, createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { BEHIND_HEAD_COPY } from "@momo/core/features/memory/presentation";
import type { MemoryDigest, MemorySettings } from "@momo/core/features/memory/model";
import { wantsMissedSummary } from "@momo/core/features/memory/presentation";
import { MissedSummary } from "./MissedSummary";
import {
  CH,
  OTHER_CH,
  WS,
  byTestId,
  click,
  digest,
  flush,
  mount,
  page,
  settings,
  unmount,
  waitUntil,
} from "./memoryTestKit";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

const getMemorySettings = vi.hoisted(() => vi.fn());
const listMemoryDigests = vi.hoisted(() => vi.fn());
const listScrollingAround = vi.hoisted(() => vi.fn(() => false));

vi.mock("@/features/timeline/scrollHold", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/timeline/scrollHold")>()),
  listScrollingAround,
  SCROLLING_QUIET_MS: 0,
}));

vi.mock("@momo/core/features/memory/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/features/memory/api")>();
  return {
    ...actual,
    getMemorySettings: (...args: unknown[]) => getMemorySettings(...args) as unknown,
    listMemoryDigests: (...args: unknown[]) => listMemoryDigests(...args) as unknown,
  };
});

let ko: AppLocale;
beforeAll(async () => {
  ko = await koreanLocale();
});

beforeEach(() => {
  getMemorySettings.mockReset();
  listMemoryDigests.mockReset();
  getMemorySettings.mockResolvedValue(settings());
  listMemoryDigests.mockResolvedValue(page());
  listScrollingAround.mockReturnValue(false);
});
afterEach(unmount);

function card(onJump: (id: string, seq: number) => void = () => undefined, over = {}) {
  return createElement(MissedSummary, {
    workspaceId: WS,
    channelId: CH,
    lastReadSeq: 11,
    headSeq: 30,
    onJump,
    ...over,
  });
}

async function render(over = {}, onJump = vi.fn(), locale: AppLocale | undefined = ko) {
  const view = mount(card(onJump, over), { locale });
  // settings -> digests is a two-hop chain; settle until the card stands (or stays away).
  for (let i = 0; i < 20 && byTestId(view.host, "missed-summary-card") === null; i += 1) await flush();
  return { ...view, onJump, root: () => byTestId(view.host, "missed-summary-card") };
}

describe("놓친 대화 요약 카드 — 보여 줄 요약이 있을 때만 선다 (#8126)", () => {
  it.each<[string, () => void]>([
    ["설정을 읽는 중", () => getMemorySettings.mockReturnValue(new Promise(() => undefined))],
    ["요약을 읽는 중", () => listMemoryDigests.mockReturnValue(new Promise(() => undefined))],
    ["요약을 읽지 못함", () => listMemoryDigests.mockRejectedValue(new ApiError(500, "boom"))],
    ["설정을 읽지 못함", () => getMemorySettings.mockRejectedValue(new ApiError(500, "boom"))],
    ["기억 경로가 없는 서버", () => getMemorySettings.mockRejectedValue(new ApiError(404, "not found"))],
    ["요약할 것이 없음", () => listMemoryDigests.mockResolvedValue(page({ digests: [], summarizedThroughSeq: 30 }))],
    ["아직 요약 전", () => listMemoryDigests.mockResolvedValue(page({ digests: [], summarizedThroughSeq: 12 }))],
  ])("%s: 아무것도 그리지 않는다", async (_name, arrange) => {
    arrange();
    const { host } = await render();
    expect(host.innerHTML).toBe("");
  });

  it("요약 본문, 근거 수, 근거 링크를 그리고 서버가 준 것만 쓴다", async () => {
    const { host } = await render();
    expect(host.textContent).toContain("결제 오류는 재시도 큐를 늘려 해결하기로 했어요.");
    expect(host.textContent).toContain("대화 18개를 요약했어요");
    expect(host.querySelectorAll('[data-testid="missed-summary-evidence-link"]')).toHaveLength(2);
    // 클라이언트가 지어낸 요약 줄이 없다: 본문은 서버 문자열 하나다.
    expect(host.querySelectorAll('[data-testid="missed-summary-digest"]')).toHaveLength(1);
  });

  it("안 읽은 커서를 열 때 얼린 값으로 묻는다: sinceSeq 고정, sinceLastRead 없음", async () => {
    await render();
    expect(listMemoryDigests).toHaveBeenCalledTimes(1);
    const [ws, ch, options] = listMemoryDigests.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(ws).toBe(WS);
    expect(ch).toBe(CH);
    expect(options).toEqual({ sinceSeq: 11, limit: 10 });
    expect(options).not.toHaveProperty("sinceLastRead");
  });

  it("한 번도 읽지 않은 채널은 sinceSeq 0으로 묻는다", async () => {
    await render({ lastReadSeq: null });
    expect((listMemoryDigests.mock.calls[0] as unknown[])[2]).toEqual({ sinceSeq: 0, limit: 10 });
  });

  it("일부만 요약됨: 요약은 보이고 최근 구간이 빠졌다고 사실대로 덧붙인다", async () => {
    listMemoryDigests.mockResolvedValue(page({ summarizedThroughSeq: 26 }));
    const { host } = await render();
    expect(byTestId(host, "missed-summary-behind")?.textContent).toBe(BEHIND_HEAD_COPY);
  });

  it("따라잡았으면 덧붙임이 없고, 다시 만드는 중이라는 말은 어디에도 없다", async () => {
    const { host } = await render();
    expect(byTestId(host, "missed-summary-behind")).toBeNull();
    expect(host.textContent).not.toMatch(/다시 만드는/);
  });

  it.each<[string, Partial<MemorySettings>]>([
    ["꺼짐", { workspace: { enabled: false, paused: false, resetEpoch: 0 } }],
    ["멈춤", { channels: [{ channelId: CH, excluded: false, paused: true }] }],
  ])("%s: 아무것도 그리지 않고 요약을 요청하지도 않는다", async (_name, over) => {
    getMemorySettings.mockResolvedValue(settings(over));
    const { host } = await render();
    expect(host.innerHTML).toBe("");
    expect(listMemoryDigests).not.toHaveBeenCalled();
  });

  it("대화 목록이 굴러가는 동안에는 기다렸다가 멎으면 선다", async () => {
    listScrollingAround.mockReturnValue(true);
    const { host, root } = await render();
    expect(listMemoryDigests).toHaveBeenCalled();
    expect(host.innerHTML).toBe("");
    listScrollingAround.mockReturnValue(false);
    await waitUntil(() => root() !== null, "목록이 멎은 뒤의 카드");
  });

  it("방금 열린 목록이 줄 높이를 재는 동안에도 기다린다", async () => {
    const list = document.createElement("div");
    list.dataset.testid = "chat-timeline";
    list.innerHTML = '<div class="timeline-scroller"></div>';
    let height = 0;
    let measuring = true;
    Object.defineProperty(list.firstElementChild, "scrollHeight", { get: () => (measuring ? (height += 40) : height) });
    document.body.append(list);
    const { host, root } = await render();
    expect(listMemoryDigests).toHaveBeenCalled();
    expect(host.innerHTML).toBe("");
    measuring = false;
    await waitUntil(() => root() !== null, "높이가 멎은 뒤의 카드");
    list.remove();
  });

  it("닫으면 사라지고, 새 요약이 오면 다시 나온다", async () => {
    const { root, host, client } = await render();
    click(byTestId(host, "missed-summary-dismiss"));
    expect(root()).toBeNull();
    // 더 새로운 요약이 같은 방문 안에 도착하면 다시 보인다.
    const newer: MemoryDigest = digest({ id: "b", fromSeq: 31, toSeq: 44 });
    const key = ["memory", "digests", WS, CH, 11];
    act(() => {
      client.setQueryData(key, page({ digests: [digest(), newer], summarizedThroughSeq: 44 }));
    });
    await waitUntil(() => root() !== null, "새 요약 카드");
  });
});

describe("닫기", () => {
  it("닫은 뒤 같은 요약을 다시 읽어 와도 나오지 않는다", async () => {
    const { root, host, client } = await render();
    click(byTestId(host, "missed-summary-dismiss"));
    act(() => {
      client.setQueryData(["memory", "digests", WS, CH, 11], page({ digests: [digest({ body: "다시 읽은 같은 자리의 요약" })] }));
    });
    await flush();
    expect(root()).toBeNull();
  });

  it("닫은 뒤 알림 콜백을 부른다(초점을 돌려줄 자리)", async () => {
    const onDismissed = vi.fn();
    const view = mount(card(undefined, { onDismissed }), { locale: ko });
    for (let i = 0; i < 6; i += 1) await flush();
    click(byTestId(view.host, "missed-summary-dismiss"));
    expect(onDismissed).toHaveBeenCalledTimes(1);
  });

  it("근거 링크의 접근 이름은 보이는 글자로 시작한다", async () => {
    const { host } = await render();
    const link = byTestId(host, "missed-summary-evidence-link");
    expect(link?.getAttribute("aria-label")?.startsWith(link?.textContent ?? "?")).toBe(true);
  });
});

describe("근거 링크", () => {
  it("같은 채널의 근거는 타임라인 점프로 간다", async () => {
    const { host, onJump } = await render();
    const links = host.querySelectorAll('[data-testid="missed-summary-evidence-link"]');
    click(links[1]);
    expect(onJump).toHaveBeenCalledWith("00000000-0000-7000-8000-000000000302", 27);
  });

  it("다른 채널의 근거는 라우트 링크가 된다", async () => {
    listMemoryDigests.mockResolvedValue(
      page({
        digests: [
          digest({
            evidence: [{ messageId: "00000000-0000-7000-8000-000000000309", channelId: OTHER_CH, seq: 3 }],
          }),
        ],
      })
    );
    const { host, onJump } = await render();
    const link = byTestId(host, "missed-summary-evidence-link") as HTMLAnchorElement;
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toContain(OTHER_CH);
    expect(link.getAttribute("href")).toContain("msg=00000000-0000-7000-8000-000000000309");
    click(link);
    expect(onJump).not.toHaveBeenCalled();
  });

  it("근거 라벨에 시퀀스 번호를 쓰지 않고 순서 이름만 쓴다", async () => {
    const { host } = await render();
    const labels = [...host.querySelectorAll('[data-testid="missed-summary-evidence-link"]')].map(
      (el) => el.textContent
    );
    expect(labels).toEqual(["근거 1", "근거 2"]);
  });

  it("근거가 많으면 접어 두고 펼칠 수 있다", async () => {
    const many = Array.from({ length: 7 }, (_, index) => ({
      messageId: `00000000-0000-7000-8000-00000000${String(500 + index)}`,
      channelId: CH,
      seq: index + 1,
    }));
    listMemoryDigests.mockResolvedValue(page({ digests: [digest({ evidence: many })] }));
    const { host } = await render();
    expect(host.querySelectorAll('[data-testid="missed-summary-evidence-link"]')).toHaveLength(4);
    click(byTestId(host, "missed-summary-evidence-more"));
    expect(host.querySelectorAll('[data-testid="missed-summary-evidence-link"]')).toHaveLength(7);
  });
});

describe("이전 요약 접기", () => {
  it("요약이 둘을 넘으면 오래된 것은 접고 시간순으로 펼친다", async () => {
    const digests = [1, 2, 3, 4, 5].map((n) =>
      digest({ id: `d${n}`, fromSeq: n * 10, toSeq: n * 10 + 9, body: `요약 본문 ${n}` })
    );
    listMemoryDigests.mockResolvedValue(page({ digests: digests.reverse(), summarizedThroughSeq: 60 }));
    const { host } = await render();
    const shown = () =>
      [...host.querySelectorAll('[data-testid="missed-summary-digest"] p:first-child')].map(
        (el) => el.textContent
      );
    expect(shown()).toEqual(["요약 본문 4", "요약 본문 5"]);
    click(byTestId(host, "missed-summary-older"));
    expect(shown()).toEqual([
      "요약 본문 1",
      "요약 본문 2",
      "요약 본문 3",
      "요약 본문 4",
      "요약 본문 5",
    ]);
  });
});

describe("wantsMissedSummary", () => {
  const base = { provided: true, channelId: CH, unreadCount: 5, eligible: true };

  it("서버가 싣고 안 읽음이 다섯 이상일 때만 세운다", () => {
    expect(wantsMissedSummary(base)).toBe(true);
    expect(wantsMissedSummary({ ...base, unreadCount: 4 })).toBe(false);
    expect(wantsMissedSummary({ ...base, provided: false, unreadCount: 40 })).toBe(false);
    expect(wantsMissedSummary({ ...base, channelId: null, unreadCount: 40 })).toBe(false);
  });

  it("사람끼리의 DM처럼 서버가 요약하지 않는 방에는 세우지 않는다", () => {
    expect(wantsMissedSummary({ ...base, eligible: false, unreadCount: 40 })).toBe(false);
  });
});


// #7174: with the app in English the card carries no Hangul (text and attributes). Server content is
// ASCII here so the check sees only what the app writes.
describe("English missed-summary card (#7174)", () => {
  let en: AppLocale;
  beforeAll(async () => {
    en = await koreanLocale();
    await en.setPreference("en-US");
  });
  const many = Array.from({ length: 6 }, (_, index) => ({
    messageId: `00000000-0000-7000-8000-00000000${String(600 + index)}`,
    channelId: CH,
    seq: index + 1,
  }));
  const ascii = [1, 2, 3].map((n) =>
    digest({ id: `e${n}`, fromSeq: n * 10, toSeq: n * 10 + 9, body: `Summary ${n}`, evidence: many })
  );

  it("carries no Hangul", async () => {
    listMemoryDigests.mockResolvedValue(page({ digests: ascii, summarizedThroughSeq: 26 }));
    const { host } = await render({}, vi.fn(), en);
    expect(host.textContent).toContain("Summarized 18 messages");
    expect(byTestId(host, "missed-summary-behind")?.textContent).toBe("The most recent messages aren’t summarized yet.");
    expect(byTestId(host, "missed-summary-older")?.textContent).toBe("Show 1 earlier summary");
    expect(byTestId(host, "missed-summary-evidence-link")?.getAttribute("aria-label")).toBe("Source 1, go to the original message");
    click(byTestId(host, "missed-summary-older"));
    click(byTestId(host, "missed-summary-evidence-more"));
    expect(byTestId(host, "missed-summary-older")?.textContent).toBe("Hide earlier summaries");
    expect(host.innerHTML).not.toMatch(/\p{Script=Hangul}/u);
  });
});
