import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// =============================================================================
// oort 마크 C2-04 Bubble의 한 원본 규칙 (#2650).
//
// 기하는 scripts/brand-mark.mjs 하나에서 나온다. 거기서 SVG 정본
// (docs/brand/mark/*.svg)이 생성되고, OortMark.tsx에는 그 path를 옮겨 적는다.
// 옮겨 적은 사본이 어긋나면 문서와 앱 안 로고가 다른 마크가 된다(#2650 N-1). 이 파일은 그 어긋남을 잰다.
// =============================================================================

const WEB_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const REPO_ROOT = join(WEB_ROOT, "..", "..");
const MARK_DIR = join(REPO_ROOT, "docs/brand/mark");

const read = (path: string) => readFileSync(path, "utf8");
const paths = (svg: string) => [...svg.matchAll(/<path\b[^>]*\sd="([^"]+)"/g)].map((m) => m[1]);

function componentGeometry(optical: "small" | "display") {
  const source = read(join(WEB_ROOT, "src/design/brand/OortMark.tsx"));
  const block = source.match(new RegExp(`${optical}: \\{([\\s\\S]*?)\\n  \\}`))?.[1] ?? "";
  const ring = block.match(/ring: "([^"]+)"/)?.[1];
  const satellite = block.match(/satellite: "([^"]+)"/)?.[1];
  return [ring, satellite];
}

describe("oort 마크는 한 기하에서 나온다", () => {
  it("커밋된 SVG가 생성기 출력과 같다", () => {
    // --check는 파일을 쓰지 않고, 다르면 exit 1로 끝난다.
    expect(() =>
      execFileSync(process.execPath, [join(WEB_ROOT, "scripts/brand-mark.mjs"), "--check"], {
        stdio: "pipe",
      })
    ).not.toThrow();
  });

  it("OortMark small은 16~32px 보정판, display는 64 격자 정본과 같은 path다", () => {
    const small = paths(read(join(MARK_DIR, "oort-mark-small-black.svg")));
    const regular = paths(read(join(MARK_DIR, "oort-mark-black.svg")));
    expect(small).toHaveLength(2);
    expect(regular).toHaveLength(2);
    expect(componentGeometry("small")).toEqual(small);
    expect(componentGeometry("display")).toEqual(regular);
    expect(small).not.toEqual(regular);
  });

  it("배경 없는 판은 OortMark small과 같은 마크다", () => {
    const small = paths(read(join(MARK_DIR, "oort-mark-small-black.svg")));
    expect(paths(read(join(WEB_ROOT, "public/oort-mark.svg")))).toEqual(small);
  });

  it("index.html과 매니페스트가 가리키는 아이콘 파일이 전부 있다", () => {
    const html = read(join(WEB_ROOT, "index.html"));
    const manifest = JSON.parse(read(join(WEB_ROOT, "public/manifest.json"))) as {
      icons: Array<{ src: string }>;
    };
    const hrefs = [...html.matchAll(/<link rel="(?:icon|apple-touch-icon)"[^>]*href="([^"]+)"/g)].map(
      (m) => m[1]
    );
    expect(hrefs).toEqual(["/favicon-16.png", "/favicon-32.png", "/apple-touch-icon.png"]);
    for (const src of [...hrefs, ...manifest.icons.map((icon) => icon.src)]) {
      expect(existsSync(join(WEB_ROOT, "public", src)), src).toBe(true);
    }
  });
});

// ---- 메신저 카드 (#4253, ADR-0243 D14) ------------------------------------------

/** JPEG의 틀 머리(SOF)에 적힌 폭과 높이. */
function jpegSize(bytes: Buffer): string {
  for (let at = 2; at < bytes.length; at += 2 + bytes.readUInt16BE(at + 2)) {
    const marker = bytes[at + 1];
    if (marker >= 0xc0 && marker <= 0xc3) return `${bytes.readUInt16BE(at + 7)}x${bytes.readUInt16BE(at + 5)}`;
  }
  return "";
}

describe("서버 주소를 메신저에 붙이면 뜨는 카드", () => {
  const html = read(join(WEB_ROOT, "index.html"));
  const said = (name: string) =>
    new RegExp(`<meta (?:property|name)="${name}" content="([^"]*)"`).exec(html)?.[1];

  it("제목 · 설명 · 그림이 있고 그림은 적힌 크기 그대로다", () => {
    expect(said("og:title")).toBe("oort");
    expect(said("og:description")).toBe("사람과 에이전트가 같이 쓰는 메신저예요.");
    expect(said("description")).toBe(said("og:description"));
    expect(said("twitter:card")).toBe("summary_large_image");
    expect(said("og:image")).toBe("/cards/card.jpg");
    expect(`${said("og:image:width")}x${said("og:image:height")}`).toBe("1200x630");
  });

  it("초대 카드의 미리보기가 쓰는 세 그림도 같은 크기다", () => {
    for (const file of ["card.jpg", "card-ko.jpg", "card-en.jpg"]) {
      expect(jpegSize(readFileSync(join(WEB_ROOT, "public/cards", file))), file).toBe("1200x630");
    }
  });
});

// ---- 그림 원본 (#2732 R2, #8158) -----------------------------------------------
//
// 앱 아이콘과 폰의 옛 표정은 owner가 고른 그림을 그대로 쓴다. 파생은 만드는 스크립트의
// --check가 본다. 여기서는 그 검사의 전제만 본다: 원본이 고른 파일 그대로이고, 스크립트가
// 같은 해시를 고정한다. 앱 안의 코메토는 cometto.test.tsx가 본다(#8179).

describe("앱 아이콘 · 폰의 옛 표정은 owner가 고른 그림에서 나온다", () => {
  it.each([
    ["docs/brand/cometto/app-icon/cometto.png", join(REPO_ROOT, "scripts/desktop/render_app_icons.sh")],
    ...["light", "ring", "ring2", "clear"].map((name) => [
      `docs/brand/cometto/app-icon/choices/${name}.png`,
      join(REPO_ROOT, "scripts/desktop/render_app_icons.sh"),
    ]),
    ["docs/brand/cometto/K6-flat-dark.png", join(WEB_ROOT, "scripts/cometto-faces.mjs")],
  ])("%s", (file, script) => {
    const sha = createHash("sha256").update(readFileSync(join(REPO_ROOT, file))).digest("hex");
    expect(read(script)).toContain(sha);
  });
});
