// @vitest-environment jsdom
// 말풍선 꼴의 첨부 덩어리 (ADR-0189 증보 8 A-1 ~ A-4, #6992). 모서리 · 격자 자리는 코어 `attachmentLayout`이 정하고 화면은 그 px을
// `--att-*` 변수로 건넨다. 여기서는 그 값이 화면에 닿는 길을 잰다: 한 장의 표시 높이가 코어에 넘어가는지(빠지면 낮은 그림이 알약이 된다),
// 격자의 여섯 장 · 「+N」 · 넓은 첫 장 · 바깥 모서리, 파일 칸의 채움, 글 다음 덩어리의 맞닿는 모서리, 그리고 줄 꼴은 그대로인지.

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageAttachment } from "@momo/core/features/attachments/model";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import type { AttachmentBubble } from "./AttachmentList";

vi.mock("@/app/session", () => ({
  useSession: () => ({ workspaceId: "ws", connStatus: "connected" }),
}));
vi.mock("@/features/attachments/content", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/attachments/content")>();
  return { ...actual, useAttachmentPreview: () => ({ status: "ready", dataUrl: "data:image/png;base64,AAAA", retry: () => {} }) };
});

const { AttachmentList } = await import("./AttachmentList");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let koLocale: Awaited<ReturnType<typeof koreanLocale>>;
beforeAll(async () => {
  koLocale = await koreanLocale();
});
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const photo = (id: string, width = 4032, height = 3024) =>
  ({ id, name: "IMG_0001.jpg", mime: "image/jpeg", sizeBytes: 3_100_000, media: { kind: "image", width, height } }) as MessageAttachment;
const pdf = { id: "f1", name: "견적.pdf", mime: "application/pdf", sizeBytes: 9000 } as MessageAttachment;
const photos = (n: number) => Array.from({ length: n }, (_, i) => photo(`p${i}`));
const other: AttachmentBubble = { mine: false, position: "single", hasText: false };

