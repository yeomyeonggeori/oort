// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { DesktopDownloadError } from "@/lib/tauri";
import { koreanLocale } from "@/testing/koLocale";
import {
  clearDownloadHistory,
  createDownloadsStore,
  type DownloadsStore,
} from "@/features/downloads/downloadsStore";
import { bytes, fake, type Fake } from "@/features/downloads/downloadsTestKit";
import { ImageLightbox } from "./LazyImageLightbox";

// 창은 처음 열 때 받는다(#8029). 이 시험은 받은 뒤의 창을 본다.
beforeAll(() => ImageLightbox.preload());

// =============================================================================
// 이슈 #6674 (QA 시안 12-09 Q1 ① ~ ⑤): 파일 카드 · 사진 미리보기 · 라이트박스 내려받기.
//
// 재는 것 (제품의 해당 줄을 깨면 즉시 빨강이 되는 단정):
//   1. 받는 중(장면 ②): 카드 안에 `<progress>`와 진행률(첫 바이트 전 0% 금지 · 잰 값 42% · 저장 중)이 서고,
//      진행 막대는 절대 배치(`absolute bottom-0`)라 카드 높이/흐름 블록을 늘리지 않는다.
//   2. 다 받음 · 맥 앱(장면 ③): 「열기」 · 「Finder에서 보기」 · 저장 위치 한 줄이 서고 기존 `downloads.open`/`reveal`
//      명령을 셸 반환 이름으로 호출한다. 보안 경계: `.command`/`.svg`는 「열기」 0개(음성 대조), `.pdf`는 있음(양성 대조).
//   3. 다 받음 · 브라우저(장면 ④): 「내려받았어요」 표시만 서고 열기 · Finder에서 보기 · 저장 위치는 0개다.
//   4. 실패(장면 ⑤): 까닭 한 줄과 「다시 받기」가 서며 다시 받기가 재시도한다(404 등 불가 사유는 다시 받기 0개).
//   5. 맥 앱 재시작 복원: 파일이 있을 때(`probe: [true]`)만 완료가 돌아오고, 없을 때(`probe: [false]`)나 클릭 시
//      지워짐(`missing`) · 창 포커스 재확인에서 사라지면 처음 모습으로 돌아간다.
//   6. 사진 미리보기 ↔ 라이트박스 공용 상태: 한쪽에서 시작 · 진행 · 완료 · 실패한 상태가 다른 쪽에 즉시 반영된다.
//   7. 키보드 접근(`data-row-action` · 초점 유지) + 상태 전이당 화면 낭독 1회(진행 틱 · 재시작 복원 · 장 넘김 0회).
//   8. 영어 화면 한글 0 + 브라우저 세션 로그아웃 시 상태 정리.
// =============================================================================

const env = vi.hoisted(() => ({ tauri: false }));
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    get IS_TAURI() {
      return env.tauri;
    },
  };
});

vi.mock("@/app/session", () => ({
  useSession: () => ({ workspaceId: "ws-dalmuri", connStatus: "connected" }),
}));

const browserFetches = vi.hoisted(
  () =>
    [] as Array<{
      ws: string;
      ch: string;
      id: string;
      progress?: (loaded: number, total: number | null) => void;
      resolve: (blob: Blob) => void;
      reject: (error: unknown) => void;
    }>
);

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    fetchAttachmentContent: vi.fn(
      (
        ws: string,
        ch: string,
        id: string,
        _signal?: AbortSignal,
        progress?: (loaded: number, total: number | null) => void
      ) =>
        new Promise<Blob>((resolve, reject) => {
          browserFetches.push({ ws, ch, id, progress, resolve, reject });
        })
    ),
  };
});

vi.mock("./content", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./content")>();
  return {
    ...actual,
    useAttachmentPreview: () => ({
      status: "ready" as const,
      dataUrl: "data:image/png;base64,AAAA",
      retry: () => undefined,
    }),
  };
});

const { AttachmentList } = await import("../timeline/AttachmentList");
const { DownloadsStoreProvider, resetBrowserDownloadsForTest } = await import(
  "./attachmentDownloadStore"
);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PDF = {
  id: "att-budget",
  name: decodeURIComponent("2%EB%B6%84%EA%B8%B0%20%EC%98%88%EC%82%B0%EC%95%88.pdf"),
  mime: "application/pdf",
  sizeBytes: 1000,
};

const COMMAND_FILE = {
  id: "att-cmd",
  name: "setup.command",
  mime: "application/octet-stream",
  sizeBytes: 512,
};

const HASH_PDF = {
  id: "att-hash",
  name: "geGngQxZ3pLmK9aVbT2wRq-pQ.pdf",
  mime: "application/pdf",
  sizeBytes: 2048,
};

