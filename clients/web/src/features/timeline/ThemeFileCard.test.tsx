// @vitest-environment jsdom

import { fireEvent } from "@testing-library/react";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import refusedThemeFileColors from "@momo/core/design/__fixtures__/themeFileColors.json";
import { APPEARANCE_STORAGE_KEY, reloadAppearanceForTest } from "@/design/theme";
import { installWebLocks, uninstallTabLocks } from "@/design/tabLockTestKit";
import { getUserThemes, reloadUserThemesForTest } from "@/design/userThemes";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import type { ThemeCardContext } from "./AttachmentList";

// 대화 안 세팅 카드(#6244, ADR-0186 C10-22 2 · 3 · C10-26 「공유 창 · 세팅 카드」 칸):
//   1. 같은 파일이면 단추로 보냈든 손으로 올렸든 같은 카드(이름 · 견본 · 단추)다. 판정은 바이트를 받은 뒤 하므로 두 길이 갈릴 곳이 없다.
//   2. 판정에 지거나(크기 · 색 · 깨진 글) 사람이 쓴 글이 아니면 평범한 파일 줄이고 견본 0 · 단추 0.
//   3. 「적용」은 가져오기 확인 창을 열 뿐이다(저장 · 모양 쓰기 0). 반출이 막힌 채널의 카드에는 적용 · 저장이 없다.

vi.mock("@/app/session", () => ({ useSession: () => ({ workspaceId: "ws", connStatus: "connected" }) }));
const bodies = new Map<string, string>();
/** 글로 푼(`text()`) 첨부 id. 실제 크기가 상한을 넘으면 풀지 않는다. */
const decoded: string[] = [];
const fetchAttachmentContent = vi.fn(async (_ws: string, _ch: string, id: string) => {
  const text = bodies.get(id);
  if (text === undefined) throw new Error("404");
  // jsdom의 Blob에는 `text()`가 없다: 브라우저와 같은 모양(크기 · 글)만 붙인다.
  return { size: new TextEncoder().encode(text).length, text: () => (decoded.push(id), Promise.resolve(text)) } as unknown as Blob;
});
vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  fetchAttachmentContent: (...args: [string, string, string]) => fetchAttachmentContent(...args),
}));

const { AttachmentList } = await import("./AttachmentList");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let koLocale: Awaited<ReturnType<typeof koreanLocale>>;
let host: HTMLDivElement;
let root: Root;
beforeAll(async () => {
  koLocale = await koreanLocale();
  await import("./ThemeFileCardBody");
}, 60_000);
beforeEach(() => {
  localStorage.clear();
  reloadAppearanceForTest();
  reloadUserThemesForTest();
  bodies.clear();
  fetchAttachmentContent.mockClear();
  decoded.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  uninstallTabLocks();
});

// 색 글자를 그대로 적지 않는다(웹 eslint의 raw color 규칙, `ThisSettingCard.test.tsx`와 같은 길).
const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase();
const sea = { format: "oort-theme", version: 1, id: "look", name: "바다 안개", extends: "oort:dawnsky", scheme: "dark", text: { density: "spacious" } };
// 받은 글은 계정 · 첨부마다 기억되므로(스크롤로 다시 그려도 다시 받지 않는다) 시험마다 첨부 id를 새로 낸다.
let serial = 0;
const att = (label: string, text: string, extra: { name?: string; sizeBytes?: number } = {}) => {
  serial += 1;
  const id = `${label}-${serial}`;
  bodies.set(id, text);
  return { id, name: extra.name ?? "바다 안개.oort-theme.json", mime: "application/json", sizeBytes: extra.sizeBytes ?? new TextEncoder().encode(text).length };
};
const person: ThemeCardContext = { authorKind: "human", authorName: "김도현", mine: false, exportBlocked: false };

