import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  OBJET_CATALOG_ONLY,
  OBJET_NAMES,
  OBJET_SIDE_PX,
  OBJET_TABLE,
  type ObjetSize,
} from "@momo/core/design/objets";
import { OBJET_PARTS, OBJET_STROKE } from "./objetArt.generated";

/**
 * 오브제 첫 묶음의 한 원본 (#6727). 원본은 docs/brand/objets/(SVG 스무 개 + 목록 catalog.json) 한 곳이고,
 * 웹 도형 목록 · 폰 래스터 목록 · 폰 목록(manifest)은 scripts/objets.mjs 가 거기서 만든다.
 *
 * 빨강이 되는 경우:
 *   - 원본 SVG · 목록을 한 글자라도 바꾸고 생성물을 다시 만들지 않으면 → 「생성물이 원본과 같다」
 *   - 목록 · 원본 파일 · 코어 이름표의 이름이 하나라도 어긋나면 → 「이름 스무 개」
 *   - 장면이 부르지 않는 이름에 「카탈로그 전용」 표시가 빠지거나, 쓰는 이름에 붙으면 → 「카탈로그 전용」
 *   - 목록의 크기 · 선 굵기가 코어 크기 단 · 웹 생성물과 어긋나면 → 「크기 표」
 *   - 목록이 적은 색 묶음과 tokens.css 의 objet-colors 가 어긋나면 → 「색 묶음」
 */

const WEB_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const REPO_ROOT = join(WEB_ROOT, "..", "..");
const SOURCE_DIR = join(REPO_ROOT, "docs/brand/objets");

interface Catalog {
  colors: Record<"ink" | "paper" | "accent", { file: string; token: string; binds: string }>;
  sizes: { id: "L" | "M" | "S"; px: number; strokeWidth: number }[];
  objets: { name: string; file: string; scenes: string[]; use: string[]; catalogOnly: boolean }[];
}
const catalog = JSON.parse(readFileSync(join(SOURCE_DIR, "catalog.json"), "utf8")) as Catalog;
const SIZE_OF_TIER: Record<"L" | "M" | "S", ObjetSize> = { L: "large", M: "medium", S: "small" };

describe("오브제 첫 묶음 — 한 원본", () => {
  it("생성물(웹 도형 목록 · 폰 래스터 목록 · 폰 목록)이 원본과 한 글자도 다르지 않다", () => {
    // --check-text 는 파일을 쓰지 않고, 다르면 exit 1 로 끝난다. 래스터 픽셀은 같은 스크립트의 --check 가 잰다.
    expect(() =>
      execFileSync(process.execPath, [join(WEB_ROOT, "scripts/objets.mjs"), "--check-text"], { stdio: "pipe" })
    ).not.toThrow();
  });

  it("이름 스무 개: 목록 = 원본 파일 = 코어 이름표 = 웹 도형 목록, 모두 그림이 실렸다", () => {
    const listed = catalog.objets.map((o) => o.name);
    const files = readdirSync(SOURCE_DIR)
      .filter((f) => f.endsWith(".svg"))
      .map((f) => f.replace(/\.svg$/, ""));
    expect(listed).toHaveLength(20);
    expect(new Set(listed).size).toBe(20);
    expect([...files].sort()).toEqual([...listed].sort());
    expect(catalog.objets.every((o) => o.file === `${o.name}.svg`)).toBe(true);
    expect([...OBJET_NAMES].sort()).toEqual([...listed].sort());
    expect(Object.keys(OBJET_PARTS).sort()).toEqual([...listed].sort());
    for (const name of OBJET_NAMES) expect(OBJET_TABLE[name], name).toBe(true);
  });

  it("카탈로그 전용: 장면이 부르지 않는 이름만 표시되고, 코어 목록과 같다", () => {
    for (const o of catalog.objets) {
      expect(o.catalogOnly, o.name).toBe(o.scenes.length === 0);
      expect(o.use.length, o.name).toBeGreaterThan(0);
    }
    const marked = catalog.objets.filter((o) => o.catalogOnly).map((o) => o.name);
    expect(marked.length).toBeGreaterThan(0);
    expect([...marked].sort()).toEqual([...OBJET_CATALOG_ONLY].sort());
  });

  it("크기 표: 목록의 크기 셋이 코어 크기 단과 같고, 선 굵기가 웹 생성물과 같다", () => {
    expect(catalog.sizes.map((s) => s.id).sort()).toEqual(["L", "M", "S"]);
    for (const s of catalog.sizes) {
      expect(OBJET_SIDE_PX[SIZE_OF_TIER[s.id]], s.id).toBe(s.px);
      expect(OBJET_STROKE[SIZE_OF_TIER[s.id]], s.id).toBe(s.strokeWidth);
    }
  });

  it("색 묶음: 목록이 적은 토큰 묶음이 tokens.css 의 objet-colors 그대로다", () => {
    const css = readFileSync(join(WEB_ROOT, "src/design/tokens.css"), "utf8");
    const utility = css.match(/@utility objet-colors \{([^}]*)\}/)?.[1] ?? "";
    expect(utility).not.toBe("");
    for (const role of ["ink", "paper", "accent"] as const) {
      const c = catalog.colors[role];
      expect(c.token, role).toBe(`--objet-${role}`);
      expect(utility, role).toMatch(new RegExp(`${c.token}: var\\(${c.binds}\\);`));
    }
  });

  it("마스코트(코메토 · 오무)는 이 묶음에 없다", () => {
    for (const o of catalog.objets) {
      expect(o.name, o.name).not.toMatch(/kom+e?t+o|omu|mascot/);
    }
    for (const f of readdirSync(SOURCE_DIR)) expect(f).toMatch(/^([a-z]+(-[a-z]+)*\.svg|catalog\.json)$/);
  });
});