const PHOTO = {
  id: "att-photo-1",
  name: decodeURIComponent("%EC%8B%9C%EC%95%88.png"),
  mime: "image/png",
  sizeBytes: 2000,
};

const PHOTO_2 = {
  id: "att-photo-2",
  name: decodeURIComponent("%EB%91%98%EC%A7%B8.png"),
  mime: "image/png",
  sizeBytes: 2000,
};

let koLocale: Awaited<ReturnType<typeof koreanLocale>>;
let host: HTMLDivElement;
let root: Root;
let f: Fake;
let store: DownloadsStore;

beforeAll(async () => {
  koLocale = await koreanLocale();
  HTMLElement.prototype.scrollIntoView = () => undefined;
});

beforeEach(() => {
  env.tauri = false;
  browserFetches.length = 0;
  resetBrowserDownloadsForTest();
  f = fake();
  store = createDownloadsStore(f.deps);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => "blob:http://localhost/download-1"),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: vi.fn(),
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
});

afterEach(async () => {
  // content.ts의 setTimeout(URL.revokeObjectURL, 0) 틱을 끝낸 뒤 정리한다.
  await new Promise((resolve) => setTimeout(resolve, 0));
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  resetBrowserDownloadsForTest();
  vi.restoreAllMocks();
  Reflect.deleteProperty(URL, "createObjectURL");
  Reflect.deleteProperty(URL, "revokeObjectURL");
});

function renderAttachments(
  attachments: Parameters<typeof AttachmentList>[0]["attachments"],
  options: { locale?: "ko" | "en"; desktopStore?: DownloadsStore } = {}
): void {
  const inner = (
    <DownloadsStoreProvider store={options.desktopStore ?? store}>
      <AttachmentList channelId="ch-design" attachments={attachments} />
    </DownloadsStoreProvider>
  );
  act(() => {
    root.render(
      options.locale === "en" ? inner : <LocaleProvider locale={koLocale}>{inner}</LocaleProvider>
    );
  });
}

const q = <T extends Element = HTMLElement>(selector: string, scope: ParentNode = document.body) =>
  scope.querySelector<T>(selector);

