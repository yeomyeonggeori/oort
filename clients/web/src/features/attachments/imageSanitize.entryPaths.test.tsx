// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateSanitizeResult,
  inspectImageMarkers,
  parseImageBinaryInfo,
} from "@momo/core/features/attachments/imageSanitizeInspect";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";

const createAttachmentUpload = vi.fn();
const completeAttachmentUpload = vi.fn();
const setAttachmentMedia = vi.fn();
const putAttachmentBytes = vi.fn();
const measureImageFile = vi.fn();

vi.mock("@momo/core/lib/api", () => ({
  ApiError: class extends Error {
    status = 500;
  },
  createAttachmentUpload: (...args: unknown[]) => createAttachmentUpload(...args),
  completeAttachmentUpload: (...args: unknown[]) => completeAttachmentUpload(...args),
  setAttachmentMedia: (...args: unknown[]) => setAttachmentMedia(...args),
}));

vi.mock("./uploadTransport", () => ({
  putAttachmentBytes: (...args: unknown[]) => putAttachmentBytes(...args),
}));

vi.mock("./imageDimensions", () => ({
  measureImageFile: (...args: unknown[]) => measureImageFile(...args),
}));

const {
  addFiles,
  uploadFirstAttachments,
  draftFile,
  readSurface,
  resetAttachmentDraftsForTest,
  retryDraft,
  surfaceKey,
} = await import("./draftStore");
const { AttachButton } = await import("./AttachmentTray");
const { useComposerDropZone } = await import("./useComposerDropZone");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FIXTURES_DIR = resolve(
  process.cwd(),
  "../../packages/momo-core/src/features/attachments/__fixtures__/image-sanitize",
);

function loadFixtureBytes(relativePath: string): Uint8Array {
  return new Uint8Array(readFileSync(resolve(FIXTURES_DIR, relativePath)));
}

async function readFileBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  const buf = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsArrayBuffer(blob);
  });
  return new Uint8Array(buf);
}

function makeFile(bytes: Uint8Array, name: string, type: string): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy], name, { type });
}

const KEY = surfaceKey("ws-sanitize", "ch-sanitize");
const TARGET = { workspaceId: "ws-sanitize", channelId: "ch-sanitize" };

let koLocale: Awaited<ReturnType<typeof koreanLocale>>;
let host: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  koLocale = await koreanLocale();
});

const withKo = (element: ReactElement) =>
  createElement(LocaleProvider, { locale: koLocale, children: element });

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((done) => setTimeout(done, 10));
    });
  }
}

