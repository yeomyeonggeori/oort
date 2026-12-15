import { describe, expect, it, vi } from "vitest";
import { inspectAnimatedWallpaper } from "@momo/core/design/animatedWallpaper";
import type { WallpaperRef } from "@momo/core/design/appearance";
import type { PhotoPorts } from "@momo/core/design/wallpaper";
import type { PhotoStore, StoredPhoto } from "./idb";
import { createWallpaperStore, type WallpaperStoreDeps } from "./store";

// 배경 스토어의 규칙을 메모리 저장소와 가짜 포트로 잰다 (AP-4 #4191). 진짜 IndexedDB·캔버스는 브라우저 쪽
// (`capture-4191.mjs`의 단정, `photo.browser.test.ts`)이 잰다.

class MemoryPhotos implements PhotoStore {
  record: StoredPhoto | null = null;
  writes = 0;
  clears = 0;
  failWrite = false;
  /** 읽기를 붙잡아 두는 자리(경쟁 시험). */
  gate: Promise<void> | null = null;
  async read() {
    if (this.gate) await this.gate;
    return this.record;
  }
  async write(photo: StoredPhoto) {
    this.writes += 1;
    if (this.failWrite) throw new Error("quota");
    this.record = photo;
  }
  async clear() {
    this.clears += 1;
    this.record = null;
  }
}

const bytes = (n: number) => new Uint8Array(n).buffer;

interface Harness {
  photos: MemoryPhotos;
  store: ReturnType<typeof createWallpaperStore<string, string, string>>;
  appearance: { wallpaper?: WallpaperRef };
  updates: (WallpaperRef | undefined)[];
  ports: PhotoPorts<string, string, string>;
}

function harness(options: { decode?: "ok" | "null"; size?: number; wallpaper?: WallpaperRef } = {}): Harness {
  const photos = new MemoryPhotos();
  const appearance: { wallpaper?: WallpaperRef } = options.wallpaper ? { wallpaper: options.wallpaper } : {};
  const updates: (WallpaperRef | undefined)[] = [];
  const ports: PhotoPorts<string, string, string> = {
    async decode() {
      return options.decode === "null" ? null : { handle: "bitmap", width: 3000, height: 2000 };
    },
    async encode(_h, { longSide }) {
      return { bytes: `jpeg:${longSide}`, size: options.size ?? 200_000, width: longSide, height: Math.round(longSide * 0.66) };
    },
    release() {},
    now: () => 1_800_000_000_000,
  };
  const deps: WallpaperStoreDeps<string, string, string> = {
    photos,
    ports,
    bytesOf: async (blob) => bytes(blob.length),
    dataUrlOf: async (blob) => `data:image/jpeg;base64,${blob.replace(/\W/g, "")}`,
    dataUrlOfBytes: async (buffer) => `data:image/jpeg;base64,stored${buffer.byteLength}`,
    appearance: {
      get: () => appearance,
      update: (patch) => {
        updates.push(patch.wallpaper);
        if (patch.wallpaper === undefined) delete appearance.wallpaper;
        else appearance.wallpaper = patch.wallpaper;
      },
    },
  };
  return { photos, store: createWallpaperStore(deps), appearance, updates, ports };
}

