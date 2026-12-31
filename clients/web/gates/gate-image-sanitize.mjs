#!/usr/bin/env node
// GATE: #7345 웹 · 데스크탑 사진 올리기 전 메타데이터 정리 실제 브라우저 검증
//
// 실제 Chromium 브라우저에서:
// 1) 규칙 칸 시험 자료 6종(JPEG · PNG · 멈춘 WebP · 움직이는 WebP · 움직이는 GIF · 세로 EXIF 6 JPEG)을
//    실제 draftStore + XMLHttpRequest로 업로드한 뒤, 서버에서 **다시 내려받은 바이트**에 대해
//    코어 판정 함수(`inspectImageMarkers`, `evaluateSanitizeResult`)로 표지 0건 · 프레임 수 유지 · 방향 보존 ·
//    가로세로 일치를 단정한다(흉내 낸 캔버스 0).
// 2) 움직이는 GIF · WebP가 실제 <img>에서 디코딩되고, 세로 JPEG가 받은 쪽 <img>에서 세로(naturalHeight > naturalWidth)로
//    보임을 단정한다.
// 3) 선언 가로세로(ADR-0151 증보 9 `PUT /media`)가 올라간 바이트에서 잰 값과 같고, 초안 썸네일도 정상 디코드됨을 단정한다.
// 4) HEIC 파일 카드도 개인정보가 없는지 확인한다.
// 5) 깨진 사진(corrupt.jpg)은 업로드 요청 0건 + 기존 실패 상태(`failed`, `unavailable`)임을 단정한다.
// 6) 12MP(4000×3000) JPEG 정리가 1초 안이며, 정리하는 동안 50ms 초과 긴 작업이 0건임을 단정한다.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { chromium } from "playwright";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = resolve(
  webRoot,
  "../../packages/momo-core/src/features/attachments/__fixtures__/image-sanitize",
);
const ORIGIN = "http://localhost";

function assert(cond, message) {
  if (!cond) {
    throw new Error(`GATE ASSERTION FAILED: ${message}`);
  }
}

function loadFixture(name) {
  return new Uint8Array(readFileSync(resolve(fixturesDir, name)));
}

/** photo-gps-meta.jpg에서 APP1(EXIF/XMP)/COM/IPTC 세그먼트와 EOI 뒤 꼬리 바이트를 추출한다. */
function extractJpegMetadataAndTrailing(bytes) {
  const metaChunks = [];
  let pos = 2;
  let eoiEnd = bytes.length;
  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) break;
    const markerStart = pos;
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    const marker = bytes[pos++];
    if (marker === 0xd9) {
      eoiEnd = pos;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) continue;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    const segEnd = pos + segLen;
    if (marker === 0xe1 || marker === 0xfe || marker === 0xed) {
      metaChunks.push(bytes.subarray(markerStart, segEnd));
    }
    pos = segEnd;
    if (marker === 0xda) {
      while (pos < bytes.length - 1) {
        if (
          bytes[pos] === 0xff &&
          bytes[pos + 1] !== 0x00 &&
          !(bytes[pos + 1] >= 0xd0 && bytes[pos + 1] <= 0xd7)
        ) {
          break;
        }
        pos++;
      }
    }
  }
  const totalMeta = metaChunks.reduce((acc, c) => acc + c.length, 0);
  const meta = new Uint8Array(totalMeta);
  let cursor = 0;
  for (const c of metaChunks) {
    meta.set(c, cursor);
    cursor += c.length;
  }
  const trailing = bytes.subarray(eoiEnd);
  return { meta: Array.from(meta), trailing: Array.from(trailing) };
}

async function bundleHarness() {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    root: webRoot,
    resolve: {
      alias: {
        "@": resolve(webRoot, "src"),
        "@momo/core": resolve(webRoot, "../../packages/momo-core/src"),
      },
    },
    define: { "process.env.NODE_ENV": '"production"' },
    build: {
      write: false,
      minify: false,
      lib: {
        entry: resolve(webRoot, "gates/image-sanitize-harness.ts"),
        formats: ["iife"],
        name: "ImageSanitizeGateHarness",
      },
    },
  });
  const output = Array.isArray(result) ? result[0] : result;
  const chunk = output.output.find((item) => item.type === "chunk");
  if (!chunk?.code) throw new Error("Failed to bundle image-sanitize-harness.ts");
  return chunk.code;
}

