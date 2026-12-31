import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// 세 왕복의 순서를 재는 테스트 (#1202 첨부 축).
//
// 이 파일이 대는 것은 「업로드가 되는가」가 아니라 **화면이 언제 무엇을 말하는가**
// 다. 특히 하나: 바이트를 다 건넨 순간과 서버가 완료를 확인한 순간 사이에 칩이
// 「업로드 완료」라고 말하면 안 된다. `xhr.upload.onprogress` 는 소켓에 건넨
// 바이트를 세지 상대가 받은 것을 세지 않으므로, 그 사이가 정확히 진행률이
// 거짓말하는 구간이다.

const createAttachmentUpload = vi.fn();
const completeAttachmentUpload = vi.fn();
const putAttachmentBytes = vi.fn();

class FakeApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, code?: string) {
    super(`HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

vi.mock("@momo/core/lib/api", () => ({
  ApiError: FakeApiError,
  createAttachmentUpload: (...args: unknown[]) => createAttachmentUpload(...args),
  completeAttachmentUpload: (...args: unknown[]) =>
    completeAttachmentUpload(...args),
}));

vi.mock("./uploadTransport", () => ({
  putAttachmentBytes: (...args: unknown[]) => putAttachmentBytes(...args),
}));

const {
  addFiles,
  uploadFirstAttachments,
  clearAllAttachmentTrays,
  clearSurface,
  dropClaimed,
  dropDraft,
  peekSent,
  readSurface,
  resetAttachmentDraftsForTest,
  retryDraft,
  surfaceKey,
  takeSent,
} = await import("./draftStore");

const KEY = surfaceKey("ws", "ch");
const TARGET = { workspaceId: "ws", channelId: "ch" };

/**
 * 파일 한 건. `size` 를 손으로 정하기 위해 실제 `File` 을 만들지 않는다 — 상한을
 * 넘는 경우를 대려면 100 MB 를 실제로 할당해야 하고, 저장소가 이 값에서 읽는 것은
 * 이름·타입·크기 셋뿐이다(바이트는 전송 계층으로 그대로 넘어가고 그쪽은 mock 이다).
 */
function file(name: string, size: number, type = "text/plain"): File {
  return { name, size, type } as unknown as File;
}

/** 다음 마이크로태스크 큐가 다 비워질 때까지. */
function settle(): Promise<void> {
  return new Promise((done) => setTimeout(done, 0));
}

/** 손으로 여닫는 업로드 한 건. 진행률과 종료 시점을 테스트가 쥔다. */
function manualUpload() {
  let resolve!: (value: { ok: boolean; failure?: string; status?: number }) => void;
  const done = new Promise<{ ok: boolean; failure?: string; status?: number }>(
    (r) => {
      resolve = r;
    }
  );
  const abort = vi.fn(() => resolve({ ok: false, failure: "aborted" }));
  let report: ((fraction: number) => void) | null = null;
  putAttachmentBytes.mockImplementationOnce(
    (_url: string, _blob: Blob, _mime: string, onProgress: (f: number) => void) => {
      report = onProgress;
      return { done, abort };
    }
  );
  return {
    progress: (fraction: number) => report?.(fraction),
    finish: () => resolve({ ok: true }),
    fail: (failure: string, status?: number) =>
      resolve({ ok: false, failure, ...(status === undefined ? {} : { status }) }),
    abort,
  };
}

// 사진 정리하는 코드는 처음 올릴 때 받는다(#8029). 여기서 재는 것은 받은 뒤의 순서다.
beforeAll(() => import("./lazyImageSanitize").then((m) => m.sanitizeImageFile(new File([], "warm.txt"))).then(() => undefined));

beforeEach(() => {
  resetAttachmentDraftsForTest();
  createAttachmentUpload.mockReset();
  completeAttachmentUpload.mockReset();
  putAttachmentBytes.mockReset();
  // 손으로 여닫지 않은 업로드는 곧바로 성공한다. `manualUpload()` 가 등록하는
  // `mockImplementationOnce` 가 이 기본값보다 먼저 소비된다.
  putAttachmentBytes.mockImplementation(() => ({
    done: Promise.resolve({ ok: true }),
    abort: () => {},
  }));
  createAttachmentUpload.mockResolvedValue({
    id: "att-1",
    status: "pending",
    uploadUrl: "https://archive.invalid/session",
  });
  completeAttachmentUpload.mockResolvedValue({
    id: "att-1",
    channelId: "ch",
    uploaderMemberId: "m",
    name: "drain.log",
    mime: "text/plain",
    size: 8,
    status: "complete",
    createdAtMs: 0,
  });
});

describe("upload orchestration", () => {
  it("never says uploaded while the server is still verifying", async () => {
    const upload = manualUpload();
    // 완료 왕복도 손으로 연다. 그 왕복이 열려 있는 동안이 정확히 진행률이
    // 거짓말할 수 있는 구간이고, 이 테스트가 재는 것이 그 구간이다.
    let confirm!: () => void;
    completeAttachmentUpload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          confirm = () =>
            resolve({
              id: "att-1",
              channelId: "ch",
              uploaderMemberId: "m",
              name: "drain.log",
              mime: "text/plain",
              size: 8,
              status: "complete",
              createdAtMs: 0,
            });
        })
    );
    addFiles(KEY, TARGET, [file("drain.log", 8)]);
    await settle();

    expect(readSurface(KEY).drafts[0].status).toBe("uploading");
    upload.progress(0.5);
    expect(readSurface(KEY).drafts[0].progress).toBeCloseTo(0.5);

    // 바이트는 다 갔다. 여기서 「업로드 완료」가 뜨면 그것이 거짓말이다.
    upload.finish();
    await settle();
    expect(readSurface(KEY).drafts[0].status).toBe("verifying");
    expect(readSurface(KEY).drafts[0].attachmentId).toBeUndefined();

    confirm();
    await settle();
    expect(readSurface(KEY).drafts[0].status).toBe("uploaded");
    expect(readSurface(KEY).drafts[0].attachmentId).toBe("att-1");
  });

  it("uploads one at a time, in the order the files were picked", async () => {
    const first = manualUpload();
    const second = manualUpload();
    addFiles(KEY, TARGET, [file("a.log", 8), file("b.log", 8)]);
    await settle();

    expect(readSurface(KEY).drafts.map((d) => d.status)).toEqual([
      "uploading",
      "ready",
    ]);
    expect(putAttachmentBytes).toHaveBeenCalledTimes(1);

    first.finish();
    await settle();
    await settle();
    expect(readSurface(KEY).drafts.map((d) => d.status)).toEqual([
      "uploaded",
      "uploading",
    ]);
    second.finish();
    await settle();
    await settle();
    expect(readSurface(KEY).drafts.map((d) => d.status)).toEqual([
      "uploaded",
      "uploaded",
    ]);
  });

  it("names a CSP refusal as a deployment problem, not a network one", async () => {
    const upload = manualUpload();
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    upload.fail("blocked");
    await settle();
    expect(readSurface(KEY).drafts[0].status).toBe("failed");
    expect(readSurface(KEY).drafts[0].issue).toBe("blocked");
  });

  // #5221: 502·503(코드 없음)은 「보관소 없음」이 아니라 서버에 닿지 못함이다. 보관소 이야기는 우리 서버가 코드를 붙여 직접 낸
  // 503에만 남는다. 상태 코드는 분류로 바뀌어 칩에 남고 어디에도 숫자가 없다.
  it("turns the session refusal into a classification, not a status code", async () => {
    createAttachmentUpload.mockRejectedValueOnce(new FakeApiError(503));
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    expect(readSurface(KEY).drafts[0]).toMatchObject({
      status: "failed",
      issue: "unavailable",
      failureCause: "serverUnreachable",
    });
    // 세션이 안 열렸으면 바이트는 한 번도 움직이지 않는다.
    expect(putAttachmentBytes).not.toHaveBeenCalled();
  });

  it("keeps 「no archive」 for a 503 the server named itself, and the other refusals as they were", async () => {
    const cases: [number, string | undefined, string][] = [
      [503, "archive_not_configured", "no-archive"],
      [403, undefined, "forbidden"],
      [413, undefined, "too-large"],
      [409, undefined, "mismatch"],
      [500, undefined, "unavailable"],
    ];
    for (const [status, code, issue] of cases) {
      resetAttachmentDraftsForTest();
      createAttachmentUpload.mockRejectedValueOnce(new FakeApiError(status, code));
      addFiles(KEY, TARGET, [file("a.log", 8)]);
      await settle();
      expect(readSurface(KEY).drafts[0]).toMatchObject({ status: "failed", issue });
      expect(readSurface(KEY).drafts[0].failureCause).toBeUndefined();
    }
  });

  it("says offline or server for a failure with no answer, by what the device knew", async () => {
    const { NetworkError } = await import("@momo/core/lib/http");
    try {
      for (const [online, cause] of [
        [false, "deviceOffline"],
        [true, "serverUnreachable"],
      ] as const) {
        resetAttachmentDraftsForTest();
        vi.stubGlobal("navigator", { onLine: online });
        createAttachmentUpload.mockRejectedValueOnce(new NetworkError("unreachable", 15_000));
        addFiles(KEY, TARGET, [file("a.log", 8)]);
        await settle();
        expect(readSurface(KEY).drafts[0]).toMatchObject({ issue: "unavailable", failureCause: cause });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("classifies a byte transfer that got no answer or a gateway error the same way", async () => {
    const upload = manualUpload();
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    upload.fail("network");
    await settle();
    expect(readSurface(KEY).drafts[0]).toMatchObject({ issue: "unavailable", failureCause: "serverUnreachable" });
  });

  it("turns a verification mismatch into a retryable failure", async () => {
    const upload = manualUpload();
    completeAttachmentUpload.mockRejectedValueOnce(new FakeApiError(409));
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    upload.finish();
    await settle();
    await settle();
    expect(readSurface(KEY).drafts[0].status).toBe("failed");
    expect(readSurface(KEY).drafts[0].issue).toBe("mismatch");
  });

  it("retries a failed upload from the top and lands it", async () => {
    const failing = manualUpload();
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    failing.fail("network");
    await settle();
    expect(readSurface(KEY).drafts[0].status).toBe("failed");

    const retried = manualUpload();
    retryDraft(KEY, TARGET, readSurface(KEY).drafts[0].localId);
    await settle();
    expect(readSurface(KEY).drafts[0].status).toBe("uploading");
    retried.finish();
    await settle();
    await settle();
    expect(readSurface(KEY).drafts[0].status).toBe("uploaded");
  });

  it("retries a refused upload URL with a fresh session, never the spent one (#2615)", async () => {
    // 서버의 업로드 URL은 1회용이고 만료된다(#2615). 소비·만료된 URL은 404다.
    // 재시도가 옛 URL로 다시 PUT하면 영원히 404이므로, 세션부터 새로 연다.
    createAttachmentUpload
      .mockResolvedValueOnce({
        id: "att-spent",
        status: "pending",
        uploadUrl: "https://archive.invalid/spent",
      })
      .mockResolvedValueOnce({
        id: "att-fresh",
        status: "pending",
        uploadUrl: "https://archive.invalid/fresh",
      });
    const refused = manualUpload();
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    refused.fail("status", 404);
    await settle();
    expect(readSurface(KEY).drafts[0]).toMatchObject({
      status: "failed",
      issue: "unavailable",
    });

    const retried = manualUpload();
    retryDraft(KEY, TARGET, readSurface(KEY).drafts[0].localId);
    await settle();
    retried.finish();
    await settle();
    await settle();

    expect(readSurface(KEY).drafts[0].status).toBe("uploaded");
    expect(createAttachmentUpload).toHaveBeenCalledTimes(2);
    expect(putAttachmentBytes.mock.calls.map(([url]) => url)).toEqual([
      "https://archive.invalid/spent",
      "https://archive.invalid/fresh",
    ]);
    expect(completeAttachmentUpload.mock.calls).toEqual([
      ["ws", "ch", "att-fresh"],
    ]);
  });

  it("aborts the byte transfer when the chip is removed", async () => {
    const upload = manualUpload();
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    dropDraft(KEY, readSurface(KEY).drafts[0].localId);
    expect(upload.abort).toHaveBeenCalled();
    expect(readSurface(KEY).drafts).toHaveLength(0);
  });

  it("refuses an oversize file without ever opening a session", async () => {
    addFiles(KEY, TARGET, [file("huge.bin", 100 * 1024 * 1024 + 1, "video/mp4")]);
    await settle();
    expect(readSurface(KEY).drafts[0].status).toBe("failed");
    expect(readSurface(KEY).drafts[0].issue).toBe("too-large");
    // 서버가 413 으로 답할 것을 알면서 100 MB 를 올려 보내지 않는다.
    expect(createAttachmentUpload).not.toHaveBeenCalled();
    expect(putAttachmentBytes).not.toHaveBeenCalled();
  });

  it("names an empty browser mime rather than sending one the server rejects", async () => {
    addFiles(KEY, TARGET, [file("noext", 8, "")]);
    await settle();
    expect(createAttachmentUpload).toHaveBeenCalledWith("ws", "ch", {
      name: "noext",
      mime: "application/octet-stream",
      size: 8,
    });
  });

  it("lets a surface with no echo row read the ids without losing them", async () => {
    const upload = manualUpload();
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    upload.finish();
    await settle();
    await settle();

    // 스레드 컴포저는 실패한 전송을 대신 들고 있어 줄 행이 없다. 읽고 나서도
    // 트레이가 그대로 있어야 다시 보내기가 같은 파일을 다시 쓴다.
    const seen = peekSent(KEY);
    expect(seen.attachmentIds).toEqual(["att-1"]);
    expect(readSurface(KEY).drafts).toHaveLength(1);
    expect(peekSent(KEY).attachmentIds).toEqual(["att-1"]);
  });

  it("hands the ids to the send and empties the tray in one step", async () => {
    const upload = manualUpload();
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    upload.finish();
    await settle();
    await settle();

    const sent = takeSent(KEY);
    expect(sent.attachmentIds).toEqual(["att-1"]);
    expect(sent.attachments[0]).toMatchObject({ id: "att-1", name: "a.log" });
    expect(readSurface(KEY).drafts).toHaveLength(0);
  });

  it("keeps a thread tray separate from its channel's tray", async () => {
    const threadKey = surfaceKey("ws", "ch", "root-1");
    expect(threadKey).not.toBe(KEY);
    manualUpload();
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    expect(readSurface(threadKey).drafts).toHaveLength(0);
    expect(readSurface(KEY).drafts).toHaveLength(1);
  });

  it("keeps a dropped folder from vanishing without a word", async () => {
    // 리뷰 M-4. 같은 PR 이 상한 초과 파일에는 고지를 새로 만들면서, 드롭 존은
    // 폴더와 **빈 파일**을 말없이 걸렀다. 폴더는 세어서 말하고 빈 파일은 통과한다.
    addFiles(KEY, TARGET, [], { folders: 2 });
    await settle();
    expect(readSurface(KEY).folders).toBe(2);
    expect(readSurface(KEY).drafts).toHaveLength(0);
    expect(createAttachmentUpload).not.toHaveBeenCalled();
  });

  it("uploads a zero-byte file instead of dropping it in silence", async () => {
    addFiles(KEY, TARGET, [file("empty.log", 0)]);
    await settle();
    expect(createAttachmentUpload).toHaveBeenCalledWith("ws", "ch", {
      name: "empty.log",
      mime: "text/plain",
      size: 0,
    });
  });

  it("drops only the files a schedule claimed and keeps the ones attached while the request was in flight (ADR-0208 D16)", async () => {
    createAttachmentUpload
      .mockResolvedValueOnce({ id: "att-1", status: "pending", uploadUrl: "https://archive.invalid/1" })
      .mockResolvedValueOnce({ id: "att-2", status: "pending", uploadUrl: "https://archive.invalid/2" });
    completeAttachmentUpload
      .mockResolvedValueOnce({ id: "att-1", channelId: "ch", uploaderMemberId: "m", name: "a.log", mime: "text/plain", size: 8, status: "complete", createdAtMs: 0 })
      .mockResolvedValueOnce({ id: "att-2", channelId: "ch", uploaderMemberId: "m", name: "b.log", mime: "text/plain", size: 8, status: "complete", createdAtMs: 0 });
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    await settle();
    const snapshot = peekSent(KEY).attachmentIds;
    expect(snapshot).toEqual(["att-1"]);
    // 요청이 나는 동안 새로 붙인 파일.
    addFiles(KEY, TARGET, [file("b.log", 8)]);
    await settle();
    await settle();
    expect(peekSent(KEY).attachmentIds).toEqual(["att-1", "att-2"]);

    dropClaimed(KEY, snapshot);

    expect(peekSent(KEY).attachmentIds).toEqual(["att-2"]);
    expect(readSurface(KEY).drafts).toHaveLength(1);
  });

  it("matches a claimed id whatever its letter case, in both directions, and does nothing for an empty claim", async () => {
    // 서버는 id를 대소문자를 섞어 준다: 올라간 파일의 id가 대문자일 때 점유 목록이 소문자여도, 그 반대여도 같은 파일이다.
    createAttachmentUpload.mockResolvedValue({ id: "ATT-UP", status: "pending", uploadUrl: "https://archive.invalid/up" });
    completeAttachmentUpload.mockResolvedValue({ id: "ATT-UP", channelId: "ch", uploaderMemberId: "m", name: "a.log", mime: "text/plain", size: 8, status: "complete", createdAtMs: 0 });
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    await settle();
    expect(peekSent(KEY).attachmentIds).toEqual(["ATT-UP"]);
    dropClaimed(KEY, []);
    expect(readSurface(KEY).drafts).toHaveLength(1);
    dropClaimed(KEY, ["att-up"]);
    expect(readSurface(KEY).drafts).toHaveLength(0);

    createAttachmentUpload.mockResolvedValue({ id: "att-low", status: "pending", uploadUrl: "https://archive.invalid/low" });
    completeAttachmentUpload.mockResolvedValue({ id: "att-low", channelId: "ch", uploaderMemberId: "m", name: "b.log", mime: "text/plain", size: 8, status: "complete", createdAtMs: 0 });
    addFiles(KEY, TARGET, [file("b.log", 8)]);
    await settle();
    await settle();
    expect(peekSent(KEY).attachmentIds).toEqual(["att-low"]);
    dropClaimed(KEY, ["ATT-LOW"]);
    expect(readSurface(KEY).drafts).toHaveLength(0);
  });

  it("clears everything a surface holds, aborting what was in flight", async () => {
    const upload = manualUpload();
    addFiles(KEY, TARGET, [file("a.log", 8)]);
    await settle();
    clearSurface(KEY);
    expect(upload.abort).toHaveBeenCalled();
    expect(readSurface(KEY).drafts).toHaveLength(0);
  });
});

describe("세션이 끝나면 트레이를 비운다 (#5799)", () => {
  it("모든 트레이를 비우고, 기다리던 첫 왕복이 늦게 끝나도 놓은 파일의 바이트를 보내지 않는다", async () => {
    let answer!: (value: unknown) => void;
    createAttachmentUpload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    const other = surfaceKey("ws", "other");
    addFiles(KEY, TARGET, [file("앞 사람의 파일.log", 8)]);
    addFiles(other, { workspaceId: "ws", channelId: "other" }, [file("다른 대화의 파일.log", 8)]);
    await settle();
    expect(readSurface(KEY).drafts).toHaveLength(1); // 대조

    clearAllAttachmentTrays();
    expect(readSurface(KEY).drafts).toHaveLength(0);
    expect(readSurface(other).drafts).toHaveLength(0);

    answer({ id: "att-late", status: "pending", uploadUrl: "https://archive.invalid/late" });
    await settle();
    expect(putAttachmentBytes.mock.calls.map((call) => call[0])).not.toContain("https://archive.invalid/late");
    expect(readSurface(KEY).drafts).toHaveLength(0);
  });
});

it("첫 글에 붙인 파일은 방이 생겨야 올리고 재시도할 때 다시 올리지 않아요", async () => {
  addFiles(KEY, null, [file("first.log", 8)]);
  expect(createAttachmentUpload).not.toHaveBeenCalled();
  expect(await uploadFirstAttachments(KEY, TARGET)).toEqual(["att-1"]);
  expect(await uploadFirstAttachments(KEY, TARGET)).toEqual(["att-1"]);
  expect(createAttachmentUpload).toHaveBeenCalledTimes(1);
});