describe("사진을 고른다", () => {
  it("바이트를 먼저 쓰고 성공한 뒤에 참조를 올린다 (참조에는 바이트가 없다)", async () => {
    const h = harness();
    const order: string[] = [];
    const write = h.photos.write.bind(h.photos);
    h.photos.write = async (photo) => {
      order.push("write");
      await write(photo);
    };
    const update = vi.fn(() => order.push("update"));
    // 참조 갱신 시점을 기록하려고 updates 대신 감시한다.
    const original = h.updates.push.bind(h.updates);
    h.updates.push = (...items) => {
      update();
      return original(...items);
    };
    const result = await h.store.importPhoto("file", 4_000_000);
    expect(result).toEqual({ ok: true });
    expect(order).toEqual(["write", "update"]);
    expect(h.appearance.wallpaper).toEqual({ kind: "image", width: 2560, height: 1690, rev: 1_800_000_000_000 });
    expect(JSON.stringify(h.appearance)).not.toContain("jpeg");
    expect(h.photos.record?.rev).toBe(1_800_000_000_000);
    expect(h.photos.record?.type).toBe("image/jpeg");
    expect(h.photos.record?.thumb).toMatch(/^data:image\/jpeg/);
    expect(h.store.getView()).toMatchObject({ status: "ready", rev: 1_800_000_000_000 });
  });

  it("저장이 실패하면 앞의 선택이 그대로다 (참조도 보이는 상태도 바뀌지 않는다)", async () => {
    const h = harness({ wallpaper: { kind: "solid", id: "slate" } });
    h.photos.failWrite = true;
    const result = await h.store.importPhoto("file", 4_000_000);
    expect(result).toEqual({ ok: false, reason: "save-failed" });
    expect(h.appearance.wallpaper).toEqual({ kind: "solid", id: "slate" });
    expect(h.updates).toEqual([]);
    expect(h.store.getView()).toEqual({ status: "none" });
  });

  it("읽지 못한 사진과 너무 큰 사진은 거절하고 아무것도 저장하지 않는다", async () => {
    const unreadable = harness({ decode: "null" });
    expect(await unreadable.store.importPhoto("file", 1000)).toEqual({ ok: false, reason: "unreadable" });
    expect(unreadable.photos.writes).toBe(0);
    const tooLarge = harness({ size: 9_000_000 });
    expect(await tooLarge.store.importPhoto("file", 1000)).toEqual({ ok: false, reason: "too-large" });
    expect(tooLarge.photos.writes).toBe(0);
    expect(tooLarge.updates).toEqual([]);
  });

  it("사진을 다시 고르면 저장소의 사진이 한 장으로 덮어써진다", async () => {
    const h = harness();
    await h.store.importPhoto("a", 1000);
    const first = h.photos.record;
    h.ports.now = () => 1_800_000_000_999;
    await h.store.importPhoto("b", 1000);
    expect(h.photos.writes).toBe(2);
    expect(h.photos.record?.rev).not.toBe(first?.rev);
  });
});

describe("다른 배경으로 바꾼다", () => {
  it("단색을 고르면 참조를 먼저 바꾸고 사진을 지운다", async () => {
    const h = harness();
    await h.store.importPhoto("file", 1000);
    expect(h.photos.record).not.toBeNull();
    h.store.choose({ kind: "solid", id: "rose" });
    expect(h.appearance.wallpaper).toEqual({ kind: "solid", id: "rose" });
    expect(h.store.getView()).toEqual({ status: "none" });
    await Promise.resolve();
    expect(h.photos.record).toBeNull();
    expect(h.photos.clears).toBe(1);
  });

  it("「기본으로」는 참조를 지우고 사진도 지운다", async () => {
    const h = harness();
    await h.store.importPhoto("file", 1000);
    h.store.reset();
    expect(h.appearance.wallpaper).toBeUndefined();
    await Promise.resolve();
    expect(h.photos.record).toBeNull();
    expect(h.store.getView()).toEqual({ status: "none" });
  });

  it("구독자는 보이는 사진 상태가 바뀔 때마다 알림을 받고 해제하면 끊긴다", async () => {
    const h = harness();
    const seen: string[] = [];
    const off = h.store.subscribe(() => seen.push(h.store.getView().status));
    await h.store.importPhoto("file", 1000);
    h.store.reset();
    off();
    h.store.choose({ kind: "preset", id: "bam" });
    expect(seen).toEqual(["ready", "none"]);
  });
});