function render(lists: { channelId: string; attachments: ReturnType<typeof att>[]; themeCard?: ThemeCardContext }[]) {
  act(() => {
    root.render(
      createElement(LocaleProvider, {
        locale: koLocale,
        children: lists.map((list, index) => (
          <div key={index} data-list={index}>
            <AttachmentList channelId={list.channelId} attachments={list.attachments} themeCard={list.themeCard} />
          </div>
        )),
      })
    );
  });
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

/** 카드 DOM에서 렌더마다 다른 id만 걷는다(메뉴 단추의 `aria-controls` · `id`). */
const shape = (node: Element | null) => node?.outerHTML.replace(/ (id|aria-controls)="[^"]*"/g, "") ?? null;

describe("세팅 카드", { timeout: 60_000 }, () => {
  it("같은 파일은 단추로 보낸 글이든 손으로 올린 글이든 같은 카드다(머리 · 이름 · 견본 · 단추)", async () => {
    const text = JSON.stringify(sea);
    render([
      { channelId: "ch", attachments: [att("by-button", text)], themeCard: person },
      { channelId: "ch", attachments: [att("by-hand", text)], themeCard: person },
    ]);
    await settle();
    const cards = [0, 1].map((index) => host.querySelector(`[data-list="${index}"] [data-testid="theme-file-card"]`));
    expect(cards.every((card) => card !== null)).toBe(true);
    expect(shape(cards[0])).toBe(shape(cards[1]));
    expect(cards[0]?.querySelector('[data-testid="theme-file-card-heading"]')?.textContent).toBe("김도현 님의 세팅");
    expect(cards[0]?.querySelector('[data-testid="theme-file-card-name"]')?.textContent).toBe("바다 안개");
    // 견본은 사진이 아니다: 그림 · 배경 주소 0, 변수는 엔진이 낸 색뿐이다.
    const swatch = cards[0]?.querySelector('[data-testid="theme-file-card-swatch"]');
    expect(swatch).not.toBeNull();
    expect(cards[0]?.querySelectorAll("img, picture, video, canvas").length).toBe(0);
    expect(cards[0]?.outerHTML).not.toMatch(/url\(|data:|blob:/);
  });

  it.each([
    ["강조색을 맞출 수 없는 파일", { attachments: () => [att("x", JSON.stringify({ ...sea, ...refusedThemeFileColors[0] }))], themeCard: person, fetches: 1, decodes: 1 }],
    ["깨진 파일", { attachments: () => [att("x", "{")], themeCard: person, fetches: 1, decodes: 1 }],
    ["메타데이터가 8,192바이트를 넘는 파일", { attachments: () => [att("x", JSON.stringify(sea), { sizeBytes: 8193 })], themeCard: person, fetches: 0, decodes: 0 }],
    ["실제 바이트가 상한을 넘는 파일(글로 풀지도 않는다)", { attachments: () => [att("x", JSON.stringify({ ...sea, pad: "x".repeat(8300) }), { sizeBytes: 600 })], themeCard: person, fetches: 1, decodes: 0 }],
    ["에이전트가 올린 파일", { attachments: () => [att("x", JSON.stringify(sea))], themeCard: { ...person, authorKind: "agent" }, fetches: 0, decodes: 0 }],
    ["쓴 이를 모르는 글의 파일", { attachments: () => [att("x", JSON.stringify(sea))], themeCard: { ...person, authorKind: null }, fetches: 0, decodes: 0 }],
  ] as const)("%s는 평범한 파일 줄이다(카드 · 견본 · 단추 0)", async (_label, scene) => {
    render([{ channelId: "ch", attachments: [...scene.attachments()], themeCard: scene.themeCard }]);
    await settle();
    expect(host.querySelector('[data-testid="theme-file-card"]')).toBeNull();
    expect(host.querySelector('[data-testid="theme-file-card-swatch"]')).toBeNull();
    expect(host.querySelector('[data-testid="attachment-card"]')).not.toBeNull();
    expect(fetchAttachmentContent).toHaveBeenCalledTimes(scene.fetches);
    expect(decoded).toHaveLength(scene.decodes);
  });

  it("「적용」은 가져오기 확인 창을 열 뿐이고 저장 · 모양 쓰기는 0이다", async () => {
    render([{ channelId: "ch", attachments: [att("a", JSON.stringify(sea))], themeCard: person }]);
    await settle();
    const before = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="theme-file-card-apply"]')?.click());
    await settle();
    expect(document.querySelector('[data-testid="this-setting-import-dialog"]')).not.toBeNull();
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(before);
  });

  it("⋯ › 「내 테마에 저장」은 확인 창을 거쳐 목록에 하나를 더하고 지금 모양은 그대로다", async () => {
    installWebLocks();
    render([{ channelId: "ch", attachments: [att("save", JSON.stringify({ ...sea, overrides: { dark: { band: hex(0x14, 0x1b, 0x2b), ink: hex(0xff, 0xff, 0xff) } } }))], themeCard: person }]);
    await settle();
    const before = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    const more = host.querySelector<HTMLButtonElement>('[data-testid="theme-file-card-more"]')!;
    act(() => {
      more.focus();
      fireEvent.keyDown(more, { key: "Enter" });
    });
    await settle();
    const item = document.querySelector<HTMLElement>('[data-testid="theme-file-card-save"]');
    expect(item).not.toBeNull();
    act(() => item?.click());
    await settle();
    const confirm = document.querySelector<HTMLButtonElement>('[data-testid="this-setting-import-apply"]');
    expect(confirm?.textContent).toBe("내 테마에 저장");
    expect(getUserThemes()).toHaveLength(0);
    await act(async () => confirm?.click());
    await settle();
    expect(getUserThemes().map((theme) => theme.name)).toEqual(["바다 안개"]);
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe(before);
  });

  it("고친 색이 없거나 사이드바 색뿐인 세팅의 카드에는 「내 테마에 저장」이 없다(적용은 있다)", async () => {
    render([
      { channelId: "ch", attachments: [att("plain", JSON.stringify(sea))], themeCard: person },
      { channelId: "ch", attachments: [att("band", JSON.stringify({ ...sea, overrides: { dark: { band: hex(0x14, 0x1b, 0x2b) } } }))], themeCard: person },
    ]);
    await settle();
    const cards = [...host.querySelectorAll('[data-testid="theme-file-card"]')];
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.querySelector('[data-testid="theme-file-card-apply"]')).not.toBeNull();
      expect(card.querySelector('[data-testid="theme-file-card-more"]')).toBeNull();
    }
  });

  it("반출이 막힌 채널의 카드 · 내가 건넨 카드에는 적용 · 저장 단추가 없다", async () => {
    render([
      { channelId: "ch", attachments: [att("blocked", JSON.stringify(sea))], themeCard: { ...person, exportBlocked: true } },
      { channelId: "ch", attachments: [att("mine", JSON.stringify(sea))], themeCard: { ...person, mine: true } },
    ]);
    await settle();
    const [blocked, mine] = [0, 1].map((index) => host.querySelector(`[data-list="${index}"] [data-testid="theme-file-card"]`));
    for (const card of [blocked, mine]) {
      expect(card).not.toBeNull();
      expect(card?.querySelectorAll('[data-testid="theme-file-card-apply"], [data-testid="theme-file-card-more"]').length).toBe(0);
    }
    expect(blocked?.querySelector('[data-testid="theme-file-card-blocked"]')).not.toBeNull();
    expect(mine?.querySelector('[data-testid="theme-file-card-heading"]')?.textContent).toBe("내가 건넨 세팅");
  });
});