beforeEach(() => {
  resetAttachmentDraftsForTest();
  createAttachmentUpload.mockReset();
  completeAttachmentUpload.mockReset();
  setAttachmentMedia.mockReset();
  putAttachmentBytes.mockReset();
  measureImageFile.mockReset();

  createAttachmentUpload.mockResolvedValue({
    id: "att-sanitized-1",
    status: "pending",
    uploadUrl: "https://archive.invalid/upload",
  });
  putAttachmentBytes.mockImplementation(() => ({
    done: Promise.resolve({ ok: true }),
    abort: () => {},
  }));
  completeAttachmentUpload.mockImplementation(async () => ({
    id: "att-sanitized-1",
    channelId: TARGET.channelId,
    uploaderMemberId: "m-1",
    name: "photo",
    mime: "image/jpeg",
    size: 100,
    status: "complete",
    createdAtMs: 0,
  }));
  setAttachmentMedia.mockImplementation(async (_ws, _ch, _id, body) => body);
  // 실제 올라간 File 바이트에서 가로세로를 잰다(선언 가로세로 == 올라간 바이트 측정값 단정용)
  measureImageFile.mockImplementation(async (file: File) => {
    const bytes = await readFileBytes(file);
    const info = parseImageBinaryInfo(bytes);
    return info.valid ? { width: info.displayWidth, height: info.displayHeight } : null;
  });

  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("every web and desktop image entry path sanitizes before upload (#7345)", () => {
  it("1) file picker (AttachmentTray AttachButton) strips metadata before upload and updates draft file & declared size", async () => {
    const beforeBytes = loadFixtureBytes("photo-gps-meta.jpg");
    const pickedFile = makeFile(beforeBytes, "picked.jpg", "image/jpeg");

    act(() => {
      root.render(
        withKo(
          <AttachButton
            onPick={(files) => addFiles(KEY, TARGET, files)}
          />,
        ),
      );
    });

    const input = host.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    Object.defineProperty(input, "files", { value: [pickedFile], configurable: true });
    act(() => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // 호버 없이 고르면 정리 모듈도 이때 처음 받는다.
    await vi.waitFor(() => expect(readSurface(KEY).drafts[0]?.status).toBe("uploaded"));

    expect(createAttachmentUpload).toHaveBeenCalledTimes(1);
    expect(putAttachmentBytes).toHaveBeenCalledTimes(1);

    const uploadedBlob = putAttachmentBytes.mock.calls[0]?.[1] as File;
    const uploadedBytes = await readFileBytes(uploadedBlob);

    expect(inspectImageMarkers(uploadedBytes).count).toBe(0);
    expect(evaluateSanitizeResult(beforeBytes, uploadedBytes).passed).toBe(true);
    // createAttachmentUpload에 보낸 size가 정리된 바이트 크기와 일치한다.
    expect(createAttachmentUpload.mock.calls[0]?.[2]?.size).toBe(uploadedBytes.byteLength);
    // 초안 썸네일이 읽는 draftFile도 정리된 File로 교체되어 있다.
    const draft = readSurface(KEY).drafts[0]!;
    expect(draft.status).toBe("uploaded");
    expect(draftFile(draft.localId)).toBe(uploadedBlob);
    // 선언한 가로세로가 올라간 바이트에서 잰 값과 같다.
    expect(setAttachmentMedia).toHaveBeenCalledWith(
      TARGET.workspaceId,
      TARGET.channelId,
      "att-sanitized-1",
      { kind: "image", width: 24, height: 16 },
    );
  });

  it("2) drag and drop (useComposerDropZone.onDrop) strips metadata before upload", async () => {
    const beforeBytes = loadFixtureBytes("photo-gps-meta.png");
    const droppedFile = makeFile(beforeBytes, "dropped.png", "image/png");

    let dropHandler!: ReturnType<typeof useComposerDropZone>["onDrop"];
    function Harness() {
      const zone = useComposerDropZone((files, batch) => addFiles(KEY, TARGET, files, batch));
      dropHandler = zone.onDrop;
      return null;
    }
    act(() => {
      root.render(<Harness />);
    });

    const fakeEvent = {
      preventDefault: vi.fn(),
      dataTransfer: {
        types: ["Files"],
        items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: false }) }],
        files: [droppedFile],
      },
    } as unknown as React.DragEvent;

    act(() => {
      dropHandler(fakeEvent);
    });
    await settle();

    expect(putAttachmentBytes).toHaveBeenCalledTimes(1);
    const uploadedBlob = putAttachmentBytes.mock.calls[0]?.[1] as File;
    const uploadedBytes = await readFileBytes(uploadedBlob);
    expect(inspectImageMarkers(uploadedBytes).count).toBe(0);
    expect(evaluateSanitizeResult(beforeBytes, uploadedBytes).passed).toBe(true);
  });

  it("3) web paste (useComposerDropZone.onPaste) strips metadata before upload", async () => {
    const beforeBytes = loadFixtureBytes("photo-gps-meta.webp");
    const pastedFile = makeFile(beforeBytes, "pasted.webp", "image/webp");

    let pasteHandler!: ReturnType<typeof useComposerDropZone>["onPaste"];
    function Harness() {
      const zone = useComposerDropZone((files) => addFiles(KEY, TARGET, files));
      pasteHandler = zone.onPaste;
      return null;
    }
    act(() => {
      root.render(<Harness />);
    });

    const fakeEvent = {
      preventDefault: vi.fn(),
      clipboardData: {
        items: [{ kind: "file", getAsFile: () => pastedFile }],
        files: [pastedFile],
        getData: () => "",
      },
    } as unknown as React.ClipboardEvent;

    act(() => {
      pasteHandler(fakeEvent);
    });
    await settle();

    expect(putAttachmentBytes).toHaveBeenCalledTimes(1);
    const uploadedBlob = putAttachmentBytes.mock.calls[0]?.[1] as File;
    const uploadedBytes = await readFileBytes(uploadedBlob);
    expect(inspectImageMarkers(uploadedBytes).count).toBe(0);
    expect(evaluateSanitizeResult(beforeBytes, uploadedBytes).passed).toBe(true);
  });

  it("4) desktop paste (Tauri/macOS clipboard shape: image + html rendition) strips metadata before upload", async () => {
    const beforeBytes = loadFixtureBytes("anim-gps-meta.gif");
    const desktopPasted = makeFile(beforeBytes, "image.gif", "image/gif");

    let pasteHandler!: ReturnType<typeof useComposerDropZone>["onPaste"];
    function Harness() {
      const zone = useComposerDropZone((files) => addFiles(KEY, TARGET, files));
      pasteHandler = zone.onPaste;
      return null;
    }
    act(() => {
      root.render(<Harness />);
    });

    // macOS/Chromium 데스크탑 클립보드 「이미지 복사」는 파일 항목과 text/html을 함께 싣고 text/plain은 비운다.
    const fakeDesktopPaste = {
      preventDefault: vi.fn(),
      clipboardData: {
        items: [
          { kind: "string", type: "text/html", getAsFile: () => null },
          { kind: "file", type: "image/gif", getAsFile: () => desktopPasted },
        ],
        files: [desktopPasted],
        getData: (type: string) => (type === "text/html" ? '<img src="file:///tmp/x.gif">' : ""),
      },
    } as unknown as React.ClipboardEvent;

    act(() => {
      pasteHandler(fakeDesktopPaste);
    });
    await settle();

    expect(putAttachmentBytes).toHaveBeenCalledTimes(1);
    const uploadedBlob = putAttachmentBytes.mock.calls[0]?.[1] as File;
    const uploadedBytes = await readFileBytes(uploadedBlob);
    expect(inspectImageMarkers(uploadedBytes).count).toBe(0);
    const evaluation = evaluateSanitizeResult(beforeBytes, uploadedBytes);
    expect(evaluation.passed).toBe(true);
    expect(evaluation.afterFrameCount).toBe(3);
  });

  it("uploads a clean HEIC file (file card path)", async () => {
    const heicBytes = loadFixtureBytes("photo-gps-meta.heic");
    const heicFile = makeFile(heicBytes, "IMG_0001.heic", "image/heic");

    addFiles(KEY, TARGET, [heicFile]);
    await settle();

    expect(putAttachmentBytes).toHaveBeenCalledTimes(1);
    const uploadedBlob = putAttachmentBytes.mock.calls[0]?.[1] as File;
    const uploadedBytes = await readFileBytes(uploadedBlob);
    expect(inspectImageMarkers(uploadedBytes).count).toBe(0);
    expect(parseImageBinaryInfo(uploadedBytes).valid).toBe(true);
  });

  it.each(["thread", "group"])("cleans the %s attachment before PUT", async (path) => {
    const key = surfaceKey(TARGET.workspaceId, TARGET.channelId, path === "thread" ? "root" : undefined);
    const bytes = loadFixtureBytes("photo-gps-meta.jpg");
    addFiles(key, path === "thread" ? TARGET : null, [makeFile(bytes, "p.jpg", "image/jpeg")]);
    if (path === "group") await uploadFirstAttachments(key, TARGET);
    else await settle();
    expect(putAttachmentBytes).toHaveBeenCalledTimes(1);
    const sent = await readFileBytes(putAttachmentBytes.mock.calls[0]![1]);
    expect(evaluateSanitizeResult(bytes, sent).passed).toBe(true);
  });

  it("never uploads a corrupt image (0 upload requests, existing failed state, retry also sends 0 requests)", async () => {
    const corruptBytes = loadFixtureBytes("corrupt.jpg");
    const corruptFile = makeFile(corruptBytes, "corrupt.jpg", "image/jpeg");

    addFiles(KEY, TARGET, [corruptFile]);
    await settle();

    expect(createAttachmentUpload).toHaveBeenCalledTimes(0);
    expect(putAttachmentBytes).toHaveBeenCalledTimes(0);
    const draft = readSurface(KEY).drafts[0]!;
    expect(draft.status).toBe("failed");
    expect(draft.issue).toBe("unavailable");

    // 다시 시도를 눌러도 원본 폴백 없이 요청 0건 유지
    retryDraft(KEY, TARGET, draft.localId);
    await settle();
    expect(createAttachmentUpload).toHaveBeenCalledTimes(0);
    expect(putAttachmentBytes).toHaveBeenCalledTimes(0);
    expect(readSurface(KEY).drafts[0]?.status).toBe("failed");
  });
});