const hover = (el: Element | null) =>
  act(() => {
    el?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("파일 카드 내려받기 — 장면 ① ~ ⑤ (#6674)", () => {
  it("받는 중(장면 ②): 진행 막대와 진행률이 서고(0% 금지), 절대 배치 막대로 카드 구조를 유지한다", async () => {
    env.tauri = true;
    renderAttachments([PDF]);

    const card = q('[data-testid="attachment-card"]', host)!;
    const idleChildCount = card.children.length;
    expect(card.getAttribute("data-download-phase")).toBe("idle");

    hover(card);
    act(() => q('[data-testid="attachment-download"]', card)?.click());
    await flush();

    // 첫 바이트 전: 미측정 막대(value 속성 없음), 0%를 짓지 않는다.
    expect(card.getAttribute("data-download-phase")).toBe("downloading");
    const bar = q<HTMLProgressElement>('[data-testid="attachment-download-progress"]', card)!;
    expect(bar).not.toBeNull();
    expect(bar.hasAttribute("value")).toBe(false);
    expect(bar.parentElement?.className).toContain("absolute");
    expect(bar.parentElement?.className).toContain("bottom-0");
    expect(q('[data-testid="attachment-download-progress-label"]', card)?.textContent).toBe(
      "내려받는 중"
    );
    expect(card.textContent).not.toContain("0%");
    // 흐름상 자식(상단 행 + sr-only 낭독) 외에 추가된 것은 절대 배치 막대뿐이다(카드 크기 이동 0px 구조).
    expect(card.children.length).toBe(idleChildCount + 1);
    expect(q('[data-testid="attachment-download-done"]', card)).toBeNull();

    // 42% 잰 바이트 도착: value=0.42 + 「내려받는 중 42%」.
    act(() => f.fetches[0]?.progress(420, 1000));
    expect(bar.value).toBeCloseTo(0.42, 2);
    expect(bar.max).toBe(1);
    const label = q('[data-testid="attachment-download-progress-label"]', card)!;
    expect(label.textContent).toBe("내려받는 중 42%");
    expect(label.hasAttribute("data-numeric")).toBe(true);
  });

  it("다 받음 · 맥 앱(장면 ③): 열기 · Finder에서 보기 · 저장 위치가 서고 기존 받은 파일 명령을 호출한다", async () => {
    env.tauri = true;
    f.saveAnswer = { fileName: PDF.name };
    renderAttachments([PDF]);

    const card = q('[data-testid="attachment-card"]', host)!;
    hover(card);
    act(() => q('[data-testid="attachment-download"]', card)?.click());
    await flush();

    await act(async () => {
      f.fetches[0]?.resolve(bytes(1000));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(card.getAttribute("data-download-phase")).toBe("done");
    expect(q('[data-testid="attachment-download-progress"]', card)).toBeNull();
    expect(q('[data-testid="attachment-download-location"]', card)?.textContent).toBe(
      "다운로드 폴더에 저장했어요"
    );
    const openBtn = q<HTMLButtonElement>('[data-testid="attachment-download-open"]', card)!;
    const revealBtn = q<HTMLButtonElement>('[data-testid="attachment-download-reveal"]', card)!;
    expect(openBtn).not.toBeNull();
    expect(openBtn.textContent).toContain("열기");
    expect(revealBtn).not.toBeNull();
    expect(revealBtn.textContent).toContain("Finder에서 보기");

    await act(async () => {
      openBtn.click();
      await Promise.resolve();
    });
    await act(async () => {
      revealBtn.click();
      await Promise.resolve();
    });
    expect(f.opens).toEqual([PDF.name]);
    expect(f.reveals).toEqual([PDF.name]);
  });

  it("맥 앱 이름 충돌 시 저장 위치에 실제 디스크 이름을 보이고, 해시 파일명은 DOM에 노출하지 않는다", async () => {
    env.tauri = true;
    const renamed = decodeURIComponent("2%EB%B6%84%EA%B8%B0%20%EC%98%88%EC%82%B0%EC%95%88%20(1).pdf");
    f.saveAnswer = { fileName: renamed };
    renderAttachments([PDF, HASH_PDF]);

    const cards = [...host.querySelectorAll<HTMLElement>('[data-testid="attachment-card"]')];
    hover(cards[0]);
    act(() => q('[data-testid="attachment-download"]', cards[0])?.click());
    await flush();
    await act(async () => {
      f.fetches[0]?.resolve(bytes(1000));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(q('[data-testid="attachment-download-location"]', cards[0])?.textContent).toBe(
      `다운로드 폴더 · ${renamed}`
    );

    // 해시 파일명(충돌 접미사 ` (1)` 포함): 셸이 토큰 이름으로 저장해도 화면 어디에도 토큰을 찍지 않는다.
    f.saveAnswer = { fileName: "geGngQxZ3pLmK9aVbT2wRq-pQ (1).pdf" };
    hover(cards[1]);
    act(() => q('[data-testid="attachment-download"]', cards[1])?.click());
    await flush();
    await act(async () => {
      f.fetches[1]?.resolve(bytes(2048));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(cards[1].innerHTML).not.toContain("geGngQ");
    expect(q('[data-testid="attachment-download-location"]', cards[1])?.textContent).toBe(
      "다운로드 폴더에 저장했어요"
    );
  });

  it("보안 경계(음성/양성 대조): 실행 가능한 .command는 열기 단추가 없고 Finder에서 보기만 선다", async () => {
    env.tauri = true;
    f.saveAnswer = { fileName: COMMAND_FILE.name };
    renderAttachments([COMMAND_FILE]);

    const card = q('[data-testid="attachment-card"]', host)!;
    hover(card);
    act(() => q('[data-testid="attachment-download"]', card)?.click());
    await flush();
    await act(async () => {
      f.fetches[0]?.resolve(bytes(512));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 음성 대조: 열기 단추 0개.
    expect(q('[data-testid="attachment-download-open"]', card)).toBeNull();
    // Finder에서 보기만 존재한다.
    const revealBtn = q<HTMLButtonElement>('[data-testid="attachment-download-reveal"]', card)!;
    expect(revealBtn).not.toBeNull();
    await act(async () => {
      revealBtn.click();
      await Promise.resolve();
    });
    expect(f.opens).toEqual([]);
    expect(f.reveals).toEqual([COMMAND_FILE.name]);
  });

  it("다 받음 · 브라우저(장면 ④): 내려받았어요 표시만 서고 열기 · Finder에서 보기는 그리지 않는다", async () => {
    env.tauri = false;
    renderAttachments([PDF]);

    const card = q('[data-testid="attachment-card"]', host)!;
    hover(card);
    act(() => q('[data-testid="attachment-download"]', card)?.click());
    await flush();

    // 브라우저에서도 받는 중 진행률과 막대가 선다.
    act(() => browserFetches[0]?.progress?.(640, 1000));
    expect(q('[data-testid="attachment-download-progress-label"]', card)?.textContent).toBe(
      "내려받는 중 64%"
    );
    expect(q<HTMLProgressElement>('[data-testid="attachment-download-progress"]', card)?.value).toBeCloseTo(
      0.64,
      2
    );

    await act(async () => {
      browserFetches[0]?.resolve(new Blob(["x".repeat(1000)], { type: "application/pdf" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(card.getAttribute("data-download-phase")).toBe("done");
    expect(q('[data-testid="attachment-download-done"]', card)?.textContent).toContain("내려받았어요");
    expect(q('[data-testid="attachment-download-open"]', card)).toBeNull();
    expect(q('[data-testid="attachment-download-reveal"]', card)).toBeNull();
    expect(q('[data-testid="attachment-download-location"]', card)).toBeNull();
  });

  it("실패(장면 ⑤): 까닭 한 줄과 다시 받기가 서고, 다시 받기를 누르면 재시도한다(404는 다시 받기 없음)", async () => {
    env.tauri = true;
    renderAttachments([PDF]);

    const card = q('[data-testid="attachment-card"]', host)!;
    hover(card);
    act(() => q('[data-testid="attachment-download"]', card)?.click());
    await flush();

    await act(async () => {
      f.fetches[0]?.reject(new TypeError("Failed to fetch"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(card.getAttribute("data-download-phase")).toBe("failed");
    expect(card.className).toContain("border-danger");
    expect(q('[data-testid="attachment-download-failed"]', card)?.textContent).toContain(
      "연결이 끊겨 받지 못했어요"
    );
    const retryBtn = q<HTMLButtonElement>('[data-testid="attachment-download-retry"]', card)!;
    expect(retryBtn).not.toBeNull();
    expect(retryBtn.textContent).toContain("다시 받기");

    // 다시 받기 클릭 → 기존 실패 행을 새 건으로 교체하고 다시 받는다.
    act(() => retryBtn.click());
    await flush();
    expect(f.fetches).toHaveLength(2);
    expect(store.getItems()).toHaveLength(1);
    expect(card.getAttribute("data-download-phase")).toBe("downloading");

    // 되돌릴 수 없는 404 실패: 까닭만 서고 다시 받기 · 위쪽 내려받기 단추 모두 서지 않는다.
    await act(async () => {
      f.fetches[1]?.reject(new ApiError(404, "HTTP 404"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(q('[data-testid="attachment-download-failed"]', card)?.textContent).toContain(
      "첨부파일이 없거나 볼 권한이 없어요"
    );
    expect(q('[data-testid="attachment-download-retry"]', card)).toBeNull();
    hover(card);
    expect(q('[data-testid="attachment-download"]', card)).toBeNull();
  });

  it("맥 앱 재시작 복원: 파일이 남아 있으면 완료로 돌아오고(낭독 0), 지워졌으면 처음 모습이다", async () => {
    env.tauri = true;
    f.saveAnswer = { fileName: PDF.name };
    const firstRun = store.start({ workspaceId: "ws-dalmuri", channelId: "ch-design", attachment: PDF });
    f.fetches[0]?.resolve(bytes(1000));
    await firstRun;

    // 1) 파일이 남아 있는 재시작
    f.probeAnswer = [true];
    const restartedPresent = createDownloadsStore({ ...f.deps, storage: f.storage });
    expect(restartedPresent.getItems()[0]?.present).toBeNull();
    renderAttachments([PDF], { desktopStore: restartedPresent });
    await flush();

    const card = q('[data-testid="attachment-card"]', host)!;
    expect(card.getAttribute("data-download-phase")).toBe("done");
    expect(q('[data-testid="attachment-download-open"]', card)).not.toBeNull();
    expect(q('[data-testid="attachment-download-reveal"]', card)).not.toBeNull();
    // 재시작 복원은 새 완료가 아니므로 화면 낭독을 울리지 않는다.
    expect(q('[data-testid="attachment-download-announcement"]', card)?.textContent).toBe("");

    // 실행 중 Finder에서 지워진 뒤 창 포커스 복귀 → 처음 모습으로 돌아간다.
    f.probeAnswer = [false];
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(card.getAttribute("data-download-phase")).toBe("idle");
    expect(q('[data-testid="attachment-download-open"]', card)).toBeNull();

    // 2) 처음부터 파일이 없는 재시작 → 처음 모습 그대로.
    f.probeAnswer = [false];
    const restartedMissing = createDownloadsStore({ ...f.deps, storage: f.storage });
    renderAttachments([PDF], { desktopStore: restartedMissing });
    await flush();
    expect(q('[data-testid="attachment-card"]', host)?.getAttribute("data-download-phase")).toBe("idle");
    expect(q('[data-testid="attachment-download-done"]', host)).toBeNull();
  });

  it("맥 앱에서 열기 시 파일이 이미 지워졌으면 처음 모습으로 돌아가고 지워짐을 한 번 알린다", async () => {
    env.tauri = true;
    f.saveAnswer = { fileName: PDF.name };
    const run = store.start({ workspaceId: "ws-dalmuri", channelId: "ch-design", attachment: PDF });
    f.fetches[0]?.resolve(bytes(1000));
    await run;

    renderAttachments([PDF]);
    const card = q('[data-testid="attachment-card"]', host)!;
    expect(card.getAttribute("data-download-phase")).toBe("done");

    f.rowError = new DesktopDownloadError("missing");
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="attachment-download-open"]', card)?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(card.getAttribute("data-download-phase")).toBe("idle");
    expect(q('[data-testid="attachment-download-open"]', card)).toBeNull();
    expect(q('[data-testid="attachment-download-announcement"]', card)?.textContent).toBe(
      `${PDF.name} 파일이 지워졌어요`
    );
  });

  it("사진 미리보기 · 라이트박스가 같은 내려받기 상태를 공유한다(진행 · 완료 · 실패 양방향)", async () => {
    env.tauri = true;
    f.saveAnswer = { fileName: PHOTO.name };
    renderAttachments([PHOTO, PHOTO_2]);

    const figure = q('[data-testid="attachment-image"]', host)!;
    hover(figure);
    act(() => q('[data-testid="attachment-download"]', figure)?.click());
    await flush();
    act(() => f.fetches[0]?.progress(500, 2000));

    // 미리보기에서 진행 중(25%) 확인.
    expect(figure.getAttribute("data-download-phase")).toBe("downloading");
    expect(q('[data-testid="attachment-download-progress-label"]', figure)?.textContent).toBe(
      "내려받는 중 25%"
    );

    // 라이트박스 열기 → 같은 25% 진행 상태가 즉시 보인다.
    act(() => q<HTMLButtonElement>("button", figure)?.click());
    const lightbox = q('[data-testid="image-lightbox"]')!;
    expect(lightbox).not.toBeNull();
    expect(q('[data-testid="image-lightbox-download-status"]', lightbox)?.textContent).toContain(
      "내려받는 중 25%"
    );

    // 다른 장(2번)으로 넘겼을 때 거짓 완료 낭독이 나지 않고, 2번은 idle이다.
    act(() => {
      lightbox.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(q('[data-testid="image-lightbox-download-status"]', lightbox)).toBeNull();
    expect(q('[data-testid="attachment-download-announcement"]', lightbox)?.textContent).toBe("");

    // 1번으로 돌아와 완료시키면 라이트박스와 타임라인 미리보기 양쪽 모두 완료로 바뀐다.
    act(() => {
      lightbox.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    await act(async () => {
      f.fetches[0]?.resolve(bytes(2000));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(q('[data-testid="image-lightbox-download-done"]', lightbox)).not.toBeNull();
    expect(q('[data-testid="attachment-download-open"]', lightbox)).not.toBeNull();
    expect(q('[data-testid="attachment-download-reveal"]', lightbox)).not.toBeNull();
    expect(q('[data-testid="attachment-download-announcement"]', lightbox)?.textContent).toBe(
      `${PHOTO.name} 받기를 마쳤어요`
    );
    // 라이트박스가 열려 있는 동안 뒤쪽 사진 타일은 라이브 영역을 비워 중복 낭독을 막는다.
    expect(q('[data-testid="attachment-download-announcement"]', figure)?.textContent).toBe("");

    // 라이트박스를 닫아도 타임라인 사진 타일에 완료 상태가 그대로 살아 있다.
    act(() => q<HTMLButtonElement>('[data-testid="image-lightbox-close"]', lightbox)?.click());
    expect(figure.getAttribute("data-download-phase")).toBe("done");
    expect(q('[data-testid="attachment-download-open"]', figure)).not.toBeNull();
    expect(q('[data-testid="attachment-download-reveal"]', figure)).not.toBeNull();
  });

  it("라이트박스에서 실패한 내려받기가 사진 미리보기에도 반영되고, 브라우저 완료는 열기·폴더 보기 0개다", async () => {
    env.tauri = false;
    renderAttachments([PHOTO]);

    const figure = q('[data-testid="attachment-image"]', host)!;
    act(() => q<HTMLButtonElement>("button", figure)?.click());
    const lightbox = q('[data-testid="image-lightbox"]')!;
    act(() => q<HTMLButtonElement>('[data-testid="attachment-download"]', lightbox)?.click());
    await flush();

    // 실패 → 라이트박스 배너(까닭 + 다시 받기) & 타임라인 사진 타일도 실패 상태 공유.
    await act(async () => {
      browserFetches[0]?.reject(new TypeError("Failed to fetch"));
      await Promise.resolve();
      await Promise.resolve();
    });
    const errorBanner = q('[data-testid="image-lightbox-download-error"]', lightbox)!;
    expect(errorBanner.textContent).toContain("연결이 끊겨 받지 못했어요");
    const retryInLightbox = q<HTMLButtonElement>("button", errorBanner)!;
    expect(retryInLightbox.textContent).toContain("다시 받기");
    expect(figure.getAttribute("data-download-phase")).toBe("failed");

    // 라이트박스 안 「다시 받기」 클릭 → 진행 → 완료(브라우저는 내려받았어요만, 열기/Finder에서 보기 0개).
    act(() => retryInLightbox.click());
    await flush();
    await act(async () => {
      browserFetches[1]?.resolve(new Blob(["x".repeat(2000)], { type: "image/png" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(q('[data-testid="image-lightbox-download-done"]', lightbox)?.textContent).toContain(
      "내려받았어요"
    );
    expect(q('[data-testid="attachment-download-open"]', lightbox)).toBeNull();
    expect(q('[data-testid="attachment-download-reveal"]', lightbox)).toBeNull();
    expect(figure.getAttribute("data-download-phase")).toBe("done");
    expect(q('[data-testid="attachment-download-done"]', figure)?.textContent).toContain(
      "내려받았어요"
    );
  });

  it("키보드 접근(data-row-action · 초점 유지)과 상태 전이당 화면 낭독 1회를 지킨다", async () => {
    env.tauri = true;
    f.saveAnswer = { fileName: PDF.name };
    renderAttachments([PDF]);

    const card = q('[data-testid="attachment-card"]', host)!;
    const live = q('[data-testid="attachment-download-announcement"]', card)!;
    const announcements: string[] = [];
    const observer = new MutationObserver(() => {
      if (live.textContent) announcements.push(live.textContent);
    });
    observer.observe(live, { childList: true, characterData: true, subtree: true });

    // 키보드 포커스로 내려받기 단추에 닿아 시작.
    act(() => card.focus());
    const dlBtn = q<HTMLButtonElement>('[data-testid="attachment-download"]', card)!;
    act(() => dlBtn.focus());
    act(() => dlBtn.click());
    await flush();

    // 시작 1회 낭독.
    expect(announcements).toEqual([`${PDF.name} 받는 중`]);

    // 진행률이 여러 번 올라가도 낭독을 반복하지 않는다.
    act(() => f.fetches[0]?.progress(200, 1000));
    act(() => f.fetches[0]?.progress(500, 1000));
    act(() => f.fetches[0]?.progress(800, 1000));
    expect(announcements).toEqual([`${PDF.name} 받는 중`]);

    // 실패 전이: 1회 낭독 + 초점이 body로 빠지지 않고 「다시 받기」로 옮겨 간다.
    await act(async () => {
      f.fetches[0]?.reject(new TypeError("Failed to fetch"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(announcements).toEqual([`${PDF.name} 받는 중`, `${PDF.name} 받지 못했어요`]);
    const retryBtn = q<HTMLButtonElement>('[data-testid="attachment-download-retry"]', card)!;
    expect(retryBtn.hasAttribute("data-row-action")).toBe(true);
    expect(retryBtn.getAttribute("aria-label")).toBe(`${PDF.name} 다시 받기`);
    expect(document.activeElement).toBe(retryBtn);

    // 다시 받기 → 시작 1회 낭독, 초점은 카드 안에 남는다.
    act(() => retryBtn.click());
    await flush();
    expect(card.contains(document.activeElement)).toBe(true);
    expect(announcements).toEqual([
      `${PDF.name} 받는 중`,
      `${PDF.name} 받지 못했어요`,
      `${PDF.name} 받는 중`,
    ]);

    // 완료 전이: 1회 낭독 + 열기 · Finder에서 보기 모두 data-row-action과 접근성 이름을 든다.
    await act(async () => {
      f.fetches[1]?.resolve(bytes(1000));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(announcements).toEqual([
      `${PDF.name} 받는 중`,
      `${PDF.name} 받지 못했어요`,
      `${PDF.name} 받는 중`,
      `${PDF.name} 받기를 마쳤어요`,
    ]);
    const openBtn = q<HTMLButtonElement>('[data-testid="attachment-download-open"]', card)!;
    const revealBtn = q<HTMLButtonElement>('[data-testid="attachment-download-reveal"]', card)!;
    expect(openBtn.hasAttribute("data-row-action")).toBe(true);
    expect(revealBtn.hasAttribute("data-row-action")).toBe(true);
    expect(openBtn.getAttribute("aria-label")).toBe(`${PDF.name} 열기`);
    expect(revealBtn.getAttribute("aria-label")).toBe(`${PDF.name} Finder에서 보기`);

    observer.disconnect();
  });

  it("영어 화면에서는 받는 중 · 맥 앱 완료 · 브라우저 완료 · 실패 어디에도 한글이 0개다", async () => {
    const EN_PDF = { id: "att-en", name: "quarterly-report.pdf", mime: "application/pdf", sizeBytes: 1000 };
    const hangul = /[가-힣]/;

    // 1) 맥 앱: 받는 중 → 실패 → 완료
    env.tauri = true;
    f.saveAnswer = { fileName: EN_PDF.name };
    renderAttachments([EN_PDF], { locale: "en" });
    const card = q('[data-testid="attachment-card"]', host)!;
    hover(card);
    act(() => q('[data-testid="attachment-download"]', card)?.click());
    await flush();
    act(() => f.fetches[0]?.progress(420, 1000));
    expect(card.textContent).toContain("Downloading 42%");
    expect(card.textContent).not.toMatch(hangul);

    await act(async () => {
      f.fetches[0]?.reject(new TypeError("Failed to fetch"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(card.textContent).toContain("Retry download");
    expect(card.textContent).not.toMatch(hangul);

    act(() => q<HTMLButtonElement>('[data-testid="attachment-download-retry"]', card)?.click());
    await flush();
    await act(async () => {
      f.fetches[1]?.resolve(bytes(1000));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(card.textContent).toContain("Saved to Downloads");
    expect(card.textContent).toContain("Open");
    expect(card.textContent).toContain("Show in Finder");
    expect(card.textContent).not.toMatch(hangul);

    // 2) 브라우저: 완료
    env.tauri = false;
    renderAttachments([EN_PDF], { locale: "en" });
    const webCard = q('[data-testid="attachment-card"]', host)!;
    hover(webCard);
    act(() => q('[data-testid="attachment-download"]', webCard)?.click());
    await flush();
    await act(async () => {
      browserFetches[0]?.resolve(new Blob(["x".repeat(1000)], { type: "application/pdf" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(webCard.textContent).toContain("Downloaded");
    expect(webCard.textContent).not.toMatch(hangul);
  });

  it("브라우저 세션 내려받기 상태는 로그아웃(clearDownloadHistory) 시 비워지고, 진행 중이던 늦은 응답도 되살아나지 않는다", async () => {
    env.tauri = false;
    renderAttachments([PDF]);
    const card = q('[data-testid="attachment-card"]', host)!;
    hover(card);
    act(() => q('[data-testid="attachment-download"]', card)?.click());
    await flush();
    await act(async () => {
      browserFetches[0]?.resolve(new Blob(["x".repeat(1000)], { type: "application/pdf" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(card.getAttribute("data-download-phase")).toBe("done");

    act(() => clearDownloadHistory());
    expect(card.getAttribute("data-download-phase")).toBe("idle");
    expect(q('[data-testid="attachment-download-done"]', card)).toBeNull();

    // 진행 중이던 다운로드가 로그아웃 뒤 뒤늦게 완료돼도 새 세션 화면에 되살아나지 않는다(ADR-0227 I-5).
    hover(card);
    act(() => q('[data-testid="attachment-download"]', card)?.click());
    await flush();
    expect(card.getAttribute("data-download-phase")).toBe("downloading");
    act(() => clearDownloadHistory());
    expect(card.getAttribute("data-download-phase")).toBe("idle");

    await act(async () => {
      browserFetches[1]?.resolve(new Blob(["x".repeat(1000)], { type: "application/pdf" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(card.getAttribute("data-download-phase")).toBe("idle");
    expect(q('[data-testid="attachment-download-done"]', card)).toBeNull();
  });

  it("검수 회귀: 빈 곳 클릭 뒤에는 초점을 뺏지 않고, 지워진 파일 재다운로드는 낡은 행을 교체한다", async () => {
    env.tauri = true;
    f.saveAnswer = { fileName: PDF.name };
    renderAttachments([PDF]);

    const card = q('[data-testid="attachment-card"]', host)!;
    act(() => card.focus());
    const dlBtn = q<HTMLButtonElement>('[data-testid="attachment-download"]', card)!;
    act(() => dlBtn.focus());
    act(() => dlBtn.click());
    await flush();

    // 사용자가 빈 곳을 눌러 초점이 빠져나갔다(relatedTarget: null).
    act(() => dlBtn.blur());
    expect(document.activeElement).toBe(document.body);

    // 실패로 바뀌어도 이탈한 초점을 카드로 끌어오지 않는다.
    await act(async () => {
      f.fetches[0]?.reject(new TypeError("Failed to fetch"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(document.body);

    // 다시 받아 완료 → 파일 지워짐 감지 → 다시 내려받으면 낡은 행(지워짐)을 교체해 1건만 남는다.
    act(() => q<HTMLButtonElement>('[data-testid="attachment-download-retry"]', card)?.click());
    await flush();
    await act(async () => {
      f.fetches[1]?.resolve(bytes(1000));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(card.getAttribute("data-download-phase")).toBe("done");
    // 완료 상태에서 호버 시 내려받기 아이콘의 접근성 이름이 「다시 다운로드」와 일치한다.
    hover(card);
    expect(q('[data-testid="attachment-download"]', card)?.getAttribute("aria-label")).toBe(
      `${PDF.name} 다시 다운로드`
    );

    f.rowError = new DesktopDownloadError("missing");
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="attachment-download-open"]', card)?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(card.getAttribute("data-download-phase")).toBe("idle");

    f.rowError = null;
    hover(card);
    act(() => q<HTMLButtonElement>('[data-testid="attachment-download"]', card)?.click());
    await flush();
    expect(store.getItems()).toHaveLength(1);
    expect(store.getItems()[0]?.phase).toBe("receiving");
  });

  it("검수 회귀: 맥 앱 상단 다운로드 라이브 영역이 살아 있으면 완료·실패를 이중 낭독하지 않는다", async () => {
    env.tauri = true;
    f.saveAnswer = { fileName: PDF.name };
    const titlebarLive = document.createElement("span");
    titlebarLive.setAttribute("role", "status");
    titlebarLive.setAttribute("data-testid", "download-announcement");
    document.body.append(titlebarLive);

    renderAttachments([PDF]);
    const card = q('[data-testid="attachment-card"]', host)!;
    const cardLive = q('[data-testid="attachment-download-announcement"]', card)!;

    hover(card);
    act(() => q('[data-testid="attachment-download"]', card)?.click());
    await flush();
    // 시작 낭독은 상단 단추가 하지 않으므로 카드가 1회 알린다.
    expect(cardLive.textContent).toBe(`${PDF.name} 받는 중`);

    await act(async () => {
      f.fetches[0]?.resolve(bytes(1000));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    // 완료는 상단 `download-announcement`가 맡으므로 카드 라이브 영역은 덮어쓰지 않는다.
    expect(cardLive.textContent).toBe(`${PDF.name} 받는 중`);
  });

  it("검수 회귀: 격자 사진 타일(denseDoneOverlay)에서도 열기 실패 안내가 보이고 라이트박스 재시도는 초점·낭독을 지킨다", async () => {
    env.tauri = true;
    f.saveAnswer = { fileName: PHOTO.name };
    renderAttachments([PHOTO, PHOTO_2]);

    const firstFigure = host.querySelectorAll<HTMLElement>('[data-testid="attachment-image"]')[0]!;
    hover(firstFigure);
    act(() => q('[data-testid="attachment-download"]', firstFigure)?.click());
    await flush();
    await act(async () => {
      f.fetches[0]?.resolve(bytes(2000));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 격자 타일(grid-2)에서 열기 실패 → `attachment-download-action-notice`가 보인다.
    f.rowError = new DesktopDownloadError("failed");
    await act(async () => {
      q<HTMLButtonElement>('[data-testid="attachment-download-open"]', firstFigure)?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(q('[data-testid="attachment-download-action-notice"]', firstFigure)?.textContent).toBe(
      "파일을 열지 못했어요"
    );

    // 두 번째 사진: 라이트박스 안에서 실패 → 「다시 받기」 클릭 시 초점이 닫기로 유지되고 낭독이 다시 울린다.
    const secondFigure = host.querySelectorAll<HTMLElement>('[data-testid="attachment-image"]')[1]!;
    act(() => q<HTMLButtonElement>("button", secondFigure)?.click());
    const lightbox = q('[data-testid="image-lightbox"]')!;
    act(() => q<HTMLButtonElement>('[data-testid="attachment-download"]', lightbox)?.click());
    await flush();
    const lbLive = q('[data-testid="attachment-download-announcement"]', lightbox)!;
    expect(lbLive.textContent).toBe(`${PHOTO_2.name} 받는 중`);

    await act(async () => {
      f.fetches[1]?.reject(new TypeError("Failed to fetch"));
      await Promise.resolve();
      await Promise.resolve();
    });
    // 실패 시 InlineBanner(role=alert)에 맡기고 live region을 비워 두므로 재시도 시 다시 울린다.
    expect(lbLive.textContent).toBe("");
    const retryInLb = q<HTMLButtonElement>('[data-testid="image-lightbox-download-error"] button', lightbox)!;
    act(() => retryInLb.focus());
    act(() => retryInLb.click());
    await flush();
    expect(lbLive.textContent).toBe(`${PHOTO_2.name} 받는 중`);
    expect(document.activeElement).toBe(q('[data-testid="image-lightbox-close"]', lightbox));
  });
});