describe("시작할 때", () => {
  it("참조가 사진이고 바이트가 있으면 읽어 올린다", async () => {
    const h = harness({ wallpaper: { kind: "image", width: 10, height: 8, rev: 5 } });
    h.photos.record = { v: 1, rev: 5, type: "image/jpeg", bytes: bytes(1234), width: 10, height: 8, thumb: "data:image/jpeg;base64,t" };
    await h.store.ensureLoaded();
    expect(h.store.getView()).toEqual({ status: "ready", dataUrl: "data:image/jpeg;base64,stored1234", thumb: "data:image/jpeg;base64,t", rev: 5 });
    expect(h.appearance.wallpaper).toEqual({ kind: "image", width: 10, height: 8, rev: 5 });
  });

  it("참조가 사진인데 바이트가 없으면 참조를 「없음」으로 거두고 그 사실을 남긴다", async () => {
    const h = harness({ wallpaper: { kind: "image", width: 10, height: 8, rev: 5 } });
    await h.store.ensureLoaded();
    expect(h.appearance.wallpaper).toBeUndefined();
    expect(h.store.getView()).toEqual({ status: "missing" });
  });

  it("참조가 사진이 아니면 읽지 않는다", async () => {
    const h = harness({ wallpaper: { kind: "solid", id: "slate" } });
    const read = vi.spyOn(h.photos, "read");
    await h.store.ensureLoaded();
    expect(read).not.toHaveBeenCalled();
    expect(h.store.getView()).toEqual({ status: "none" });
  });

  it("이미 읽었거나 읽는 중이면 다시 읽지 않는다", async () => {
    const h = harness({ wallpaper: { kind: "image", width: 10, height: 8, rev: 5 } });
    h.photos.record = { v: 1, rev: 5, type: "image/jpeg", bytes: bytes(10), width: 10, height: 8, thumb: null };
    const read = vi.spyOn(h.photos, "read");
    await Promise.all([h.store.ensureLoaded(), h.store.ensureLoaded()]);
    await h.store.ensureLoaded();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("읽는 도중 사람이 다른 배경을 고르면 늦게 도착한 읽기는 버려진다", async () => {
    const h = harness({ wallpaper: { kind: "image", width: 10, height: 8, rev: 5 } });
    h.photos.record = { v: 1, rev: 5, type: "image/jpeg", bytes: bytes(10), width: 10, height: 8, thumb: null };
    let release!: () => void;
    h.photos.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loading = h.store.ensureLoaded();
    expect(h.store.getView()).toEqual({ status: "loading" });
    h.store.choose({ kind: "solid", id: "slate" });
    release();
    await loading;
    expect(h.store.getView()).toEqual({ status: "none" });
    expect(h.appearance.wallpaper).toEqual({ kind: "solid", id: "slate" });
  });
});

describe("로그아웃·세션 경계", () => {
  it("사진 선택이면 메모리의 사진을 놓고 참조를 거둔다", async () => {
    const h = harness();
    await h.store.importPhoto("file", 1000);
    h.store.forget();
    expect(h.appearance.wallpaper).toBeUndefined();
    expect(h.store.getView()).toEqual({ status: "none" });
  });

  it("단색·기본 제공 선택은 취향이라 남긴다", () => {
    const h = harness({ wallpaper: { kind: "preset", id: "bam" } });
    h.store.forget();
    expect(h.appearance.wallpaper).toEqual({ kind: "preset", id: "bam" });
    expect(h.updates).toEqual([]);
  });

  it("읽는 도중의 로그아웃도 늦은 읽기를 버린다 (다음 사람의 화면에 앞 사람의 사진이 올라오지 않는다)", async () => {
    const h = harness({ wallpaper: { kind: "image", width: 10, height: 8, rev: 5 } });
    h.photos.record = { v: 1, rev: 5, type: "image/jpeg", bytes: bytes(10), width: 10, height: 8, thumb: null };
    let release!: () => void;
    h.photos.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loading = h.store.ensureLoaded();
    h.store.forget();
    release();
    await loading;
    expect(h.store.getView()).toEqual({ status: "none" });
    expect(h.appearance.wallpaper).toBeUndefined();
  });
});

// ---- 움직이는 배경화면 저장 묶음 · 거절 · 끄는 상수 (#6628) -----------------------

function asciiBytes(text: string): number[] {
  return Array.from(text, (c) => c.charCodeAt(0));
}

function u16leBytes(n: number): [number, number] {
  return [n & 0xff, (n >>> 8) & 0xff];
}

function buildTestAnimatedGif(options: {
  width?: number;
  height?: number;
  frameCount?: number;
  delayCs?: number;
  comment?: string;
  extraPayloadBytes?: number;
} = {}): Uint8Array {
  const width = options.width ?? 64;
  const height = options.height ?? 48;
  const frameCount = options.frameCount ?? 2;
  const delayCs = options.delayCs ?? 5;
  const parts: number[][] = [
    [...asciiBytes("GIF89a"), ...u16leBytes(width), ...u16leBytes(height), 0x80, 0x00, 0x00],
    [0x00, 0x00, 0x00, 0xff, 0xff, 0xff],
    [0x21, 0xff, 0x0b, ...asciiBytes("NETSCAPE2.0"), 0x03, 0x01, 0x00, 0x00, 0x00],
  ];
  if (options.comment) {
    const c = asciiBytes(options.comment);
    parts.push([0x21, 0xfe, c.length, ...c, 0x00]);
  }
  for (let i = 0; i < frameCount; i += 1) {
    parts.push([0x21, 0xf9, 0x04, 0x00, ...u16leBytes(delayCs), 0x00, 0x00]);
    parts.push([0x2c, 0, 0, 0, 0, ...u16leBytes(Math.min(width, 10)), ...u16leBytes(Math.min(height, 10)), 0x00, 0x02]);
    if (i === frameCount - 1 && options.extraPayloadBytes && options.extraPayloadBytes > 0) {
      let rem = options.extraPayloadBytes;
      while (rem > 0) {
        const chunk = Math.min(255, rem);
        parts.push([chunk, ...new Array<number>(chunk).fill(0x2a)]);
        rem -= chunk;
      }
    } else {
      parts.push([0x02, 0x44, 0x01]);
    }
    parts.push([0x00]);
  }
  parts.push([0x3b]);
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function animatedHarness(options: { animatedOpen?: () => boolean; wallpaper?: WallpaperRef } = {}) {
  const photos = new MemoryPhotos();
  const appearance: { wallpaper?: WallpaperRef } = options.wallpaper ? { wallpaper: options.wallpaper } : {};
  const dataUrlOfBytes = vi.fn(
    async (buffer: ArrayBuffer, mimeType = "image/jpeg") => `data:${mimeType};base64,len${buffer.byteLength}`
  );
  const ports: PhotoPorts<Uint8Array, string, string> = {
    async decode() {
      return { handle: "bitmap", width: 64, height: 48 };
    },
    async encode(_h, { longSide }) {
      return { bytes: `jpeg:${longSide}`, size: 12_000, width: 64, height: 48 };
    },
    release() {},
    now: () => 1_900_000_000_000,
  };
  const onWallpaperChanged = vi.fn();
  const store = createWallpaperStore<Uint8Array, string, string>({
    photos,
    ports,
    bytesOf: async (blob) => bytes(blob.length),
    dataUrlOf: async (blob) => `data:image/jpeg;base64,${blob.replace(/\W/g, "")}`,
    dataUrlOfBytes,
    sourceBytesOf: async (raw) => raw,
    animatedOpen: options.animatedOpen,
    onWallpaperChanged,
    appearance: {
      get: () => appearance,
      update: (patch) => {
        if (patch.wallpaper === undefined) delete appearance.wallpaper;
        else appearance.wallpaper = patch.wallpaper;
      },
    },
  });
  return { photos, appearance, store, dataUrlOfBytes, onWallpaperChanged };
}

describe("움직이는 배경화면 저장 · 거절 · 삭제 · 끄는 상수 (#6628)", () => {
  it("움직이는 GIF를 고르면 멈춘 첫 장 JPEG와 메타데이터 0 원본을 한 묶음으로 저장하고 외양 레코드에는 참조만 싣는다", async () => {
    const h = animatedHarness();
    const dirtyGif = buildTestAnimatedGif({ comment: "GPSLatitude 37.5665" });
    expect(inspectAnimatedWallpaper(dirtyGif)).toMatchObject({ kind: "animated", hasMetadata: true });

    const result = await h.store.importPhoto(dirtyGif, dirtyGif.byteLength);
    expect(result).toEqual({ ok: true, animated: true });
    expect(h.photos.record?.type).toBe("image/jpeg");
    expect(h.photos.record?.animated?.format).toBe("gif");
    expect(h.photos.record?.animated?.type).toBe("image/gif");

    // 저장된 움직이는 원본에 메타데이터 덩어리가 0개인지 재검사한다.
    const storedOriginal = new Uint8Array(h.photos.record!.animated!.bytes);
    expect(inspectAnimatedWallpaper(storedOriginal)).toMatchObject({
      kind: "animated",
      format: "gif",
      hasMetadata: false,
      frameCount: 2,
    });
    expect(String.fromCharCode(...storedOriginal)).not.toContain("GPSLatitude");

    // 외양 레코드에는 바이트 · 주소가 0이고 참조만 있다.
    expect(h.appearance.wallpaper).toEqual({ kind: "image", width: 64, height: 48, rev: 1_900_000_000_000 });
    expect(JSON.stringify(h.appearance)).not.toContain("data:");
    expect(JSON.stringify(h.appearance)).not.toContain("GIF89a");

    expect(h.store.getView()).toMatchObject({
      status: "ready",
      dataUrl: "data:image/jpeg;base64,jpeg64",
      animatedFormat: "gif",
      animatedDataUrl: expect.stringMatching(/^data:image\/gif;base64,/),
    });
  });

  it("닫힌 둘 밖의 파일(영상 · APNG · SVG · 머리 글자만 흉내 낸 파일)은 거절이고 저장소 변화가 0이다", async () => {
    const h = animatedHarness({ wallpaper: { kind: "solid", id: "slate" } });
    const mp4 = Uint8Array.from([0, 0, 0, 24, ...asciiBytes("ftypmp42"), 0, 0, 0, 0, ...asciiBytes("mp42isom")]);
    const webm = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, ...asciiBytes("webm")]);
    const apng = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0, 0, 0, 8, ...asciiBytes("acTL"), 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, ...asciiBytes("IEND"), 0xae, 0x42, 0x60, 0x82,
    ]);
    const svg = Uint8Array.from(asciiBytes('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
    const spoofGif = Uint8Array.from([...asciiBytes("GIF89a"), ...asciiBytes("<svg></svg>")]);

    for (const [label, sample] of [
      ["MP4", mp4],
      ["WebM", webm],
      ["APNG", apng],
      ["SVG", svg],
    ] as const) {
      expect(await h.store.importPhoto(sample, sample.byteLength), label).toEqual({
        ok: false,
        reason: "unsupported-format",
      });
    }
    expect(await h.store.importPhoto(spoofGif, spoofGif.byteLength)).toEqual({
      ok: false,
      reason: "animated-rejected",
      rejection: "malformed-container",
    });
    expect(h.photos.writes).toBe(0);
    expect(h.photos.record).toBeNull();
    expect(h.appearance.wallpaper).toEqual({ kind: "solid", id: "slate" });
  });

  it("상한 다섯 초과 파일은 저장 전에 닫힌 까닭으로 거절되고, 「멈춘 사진으로 쓰기」를 누를 때만 사진 길로 저장한다", async () => {
    const h = animatedHarness();
    const cases: ReadonlyArray<readonly [string, Uint8Array, string]> = [
      ["3MB 초과", buildTestAnimatedGif({ extraPayloadBytes: 3_000_000 }), "file-too-large"],
      ["긴 변 1921", buildTestAnimatedGif({ width: 1921, height: 100 }), "dimensions-too-large"],
      ["12초 초과", buildTestAnimatedGif({ frameCount: 2, delayCs: 601 }), "duration-too-long"],
      ["241장", buildTestAnimatedGif({ frameCount: 241, delayCs: 2 }), "too-many-frames"],
      ["1억 픽셀 초과", buildTestAnimatedGif({ width: 1000, height: 1000, frameCount: 101, delayCs: 5 }), "total-pixels-too-large"],
    ];
    for (const [label, sample, reason] of cases) {
      expect(await h.store.importPhoto(sample, sample.byteLength), label).toEqual({
        ok: false,
        reason: "animated-rejected",
        rejection: reason,
      });
    }
    expect(h.photos.writes).toBe(0);
    expect(h.photos.record).toBeNull();

    // 사용자가 명시적으로 「멈춘 사진으로 쓰기」를 눌렀을 때만 사진 길(JPEG 1장, animated 없음)로 저장된다.
    const overDim = cases[1][1];
    expect(await h.store.importStillPhoto(overDim, overDim.byteLength)).toEqual({ ok: true });
    expect(h.photos.writes).toBe(1);
    expect(h.photos.record?.type).toBe("image/jpeg");
    expect(h.photos.record?.animated).toBeUndefined();
  });

  it("다른 배경을 고르거나 로그아웃하면 멈춘 장과 움직이는 원본 둘 다 저장소에서 지워진다", async () => {
    const h = animatedHarness();
    const gif = buildTestAnimatedGif();
    await h.store.importPhoto(gif, gif.byteLength);
    expect(h.photos.record?.animated).toBeDefined();

    h.store.choose({ kind: "preset", id: "bam" });
    await Promise.resolve();
    expect(h.photos.record).toBeNull();
    expect(h.store.getView()).toEqual({ status: "none" });
    expect(h.onWallpaperChanged).toHaveBeenCalled();
  });

  it("끄는 상수를 닫으면 움직이는 파일이 멈춘 한 장으로 저장되고, 이미 저장된 움직이는 원본은 읽지 않는다", async () => {
    // 1) 닫힌 상태에서 움직이는 GIF 업로드 → 멈춘 JPEG 한 장만 저장
    const closed = animatedHarness({ animatedOpen: () => false });
    const gif = buildTestAnimatedGif();
    expect(await closed.store.importPhoto(gif, gif.byteLength)).toEqual({ ok: true });
    expect(closed.photos.record?.type).toBe("image/jpeg");
    expect(closed.photos.record?.animated).toBeUndefined();
    expect(closed.store.getView()).toMatchObject({ status: "ready" });
    expect((closed.store.getView() as { animatedDataUrl?: string }).animatedDataUrl).toBeUndefined();

    // 2) 이미 움직이는 원본이 저장소에 들어 있는 상태에서 닫힌 빌드로 시작 → 원본을 읽지 않는다
    const loaded = animatedHarness({
      animatedOpen: () => false,
      wallpaper: { kind: "image", width: 64, height: 48, rev: 77 },
    });
    loaded.photos.record = {
      v: 1,
      rev: 77,
      type: "image/jpeg",
      bytes: bytes(120),
      width: 64,
      height: 48,
      thumb: "data:image/jpeg;base64,t",
      animated: {
        format: "gif",
        type: "image/gif",
        bytes: gif.slice().buffer,
        width: 64,
        height: 48,
        frameCount: 2,
        durationMs: 100,
      },
    };
    await loaded.store.ensureLoaded();
    expect(loaded.dataUrlOfBytes).toHaveBeenCalledTimes(1);
    expect(loaded.dataUrlOfBytes).toHaveBeenCalledWith(loaded.photos.record.bytes, "image/jpeg");
    expect(loaded.store.getView()).toEqual({
      status: "ready",
      dataUrl: "data:image/jpeg;base64,len120",
      thumb: "data:image/jpeg;base64,t",
      rev: 77,
    });
  });

  it("저장된 움직이는 그림을 읽을 때도 코어 판정을 다시 거쳐 변조·형식 불일치는 거절하고 멈춘 첫 장으로 물러난다(음성/양성 대조)", async () => {
    const validGif = buildTestAnimatedGif({ width: 64, height: 48, frameCount: 2, delayCs: 5 });

    // 양성 대조: 정상 움직이는 GIF는 코어 재판정을 통과해 animatedDataUrl이 올라온다.
    const okWorld = animatedHarness({
      wallpaper: { kind: "image", width: 64, height: 48, rev: 88 },
    });
    okWorld.photos.record = {
      v: 1,
      rev: 88,
      type: "image/jpeg",
      bytes: bytes(100),
      width: 64,
      height: 48,
      thumb: "data:image/jpeg;base64,t",
      animated: {
        format: "gif",
        type: "image/gif",
        bytes: validGif.slice().buffer,
        width: 64,
        height: 48,
        frameCount: 2,
        durationMs: 100,
      },
    };
    await okWorld.store.ensureLoaded();
    expect(okWorld.store.getView()).toMatchObject({
      status: "ready",
      dataUrl: "data:image/jpeg;base64,len100",
      animatedFormat: "gif",
    });
    expect(
      okWorld.store.getView().status === "ready" ? (okWorld.store.getView() as { animatedDataUrl?: string | null }).animatedDataUrl : null
    ).toBeTruthy();

    // 음성 대조 1: format은 gif이지만 바이트가 SVG로 변조된 경우 → 멈춘 첫 장으로 물러난다.
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const tamperedSvg = animatedHarness({
      wallpaper: { kind: "image", width: 64, height: 48, rev: 89 },
    });
    tamperedSvg.photos.record = {
      v: 1,
      rev: 89,
      type: "image/jpeg",
      bytes: bytes(100),
      width: 64,
      height: 48,
      thumb: "data:image/jpeg;base64,t",
      animated: {
        format: "gif",
        type: "image/gif",
        bytes: svgBytes.slice().buffer,
        width: 64,
        height: 48,
        frameCount: 2,
        durationMs: 100,
      },
    };
    await tamperedSvg.store.ensureLoaded();
    expect(tamperedSvg.store.getView()).toEqual({
      status: "ready",
      dataUrl: "data:image/jpeg;base64,len100",
      thumb: "data:image/jpeg;base64,t",
      rev: 89,
    });

    // 음성 대조 2: format 필드가 webp인데 실제 바이트는 gif인 불일치 → 멈춘 첫 장으로 물러난다.
    const mismatch = animatedHarness({
      wallpaper: { kind: "image", width: 64, height: 48, rev: 90 },
    });
    mismatch.photos.record = {
      v: 1,
      rev: 90,
      type: "image/jpeg",
      bytes: bytes(100),
      width: 64,
      height: 48,
      thumb: "data:image/jpeg;base64,t",
      animated: {
        format: "webp",
        type: "image/webp",
        bytes: validGif.slice().buffer,
        width: 64,
        height: 48,
        frameCount: 2,
        durationMs: 100,
      },
    };
    await mismatch.store.ensureLoaded();
    expect(mismatch.store.getView()).toEqual({
      status: "ready",
      dataUrl: "data:image/jpeg;base64,len100",
      thumb: "data:image/jpeg;base64,t",
      rev: 90,
    });
  });
});
