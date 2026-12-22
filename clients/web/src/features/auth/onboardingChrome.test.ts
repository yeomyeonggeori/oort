import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readComposedTokensCss } from "../../../scripts/lib/cssSource.mjs";

const connectPageSource = readFileSync(
  fileURLToPath(new URL("./ConnectPage.tsx", import.meta.url)),
  "utf8"
);
const tokensCss = readComposedTokensCss();

describe("S1/S2 step chrome contract (#1882)", () => {
  it("uses AppTitlebar drag/inset rules and a labelled ghost back button", () => {
    expect(connectPageSource).toContain("titlebarDragProps(IS_TAURI)");
    expect(connectPageSource).toContain("onboarding-step-chrome");
    expect(connectPageSource).toContain("ArrowLeft");
    expect(connectPageSource).toContain('variant="ghost"');
    expect(connectPageSource).toContain("onPointerDown");
    expect(connectPageSource).not.toMatch(
      /data-testid="onboarding-back"[\s\S]{0,500}underline/
    );
  });

  it("opens the traffic-light inset only on the drag-region attribute", () => {
    const block = tokensCss.match(
      /@utility onboarding-step-chrome \{[\s\S]*?\n\}/
    )?.[0];
    expect(block).toBeTruthy();
    expect(block).toContain("&[data-tauri-drag-region]");
    expect(block).toContain("padding-inline-start: var(--titlebar-inset)");
    expect(block).not.toContain("display: none");
  });
});

describe("머리 줄의 칸은 자식 순서가 아니라 자리로 정해진다 (#5101, 검증 줄 M1)", () => {
  // 소스 검사이고 렌더 검사가 아니다: jsdom은 격자를 배치하지 않는다. 렌더된 칩의 자리(D0와 D1의 오른쪽 끝,
  // 1440·390)는 `scripts/capture-5101.mjs`가 번들 Chromium으로 잰다. 이 단정은 그 수리가 되돌려지는 것을
  // 단위 시험이 먼저 알려 주는 한 줄이다.
  const frameRule = (selector: string) =>
    tokensCss.match(
      new RegExp(
        `\\.onboarding-frame > \\.onboarding-step-chrome${selector} \\{[\\s\\S]*?\\n\\}`
      )
    )?.[0];

  it("세 칸(뒤로 · 점 · 끝)이고, 첫 자식은 첫째 칸·끝 자식(언어 칩)은 진행 점이 없어도 셋째 칸에 못 박힌다", () => {
    expect(frameRule("")).toContain("grid-template-columns: 1fr auto 1fr");
    const first = frameRule(" > :first-child");
    expect(first).toContain("grid-column: 1");
    expect(first).toContain("justify-self: start");
    const last = frameRule(" > :last-child");
    expect(last).toContain("grid-column: 3");
    expect(last).toContain("justify-self: end");
  });
});

describe("첫 화면의 장면 (#8155, owner 확정 「나」)", () => {
  const scene = readFileSync(fileURLToPath(new URL("./scene/EntryScene.tsx", import.meta.url)), "utf8");
  const sceneCss = readFileSync(fileURLToPath(new URL("./scene/entryScene.css", import.meta.url)), "utf8");

  it("로그인 전 화면 넷이 한 틀에 서고 옛 두 칸 틀은 없다", () => {
    const claim = readFileSync(fileURLToPath(new URL("./ClaimPage.tsx", import.meta.url)), "utf8");
    expect(connectPageSource).toMatch(/<EntryScene\b/);
    expect(claim).toMatch(/<EntryScene\b/);
    expect(connectPageSource).not.toMatch(/<OnboardingFrame\b/);
    expect(claim).not.toMatch(/<OnboardingFrame\b/);
    expect(tokensCss).not.toContain(".onboarding-welcome-hero");
  });

  it("큰 oort 글자는 글꼴이 아니라 윤곽이라 기기마다 같다", () => {
    expect(scene).toMatch(/<OortWord className="entry-word"/);
    expect(sceneCss).not.toMatch(/\.entry-word \{[^}]*font/);
  });

  it("색은 토큰에만 있고, 움직임 줄이기에서는 장면이 멈춘다", () => {
    // 주석의 이슈 번호(#8155)는 색이 아니다.
    expect(sceneCss.replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    const still = sceneCss.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/)?.[0] ?? "";
    for (const part of [".entry-cometto-body", ".entry-cometto-eyes", ".entry-cometto-spark"]) expect(still).toContain(part);
    expect(still).toContain("animation: none");
  });
});
