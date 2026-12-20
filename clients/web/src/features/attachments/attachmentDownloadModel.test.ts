import { describe, expect, it } from "vitest";
import { newDownload, type DownloadItem, type DownloadList } from "@/features/downloads/downloadsModel";
import {
  downloadAnnouncementKind,
  IDLE_ATTACHMENT_DOWNLOAD,
  latestDownloadForAttachment,
  needsPresenceProbe,
  nextBrowserProgress,
  ratioToPercent,
  statusEqual,
  statusFromDownloadList,
} from "./attachmentDownloadModel";

// =============================================================================
// 첨부 카드 · 미리보기 · 라이트박스 공용 내려받기 상태 모델 시험 (#6674).
// =============================================================================

const WS = "ws-dalmuri";
const CH = "ch-design";
const ATT = "att-budget";

function makeItem(id: string, over: Partial<DownloadItem> = {}): DownloadItem {
  return {
    ...newDownload({
      id,
      source: { workspaceId: WS, channelId: CH, attachmentId: ATT },
      name: "2분기 예산안.pdf",
      mime: "application/pdf",
      sizeBytes: 1000,
      nowMs: 1_000,
    }),
    ...over,
  };
}

describe("statusFromDownloadList", () => {
  it("해당 첨부 기록이 없으면 단일 idle 참조를 돌려준다", () => {
    const other = makeItem("dl-other", {
      source: { workspaceId: WS, channelId: CH, attachmentId: "att-other" },
    });
    expect(statusFromDownloadList([], WS, CH, ATT)).toBe(IDLE_ATTACHMENT_DOWNLOAD);
    expect(statusFromDownloadList([other], WS, CH, ATT)).toBe(IDLE_ATTACHMENT_DOWNLOAD);
  });

  it("받는 중: 첫 바이트 전은 퍼센트 null(0%를 짓지 않는다), 잰 바이트가 오면 정수 퍼센트를 낸다", () => {
    const started = statusFromDownloadList([makeItem("dl-1")], WS, CH, ATT);
    expect(started).toEqual({
      phase: "downloading",
      ratio: null,
      percent: null,
      saving: false,
      receivedBytes: 0,
      totalBytes: 1000,
    });

    const mid = statusFromDownloadList(
      [makeItem("dl-1", { receivedBytes: 420, totalBytes: 1000 })],
      WS,
      CH,
      ATT
    );
    expect(mid).toEqual({
      phase: "downloading",
      ratio: 0.42,
      percent: 42,
      saving: false,
      receivedBytes: 420,
      totalBytes: 1000,
    });

    const saving = statusFromDownloadList(
      [makeItem("dl-1", { phase: "saving", receivedBytes: 1000, totalBytes: 1000 })],
      WS,
      CH,
      ATT
    );
    expect(saving).toEqual({
      phase: "downloading",
      ratio: 1,
      percent: 100,
      saving: true,
      receivedBytes: 1000,
      totalBytes: 1000,
    });
  });

  it("맥 앱 완료: 파일 존재가 true로 확인됐을 때만 완료다. 지워졌거나(false) 아직 안 물었으면(null) idle이다", () => {
    const present = statusFromDownloadList(
      [makeItem("dl-1", { phase: "done", fileName: "2분기 예산안.pdf", present: true })],
      WS,
      CH,
      ATT
    );
    expect(present).toEqual({
      phase: "done",
      desktop: true,
      downloadId: "dl-1",
      fileName: "2분기 예산안.pdf",
      openable: true,
    });

    const missing = statusFromDownloadList(
      [makeItem("dl-1", { phase: "done", fileName: "2분기 예산안.pdf", present: false })],
      WS,
      CH,
      ATT
    );
    expect(missing).toBe(IDLE_ATTACHMENT_DOWNLOAD);

    const unprobed = statusFromDownloadList(
      [makeItem("dl-1", { phase: "done", fileName: "2분기 예산안.pdf", present: null })],
      WS,
      CH,
      ATT
    );
    expect(unprobed).toBe(IDLE_ATTACHMENT_DOWNLOAD);
  });

  it("보안 경계: 실행·설치·로컬 스크립트 확장자는 openable=false, 일반 문서는 openable=true다", () => {
    for (const unsafe of ["setup.command", "installer.pkg", "page.html", "vector.svg", "run.sh"]) {
      const status = statusFromDownloadList(
        [makeItem("dl-1", { phase: "done", fileName: unsafe, present: true })],
        WS,
        CH,
        ATT
      );
      expect(status.phase === "done" && status.openable, unsafe).toBe(false);
    }
    for (const safe of ["2분기 예산안.pdf", "시안.png", "회의록.txt"]) {
      const status = statusFromDownloadList(
        [makeItem("dl-1", { phase: "done", fileName: safe, present: true })],
        WS,
        CH,
        ATT
      );
      expect(status.phase === "done" && status.openable, safe).toBe(true);
    }
  });

  it("실패: 되돌릴 수 있는 사유만 retryable=true다", () => {
    expect(
      statusFromDownloadList(
        [makeItem("dl-1", { phase: "failed", failure: "network" })],
        WS,
        CH,
        ATT
      )
    ).toEqual({
      phase: "failed",
      failure: "network",
      retryable: true,
      downloadId: "dl-1",
    });

    expect(
      statusFromDownloadList(
        [makeItem("dl-2", { phase: "failed", failure: "gone" })],
        WS,
        CH,
        ATT
      )
    ).toEqual({
      phase: "failed",
      failure: "gone",
      retryable: false,
      downloadId: "dl-2",
    });
  });

  it("같은 첨부의 기록이 여럿이면 최신 항목(목록 앞쪽)이 이긴다", () => {
    const list: DownloadList = [
      makeItem("dl-new", { phase: "failed", failure: "network" }),
      makeItem("dl-old", { phase: "done", fileName: "2분기 예산안.pdf", present: true }),
    ];
    expect(latestDownloadForAttachment(list, WS, CH, ATT)?.id).toBe("dl-new");
    expect(statusFromDownloadList(list, WS, CH, ATT).phase).toBe("failed");
  });
});