function render(attachments: MessageAttachment[], bubble?: AttachmentBubble) {
  const list = createElement(AttachmentList, { channelId: "ch", attachments, ...(bubble ? { bubble } : {}) });
  act(() => root.render(createElement(LocaleProvider, { locale: koLocale, children: list as ReactElement })));
}
const all = (id: string) => [...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
/** 덩어리의 네 모서리 변수(왼위 · 오른위 · 오른아래 · 왼아래). */
const corners = (el: HTMLElement) => ["--att-tl", "--att-tr", "--att-br", "--att-bl"].map((name) => el.style.getPropertyValue(name));

describe("말풍선 꼴의 첨부 덩어리 (A-1 ~ A-4)", () => {
  it("A-1 한 장: 원본 높이가 아니라 줄어 선 규칙 상자 높이를 코어에 넘겨 반경이 그 1/4(800 × 80 → 400 × 40 → 10)이고, image-corner 대신 묶음 모서리 틀이다", () => {
    // 원본 높이(80)를 넘기면 1/4 = 20이 상한 18에 걸려 18px이 된다 — 상자가 원본보다 작게 서는 그림이라야 둘이 갈린다(#7009).
    render([photo("shrunk", 800, 80)], other);
    const [figure] = all("attachment-image");
    expect(corners(figure)).toEqual(["10px", "10px", "10px", "10px"]);
    expect(figure.querySelector("button")?.classList.contains("bubble-att-picture")).toBe(true);
    expect(figure.querySelector("img")?.classList.contains("bubble-att-picture")).toBe(true);
    expect(figure.querySelector("button")?.classList.contains("image-corner")).toBe(false);
    // 높은 그림(360 × 270)은 상한이 닿지 않아 큰 반경 18이다.
    render([photo("tall")], other);
    expect(corners(all("attachment-image")[0])).toEqual(["18px", "18px", "18px", "18px"]);
  });

  it("A-4 내 글 아래 낮은 사진: 글과 맞닿는 보낸 쪽 위만 4, 나머지는 높이 상한 10", () => {
    render([photo("low", 200, 40)], { mine: true, position: "single", hasText: true });
    expect(corners(all("attachment-image")[0])).toEqual(["10px", "4px", "10px", "10px"]);
    expect(host.querySelector("[data-testid=\"attachment-list\"]")?.hasAttribute("data-after-text")).toBe(true);
  });

  it("A-2 일곱 장: 여섯 칸만 서고 마지막 칸에 「+1」, 틈 2 격자, 바깥 모서리만 둥글다", () => {
    render(photos(7), other);
    const tiles = all("attachment-image");
    expect(tiles).toHaveLength(6);
    expect(host.querySelector("[data-testid=\"attachment-image-grid\"]")?.classList.contains("bubble-att-grid")).toBe(true);
    expect(all("attachment-image-more").map((el) => el.textContent)).toEqual(["+1"]);
    expect(tiles[5].querySelector("[data-testid=\"attachment-image-more\"]")).not.toBeNull();
    // 3열 두 줄: 첫 칸은 왼위만, 마지막 칸은 오른아래만, 가운데 칸은 0.
    expect(corners(tiles[0])).toEqual(["18px", "0px", "0px", "0px"]);
    expect(corners(tiles[4])).toEqual(["0px", "0px", "0px", "0px"]);
    expect(corners(tiles[5])).toEqual(["0px", "0px", "18px", "0px"]);
    // 숨은 장도 단추 이름의 「n/N」이 전체 수를 말한다.
    expect(tiles[5].querySelector("button")?.getAttribute("aria-label")).toContain("6/7");
  });

  it("A-2 2열 홀수 장은 첫 장이 두 칸이고, 내 3열 다섯 장의 덜 찬 줄은 보낸 쪽(오른쪽)에 붙는다", () => {
    render(photos(3), other);
    expect(all("attachment-image")[0].classList.contains("bubble-att-wide")).toBe(true);
    expect(all("attachment-image-more")).toHaveLength(0);
    render(photos(5), { mine: true, position: "single", hasText: false });
    expect(all("attachment-image").map((el) => [...el.classList].find((c) => c.startsWith("col-start-")))).toEqual([
      "col-start-1", "col-start-2", "col-start-3", "col-start-2", "col-start-3",
    ]);
  });

  it("A-3 파일 칸: 테두리 없는 중립 채움, 묶음 첫 자리면 보낸 쪽 아래 4", () => {
    render([pdf], { mine: false, position: "first", hasText: false });
    const [card] = all("attachment-card");
    expect(card.classList.contains("bubble-att-file")).toBe(true);
    expect(card.classList.contains("border-line")).toBe(false);
    expect(card.classList.contains("rounded-lg")).toBe(false);
    expect(corners(card)).toEqual(["18px", "18px", "18px", "4px"]);
  });

  it("A-4 글 → 사진 → 파일: 덩어리마다 위 보낸 쪽이 맞닿고 맨 아래 파일만 묶음 끝 모서리 18", () => {
    render([photo("tall"), pdf], { mine: false, position: "single", hasText: true });
    expect(corners(all("attachment-image")[0])).toEqual(["4px", "18px", "18px", "4px"]);
    expect(corners(all("attachment-card")[0])).toEqual(["4px", "18px", "18px", "18px"]);
  });

  it("줄 꼴(bubble 없음)은 지금 그대로: image-corner 틀 · 틈 4 격자 · 테두리 카드, 변수 없음", () => {
    render([...photos(7), pdf]);
    const tiles = all("attachment-image");
    expect(tiles).toHaveLength(7);
    expect(tiles[0].querySelector("button")?.classList.contains("image-corner")).toBe(true);
    expect(corners(tiles[0])).toEqual(["", "", "", ""]);
    expect(host.querySelector("[data-testid=\"attachment-image-grid\"]")?.classList.contains("gap-1")).toBe(true);
    expect(all("attachment-card")[0].classList.contains("border-line")).toBe(true);
  });
});