async function main() {
  const harnessCode = await bundleHarness();

  let nextId = 1;
  let createUploadCount = 0;
  let putUploadCount = 0;
  const stored = new Map(); // id -> { bytes: Uint8Array, mime: string, name: string, declaredSize: number, declaredMedia: any }

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.route(`${ORIGIN}/**`, async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();

      if (url.pathname === "/" && method === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><html><body>
            <textarea id="composer-input"></textarea>
            <img id="received-img" />
            <script src="/harness.js"></script>
          </body></html>`,
        });
        return;
      }

      if (url.pathname === "/harness.js" && method === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/javascript; charset=utf-8",
          body: harnessCode,
        });
        return;
      }

      if (method === "POST" && url.pathname.endsWith("/attachments/uploads")) {
        createUploadCount++;
        const body = JSON.parse(req.postData() ?? "{}");
        const id = `att-${nextId++}`;
        stored.set(id, {
          bytes: null,
          mime: body.mime,
          name: body.name,
          declaredSize: body.size,
          declaredMedia: null,
        });
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({
            id,
            status: "pending",
            uploadUrl: `${ORIGIN}/upload/${id}`,
          }),
        });
        return;
      }

      if (method === "PUT" && url.pathname.startsWith("/upload/")) {
        putUploadCount++;
        const id = url.pathname.slice("/upload/".length);
        const buf = req.postDataBuffer();
        const entry = stored.get(id);
        if (entry) {
          entry.bytes = buf ? new Uint8Array(buf) : new Uint8Array(0);
        }
        await route.fulfill({ status: 200, body: "ok" });
        return;
      }

      const completeMatch = url.pathname.match(/\/attachments\/([^/]+)\/complete$/);
      if (method === "POST" && completeMatch) {
        const id = completeMatch[1];
        const entry = stored.get(id);
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            id,
            channelId: "00000000-0000-7000-8000-000000000002",
            uploaderMemberId: "00000000-0000-7000-8000-000000000099",
            name: entry?.name ?? "file",
            mime: entry?.mime ?? "application/octet-stream",
            size: entry?.bytes?.byteLength ?? 0,
            status: "complete",
            createdAtMs: Date.now(),
          }),
        });
        return;
      }

      const mediaMatch = url.pathname.match(/\/attachments\/([^/]+)\/media$/);
      if (method === "PUT" && mediaMatch) {
        const id = mediaMatch[1];
        const body = JSON.parse(req.postData() ?? "{}");
        const entry = stored.get(id);
        if (entry) {
          entry.declaredMedia = body;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
        return;
      }

      if (method === "GET" && url.pathname.startsWith("/download/")) {
        const id = url.pathname.slice("/download/".length);
        const entry = stored.get(id);
        if (!entry || !entry.bytes) {
          await route.fulfill({ status: 404 });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: entry.mime,
          body: Buffer.from(entry.bytes),
        });
        return;
      }

      await route.fulfill({ status: 404 });
    });

    await page.goto(`${ORIGIN}/`, { waitUntil: "load" });

    // 1) 규칙 칸 시험 자료 6종: 업로드 → 서버에서 다시 내려받은 바이트 검증
    const cases = [
      { file: "photo-gps-meta.jpg", mime: "image/jpeg", expectedW: 24, expectedH: 16, expectedFrames: 1 },
      { file: "photo-gps-meta.png", mime: "image/png", expectedW: 24, expectedH: 16, expectedFrames: 1 },
      { file: "photo-gps-meta.webp", mime: "image/webp", expectedW: 24, expectedH: 16, expectedFrames: 1 },
      { file: "anim-gps-meta.webp", mime: "image/webp", expectedW: 16, expectedH: 16, expectedFrames: 3 },
      { file: "anim-gps-meta.gif", mime: "image/gif", expectedW: 16, expectedH: 16, expectedFrames: 3 },
      { file: "portrait-orientation-6.jpg", mime: "image/jpeg", expectedW: 16, expectedH: 24, expectedFrames: 1 },
    ];

    for (const tc of cases) {
      const beforeBytes = loadFixture(tc.file);
      const uploadRes = await page.evaluate(
        (arg) => window.__imageSanitizeGate.uploadFixture(arg),
        { name: tc.file, mime: tc.mime, bytes: Array.from(beforeBytes) },
      );

      assert(
        uploadRes.status === "uploaded",
        `${tc.file}: expected uploaded, got ${uploadRes.status} (${uploadRes.issue})`,
      );
      assert(uploadRes.attachmentId, `${tc.file}: missing attachmentId`);
      assert(uploadRes.thumbnailOk, `${tc.file}: draft thumbnail decode failed`);

      // 서버에서 다시 내려받은 바이트(GET /download/:id)
      const downloadedArray = await page.evaluate(async (dlUrl) => {
        const res = await fetch(dlUrl);
        if (!res.ok) throw new Error(`download failed: ${res.status}`);
        return Array.from(new Uint8Array(await res.arrayBuffer()));
      }, `${ORIGIN}/download/${uploadRes.attachmentId}`);
      const downloadedBytes = new Uint8Array(downloadedArray);

      const entry = stored.get(uploadRes.attachmentId);
      assert(entry.declaredSize === downloadedBytes.byteLength, `${tc.file}: declared upload size mismatch`);

      // 코어 판정 함수로 검증
      const evalRes = await page.evaluate(
        ([b, a]) => window.__imageSanitizeGate.evaluateBytes(b, a),
        [Array.from(beforeBytes), downloadedArray],
      );
      assert(evalRes.passed, `${tc.file}: evaluateSanitizeResult failed: ${evalRes.reasons.join(", ")}`);
      assert(evalRes.afterMarkerCount === 0, `${tc.file}: markers remaining = ${evalRes.afterMarkerCount}`);
      assert(evalRes.afterFrameCount === tc.expectedFrames, `${tc.file}: frame count = ${evalRes.afterFrameCount}`);
      assert(evalRes.orientationCorrect, `${tc.file}: incorrect orientation`);
      assert(
        evalRes.afterDisplay.width === tc.expectedW && evalRes.afterDisplay.height === tc.expectedH,
        `${tc.file}: display size ${evalRes.afterDisplay.width}x${evalRes.afterDisplay.height} !== ${tc.expectedW}x${tc.expectedH}`,
      );

      // 선언한 가로·세로(ADR-0151 증보 9)가 올라간 바이트에서 잰 값과 같음
      assert(
        entry.declaredMedia &&
          entry.declaredMedia.width === tc.expectedW &&
          entry.declaredMedia.height === tc.expectedH,
        `${tc.file}: declaredMedia ${JSON.stringify(entry.declaredMedia)} !== ${tc.expectedW}x${tc.expectedH}`,
      );

      // 받은 쪽 <img>에서 실제로 로드했을 때 표시 크기 일치(세로 JPEG는 세로로 보임!)
      const renderedSize = await page.evaluate(async (imgUrl) => {
        const img = document.getElementById("received-img");
        await new Promise((resolveImg, rejectImg) => {
          img.onload = () => resolveImg();
          img.onerror = () => rejectImg(new Error("img load error"));
          img.src = imgUrl;
        });
        return { naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight };
      }, `${ORIGIN}/download/${uploadRes.attachmentId}`);
      assert(
        renderedSize.naturalWidth === tc.expectedW && renderedSize.naturalHeight === tc.expectedH,
        `${tc.file}: received <img> size ${renderedSize.naturalWidth}x${renderedSize.naturalHeight} !== ${tc.expectedW}x${tc.expectedH}`,
      );

      console.log(
        `  PASS ${tc.file} -> ${downloadedBytes.byteLength}B, markers=0, frames=${evalRes.afterFrameCount}, rendered=${renderedSize.naturalWidth}x${renderedSize.naturalHeight}, declared=${entry.declaredMedia.width}x${entry.declaredMedia.height}`,
      );
    }

    // 2) HEIC도 서버에서 다시 받아 표지를 확인한다
    const heicBytes = loadFixture("photo-gps-meta.heic");
    const heicRes = await page.evaluate(
      (arg) => window.__imageSanitizeGate.uploadFixture(arg),
      { name: "photo-gps-meta.heic", mime: "image/heic", bytes: Array.from(heicBytes) },
    );
    assert(heicRes.status === "uploaded", `HEIC: expected uploaded, got ${heicRes.status}`);
    const heicDownloadedArray = await page.evaluate(async (dlUrl) => {
      const res = await fetch(dlUrl);
      return Array.from(new Uint8Array(await res.arrayBuffer()));
    }, `${ORIGIN}/download/${heicRes.attachmentId}`);
    const heicInfo = await page.evaluate(bytes => window.__imageSanitizeGate.inspectBytes(bytes), heicDownloadedArray);
    assert(heicInfo.valid && heicInfo.format === "heic" && heicInfo.count === 0, "HEIC metadata or invalid image");
    console.log(`  PASS photo-gps-meta.heic -> markers=0 (${heicDownloadedArray.length}B)`);

    // 3) 깨진 사진은 올리지 않음 (요청 0건 + 기존 실패 상태)
    const uploadsBeforeCorrupt = createUploadCount;
    const putsBeforeCorrupt = putUploadCount;
    const corruptBytes = loadFixture("corrupt.jpg");
    const corruptRes = await page.evaluate(
      (arg) => window.__imageSanitizeGate.uploadFixture(arg),
      { name: "corrupt.jpg", mime: "image/jpeg", bytes: Array.from(corruptBytes) },
    );
    assert(corruptRes.status === "failed", `corrupt.jpg: expected failed, got ${corruptRes.status}`);
    assert(corruptRes.issue === "unavailable", `corrupt.jpg: expected unavailable, got ${corruptRes.issue}`);
    assert(createUploadCount === uploadsBeforeCorrupt, "corrupt.jpg triggered createAttachmentUpload!");
    assert(putUploadCount === putsBeforeCorrupt, "corrupt.jpg triggered putAttachmentBytes!");
    console.log("  PASS corrupt.jpg -> 0 upload requests, status=failed, issue=unavailable");

    // 4) 12MP(4000×3000) JPEG 성능(< 1000ms) + 50ms 초과 긴 작업 0건
    const { meta, trailing } = extractJpegMetadataAndTrailing(loadFixture("photo-gps-meta.jpg"));
    const perfRes = await page.evaluate(
      ([m, t]) => window.__imageSanitizeGate.benchmarkJpeg(m, t),
      [meta, trailing],
    );
    assert(perfRes.beforeMarkers > 0, "12MP test JPEG missing planted markers");
    assert(perfRes.ok, "12MP JPEG sanitize failed");
    assert(perfRes.afterMarkers === 0, `12MP JPEG markers remaining: ${perfRes.afterMarkers}`);
    assert(
      perfRes.afterWidth === 4000 && perfRes.afterHeight === 3000,
      `12MP dimensions wrong: ${perfRes.afterWidth}x${perfRes.afterHeight}`,
    );
    assert(perfRes.elapsedMs < 1000, `12MP JPEG took ${perfRes.elapsedMs}ms (>= 1000ms)`);
    assert(
      perfRes.longTasks.length === 0,
      `12MP JPEG caused long tasks (>50ms): ${JSON.stringify(perfRes.longTasks)}`,
    );
    console.log(
      `  PASS 12MP JPEG (4000x3000, ${perfRes.beforeBytesLength}B -> ${perfRes.afterBytesLength}B) -> elapsed=${perfRes.elapsedMs}ms (<1000ms), longTasks(>50ms)=0`,
    );

    const large = await page.evaluate(
      ([m, t]) => window.__imageSanitizeGate.benchmarkJpeg(m, t, true),
      [meta, trailing],
    );
    assert(large.beforeBytesLength >= 30_000_000, "30MB fixture too small");
    assert(large.ok && large.afterMarkers === 0 && large.afterWidth === 6000 && large.afterHeight === 4000,
      "30MB JPEG metadata or dimensions changed");
    assert(large.longTasks.length === 0, `30MB JPEG long tasks: ${JSON.stringify(large.longTasks)}`);
    console.log(`  PASS ${large.beforeBytesLength}B JPEG -> ${large.elapsedMs}ms, longTasks(>50ms)=0`);
    console.log("GATE PASS: image-sanitize (#7345)");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
