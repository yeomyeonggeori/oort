import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

// 채널을 여는 길에 이 창들이 다시 실리지 않게 한다(#8029). 배포 산출물은 `gates/gate-boot-bundle.mjs`가 재고, 여기서는
// 빌드하지 않고도 어느 파일이 되돌렸는지 안다.
describe("채널 위에 서는 창은 처음 열 때 받는다 (#8029 · #8092)", () => {
  const provider = source("../channels/AddChannelMemberProvider.tsx");

  it("연결 창은 늦게 받는 쪽을 쓰고, 안내를 여는 순간 받기 시작한다", () => {
    expect(provider).toContain('from "@/features/hostedAgents/LazyHostedAgentWizard"');
    expect(provider).not.toContain('from "@/features/hostedAgents/HostedAgentWizard"');
    expect(provider).toContain("HostedAgentWizard.preload()");
  });

  it("멤버 추가 창과 초대 창도 늦게 받는 쪽만 쓰고, 멤버 추가를 여는 순간 초대 창을 받기 시작한다", () => {
    expect(provider).toContain('import { AddChannelMemberDialog } from "./LazyAddChannelMemberDialog"');
    expect(provider).toContain('import { AgentInviteDialog } from "@/features/hostedAgents/LazyAgentInviteDialog"');
    // 형만 가져오는 줄(`import type`)은 빌드에서 사라진다. 값으로 가져오면 창이 통째로 채널 묶음에 실린다.
    expect(provider).not.toMatch(/import \{[^}]*\} from "(?:\.\/AddChannelMemberDialog|@\/features\/hostedAgents\/AgentInviteDialog)"/);
    expect(provider).toContain("AgentInviteDialog.preload()");
  });
});
