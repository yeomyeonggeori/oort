import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

// 채널을 여는 길에 연결 창이 다시 실리지 않게 한다(#8029). 배포 산출물은 `gates/gate-boot-bundle.mjs`가 재고, 여기서는
// 빌드하지 않고도 어느 파일이 되돌렸는지 안다.
describe("에이전트 연결 창은 처음 열 때 받는다 (#8029)", () => {
  it("멤버 추가 창은 늦게 받는 쪽을 쓰고, 안내를 여는 순간 받기 시작한다", () => {
    const dialog = source("../channels/AddChannelMemberDialog.tsx");
    expect(dialog).toContain('from "@/features/hostedAgents/LazyHostedAgentWizard"');
    expect(dialog).not.toContain('from "@/features/hostedAgents/HostedAgentWizard"');
    expect(dialog).toContain("HostedAgentWizard.preload()");
  });
});