describe("needsPresenceProbe", () => {
  it("재시작 복원 항목(done + present === null)에만 항목 id를 돌려준다", () => {
    expect(
      needsPresenceProbe(
        [makeItem("dl-restored", { phase: "done", fileName: "a.pdf", present: null })],
        WS,
        CH,
        ATT
      )
    ).toBe("dl-restored");

    expect(
      needsPresenceProbe(
        [makeItem("dl-ok", { phase: "done", fileName: "a.pdf", present: true })],
        WS,
        CH,
        ATT
      )
    ).toBeNull();

    expect(
      needsPresenceProbe(
        [makeItem("dl-gone", { phase: "done", fileName: "a.pdf", present: false })],
        WS,
        CH,
        ATT
      )
    ).toBeNull();

    expect(needsPresenceProbe([makeItem("dl-run")], WS, CH, ATT)).toBeNull();
  });
});

describe("nextBrowserProgress", () => {
  const initial = {
    phase: "downloading" as const,
    ratio: null,
    percent: null,
    saving: false,
    receivedBytes: 0,
    totalBytes: null,
  };

  it("단조 증가를 지키고, 전체 크기를 모르면 ratio/percent는 null로 둔다", () => {
    const unknown = nextBrowserProgress(initial, 200, null, 0);
    expect(unknown).toMatchObject({ receivedBytes: 200, ratio: null, percent: null });

    const withFallback = nextBrowserProgress(initial, 420, null, 1000);
    expect(withFallback).toMatchObject({ receivedBytes: 420, ratio: 0.42, percent: 42 });

    // 늦게 온 작은 값은 무시하고 같은 참조를 돌려준다.
    expect(nextBrowserProgress(withFallback, 100, null, 1000)).toBe(withFallback);

    // 전체를 넘겨 말해도 100%에서 멈춘다.
    const clamped = nextBrowserProgress(withFallback, 2000, 1000, 1000);
    expect(clamped).toMatchObject({ receivedBytes: 1000, totalBytes: 1000, ratio: 1, percent: 100 });
  });

  it("ratioToPercent: 첫 작은 청크는 0%가 아니라 1%, 받기 전 끝(0.999)은 99%, 완료·저장 중만 100%다", () => {
    expect(ratioToPercent(null, false)).toBeNull();
    expect(ratioToPercent(0.0016, false)).toBe(1);
    expect(ratioToPercent(0.429, false)).toBe(42);
    expect(ratioToPercent(0.999, false)).toBe(99);
    expect(ratioToPercent(1, false)).toBe(100);
    expect(ratioToPercent(0.5, true)).toBe(100);
  });

  it("statusEqual: 값이 같은 두 스냅샷을 동일하게 판정한다", () => {
    const a = statusFromDownloadList(
      [makeItem("dl-1", { phase: "done", fileName: "a.pdf", present: true })],
      WS,
      CH,
      ATT
    );
    const b = statusFromDownloadList(
      [makeItem("dl-1", { phase: "done", fileName: "a.pdf", present: true })],
      WS,
      CH,
      ATT
    );
    expect(statusEqual(a, b)).toBe(true);
    expect(statusEqual(a, IDLE_ATTACHMENT_DOWNLOAD)).toBe(false);
  });
});

describe("downloadAnnouncementKind", () => {
  it("상태 전이 때만 한 번 알리고, 진행률 갱신과 재시작 복원은 알리지 않는다", () => {
    expect(downloadAnnouncementKind("idle", "downloading")).toBe("started");
    expect(downloadAnnouncementKind("failed", "downloading")).toBe("started");
    expect(downloadAnnouncementKind("done", "downloading")).toBe("started");
    expect(downloadAnnouncementKind("downloading", "downloading")).toBeNull();
    expect(downloadAnnouncementKind("downloading", "done")).toBe("finished");
    expect(downloadAnnouncementKind("downloading", "failed")).toBe("failed");
    // 재시작 복원(idle → done)은 과거 기록이므로 낭독하지 않는다.
    expect(downloadAnnouncementKind("idle", "done")).toBeNull();
    // 배경 포커스 재확인(done → idle)도 자동 소음이 되지 않게 낭독하지 않는다.
    expect(downloadAnnouncementKind("done", "idle")).toBeNull();
    expect(downloadAnnouncementKind("idle", "idle")).toBeNull();
  });
});
