// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateSanitizeResult, inspectImageMarkers } from "@momo/core/features/attachments/imageSanitizeInspect";
import { installCoreHost, resetCoreHost, type SessionPort } from "@momo/core/runtime/host";

import { ExpressionHttpError, expressionHttpTransport } from "./transport";

// #7359 — 표정 multipart 올리기 길(사진으로 만들기 · 초안 파일 교체 · 가져오기 올리기)도 보내기 전에 사진을 정리한다.

const WS = "00000000-0000-0000-0000-000000000001";
const FIXTURES_DIR = resolve(process.cwd(), "../../packages/momo-core/src/features/attachments/__fixtures__/image-sanitize");
const WEB_SRC_DIR = resolve(process.cwd(), "src");

const ROADS = [
  { name: "사진으로 만들기", method: "POST", path: `/v1/workspaces/${WS}/expressions/photo-drafts`, body: { provider: "x" } },
  { name: "초안 파일 교체", method: "PUT", path: `/v1/workspaces/${WS}/expression-drafts/d1/file`, body: undefined },
  { name: "가져오기 올리기", method: "POST", path: `/v1/workspaces/${WS}/expressions/uploads`, body: { name: "x" } },
] as const;

function fixture(name: string) { return new Uint8Array(readFileSync(resolve(FIXTURES_DIR, name))); }
function makeFile(bytes: Uint8Array, name: string, type: string) { const copy = new Uint8Array(bytes.byteLength); copy.set(bytes); return new File([copy], name, { type }); }
async function bytesOf(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") return new Uint8Array(await blob.arrayBuffer());
  return new Promise((ok, fail) => { const reader = new FileReader(); reader.onload = () => ok(new Uint8Array(reader.result as ArrayBuffer)); reader.onerror = () => fail(new Error("read")); reader.readAsArrayBuffer(blob); });
}

// jsdom의 Blob에는 text()가 없어서 답을 읽는 자리만 채운다(보내는 쪽 단정과 무관).
if (typeof Blob.prototype.text !== "function") {
  Blob.prototype.text = function text(this: Blob) { return bytesOf(this).then((b) => new TextDecoder().decode(b)); };
}

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  const port: SessionPort = {
    getAccessToken: () => "at", getRefreshToken: () => "rt", getPersistedSession: () => null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => {},
  };
  installCoreHost({ apiBase: () => "http://oort.test", absoluteApiBase: () => "http://oort.test", buildMode: () => "test", session: port });
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { resetCoreHost(); vi.unstubAllGlobals(); });

describe("표정 multipart 올리기 정리 (#7359)", () => {
  for (const road of ROADS) {
    it(`${road.name}: 위치 정보가 든 사진은 정리된 바이트로 나가고 표지 0건`, async () => {
      const before = fixture("photo-gps-meta.jpg");
      expect(inspectImageMarkers(before).count).toBeGreaterThan(0);
      await expressionHttpTransport.json({ method: road.method, path: road.path, body: road.body, file: makeFile(before, "p.jpg", "image/jpeg") });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const form = (fetchMock.mock.calls[0]![1] as RequestInit).body as FormData;
      const sent = await bytesOf(form.get("file") as Blob);
      expect(inspectImageMarkers(sent).count).toBe(0);
      expect(evaluateSanitizeResult(before, sent).passed).toBe(true);
    });

    it(`${road.name}: 깨진 사진은 요청 0건이고 기존 실패 갈래(ExpressionHttpError 0)로 떨어진다`, async () => {
      const error = await expressionHttpTransport.json({ method: road.method, path: road.path, body: road.body, file: makeFile(fixture("corrupt.jpg"), "b.jpg", "image/jpeg") }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ExpressionHttpError);
      expect((error as ExpressionHttpError).status).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }
});

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = resolve(dir, e.name);
    if (e.isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(e.name) && !/\.(test|spec)\.(ts|tsx)$/.test(e.name) ? [full] : [];
  });
}

describe("파일을 보내는 자리 전수 가드 (#7359)", () => {
  /** FormData · XHR로 파일을 싣는 자리. 사진이 지나가므로 모두 sanitizeImageFile을 먼저 부른다. */
  const SANITIZED = ["features/expressions/transport.ts"];
  /** 같은 기준의 다른 길. putAttachmentBytes 호출 자리는 imageSanitize.otherUploads.test.tsx가 따로 대조한다. */
  const DELEGATED = ["features/attachments/uploadTransport.ts"];
  /** 사진이 아닌 파일만 보내는 예외(까닭과 함께). 지금은 없다. */
  const NON_IMAGE_EXCEPTIONS: Record<string, string> = {};

  it("FormData · xhr.send(파일)로 파일을 보내는 모든 자리를 대조하고, 사진 길은 보내기 전에 정리한다", () => {
    const senders: string[] = [];
    for (const full of walk(WEB_SRC_DIR)) {
      const rel = relative(WEB_SRC_DIR, full).replaceAll("\\", "/");
      if (/\bnew FormData\b|\bxhr\.send\(|body:\s*(file|blob|bytes)\b/.test(readFileSync(full, "utf8"))) senders.push(rel);
    }
    expect(senders.sort()).toEqual([...SANITIZED, ...DELEGATED, ...Object.keys(NON_IMAGE_EXCEPTIONS)].sort());
    for (const rel of SANITIZED) {
      const source = readFileSync(resolve(WEB_SRC_DIR, rel), "utf8");
      expect(source).toMatch(/import\s*\{[^}]*\bsanitizeImageFile\b[^}]*\}\s*from/);
      const sanitizeIdx = source.indexOf("sanitizeImageFile(");
      expect(sanitizeIdx).toBeGreaterThan(-1);
      expect(sanitizeIdx).toBeLessThan(source.indexOf("new FormData"));
    }
  });
});
