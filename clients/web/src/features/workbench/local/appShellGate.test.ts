import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// AppShell은 소켓·라우터·다이얼로그 제공자를 한꺼번에 세우는 셸이라 렌더 시험이
// 무겁다. 터미널의 문지기만 소스로 잰다: 브라우저 탭에는 로컬 PTY가 없으므로
// 터미널(과 ⌃` 전역 키)이 붙지 않아야 한다(#2774). 헤더 버튼 쪽은
// workSurfaceEntryPoints.test.tsx가 렌더로 잰다.
const src = readFileSync(
  fileURLToPath(new URL("../../../app/AppShell.tsx", import.meta.url)),
  "utf8"
);

describe("AppShell 로컬 도크 문지기", () => {
  it("도크는 데스크탑 셸에서만, 스트레스 측정이 아닐 때만 붙는다", () => {
    expect(src).toMatch(/const localTerminal = isDesktop\(\) && !stress;/);
    const mounts = src.match(/<(?:LocalTerminalDock|ConnectedTerminalDock)\b/g) ?? [];
    expect(mounts.length).toBe(1);
    // #2854: 「내 작업」 격자가 같은 세션을 그리는 동안 도크는 붙지 않는다. 둘이 함께
    // 서면 한 칸의 PTY에 xterm이 둘 붙는다.
    // #2779: 제품 도크는 A 칸 원천을 붙인 `ConnectedTerminalDock`이다(같은 도크 하나).
    expect(src).toMatch(/\{localTerminal && !myWorkTab && <ConnectedTerminalDock \/>\}/);
    expect(src).toMatch(/const myWorkTab = isMyWorkTab\(routePath, shellLocation\.search, localTerminal\);/);
  });

  // #8091: 본문 판의 형제로 서서 자리와 크기를 스스로 셸에 건다. 이 셸이 터미널의 여닫기나 크기를 구독하면 폭을 끄는 동안
  // 대화 목록까지 프레임마다 다시 그려진다.
  it("터미널은 본문 판의 형제로 서고, 셸은 터미널의 상태를 구독하지 않는다", () => {
    const mainEnd = src.indexOf("</main>");
    const mount = src.indexOf("<ConnectedTerminalDock");
    expect(mainEnd).toBeGreaterThan(0);
    expect(mount).toBeGreaterThan(mainEnd);
    expect(src.slice(mainEnd, mount)).not.toContain("</div>");
    expect(src).not.toMatch(/useDockState|useDockPlace|workbench\/local\/dock/);
  });
});
