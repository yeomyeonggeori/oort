import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { HOSTED_CREDENTIAL_MUTATION_KEY } from "./hostedCredentialScope";
import {
  HOSTED_DOORBELL_MUTATION_KEY,
  HOSTED_DOORBELL_MUTATION_SCOPE,
  purgeHostedDoorbellMutations,
} from "./doorbellScope";

function source(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

const section = source("DoorbellSection.tsx");
const parent = source("HostedConnectionSection.tsx");
const scope = source("doorbellScope.ts");

describe("도어벨 섹션 구조", () => {
  it("부모는 연결 탭에 도어벨 섹션을 붙인다", () => {
    expect(parent).toContain("<DoorbellSection");
    expect(parent).toContain('data-testid="hosted-connection-section"');
  });

  it("쿼리 함수를 컴포넌트 안에서 짓지 않는다", () => {
    expect(section).not.toMatch(/queryFn\s*:/);
    expect(section).toContain("hostedConnectionDetailQueryKey(");
  });

  it("아무것도 로그하지 않고 저장소에 쓰지 않는다", () => {
    expect(section).not.toMatch(/console\.(log|warn|error|debug)/);
    expect(section).not.toMatch(/localStorage\s*\./);
    expect(section).not.toMatch(/sessionStorage\s*\./);
  });

  it("sender key 를 mutation 변수로 넘기지 않는다", () => {
    expect(section).toContain("register.mutate()");
    expect(section).not.toMatch(/mutate\(\s*\{[^}]*secret/);
    expect(section).toContain("secretRef.current");
    expect(section).toContain("HOSTED_DOORBELL_MUTATION_SCOPE");
    expect(section).toContain("purgeHostedDoorbellMutations");
  });

  it("벨 시험 패널은 기존 다시 깨우기 경로와 60초 쿨다운 저장소를 공유한다 (#7467)", () => {
    const panel = source("DoorbellTestPanel.tsx");
    expect(section).toContain("<DoorbellTestPanel");
    expect(panel).toContain("ringHostedDoorbell(");
    expect(panel).toContain("setWakeCooldown(");
    expect(panel).toContain("useWakeCooldownUntil(");
    expect(panel).toContain('data-testid="hosted-doorbell-test"');
  });

  it("벨 시험 mutation 도 도어벨 스코프와 언마운트 정리를 쓰고, 부모 클로저가 secret 원문을 붙잡지 않는다 (#7467)", () => {
    const panel = source("DoorbellTestPanel.tsx");
    expect(panel).toContain("HOSTED_DOORBELL_MUTATION_SCOPE");
    expect(panel).toContain("purgeHostedDoorbellMutations");
    expect(section).not.toMatch(/doorbellSecretIssue\(\s*secret\s*\)/);
    expect(section).toContain("doorbellSecretIssue(secretRef.current)");
    expect(section).not.toMatch(/onGateClosed=\{\s*\(\)\s*=>/);
  });

  it("4상태와 게이트 닫힘을 가른다", () => {
    expect(section).toContain("hosted-doorbell-empty");
    expect(section).toContain("hosted-doorbell-loading");
    expect(section).toContain("hosted-doorbell-registered");
    expect(section).toContain("hosted-doorbell-failure");
    expect(section).toContain("hosted-doorbell-gate-off");
    expect(section).toContain("isDoorbellGateClosed(");
    expect(section).toContain("doorbellFailureMessage(");
  });

  it("미등록·게이트 열림일 때만 사전 점검 준비물을 보이고, 점검용 쓰기는 쏘지 않는다 (#3523 · #7467)", () => {
    expect(section).toContain("hosted-doorbell-precheck");
    expect(section).toContain("settings.doorbell.precheckItem1");
    expect(section).toContain("settings.doorbell.precheckItem2");
    expect(section).not.toContain("settings.doorbell.precheckItem3");
    // 등록(register)·해제(unregister) 호출은 사용자가 제출·확인했을 때만 mutation 으로 간다.
    expect(section.match(/\bregisterHostedDoorbell\(/g)).toHaveLength(1);
    expect(section.match(/unregisterHostedDoorbell\(/g)).toHaveLength(1);
  });

  it("도어벨 mutation 키는 마법사 자격증명 키와 다르다", () => {
    expect(HOSTED_DOORBELL_MUTATION_KEY).not.toEqual(
      HOSTED_CREDENTIAL_MUTATION_KEY
    );
    expect(scope).toContain('gcTime: 0');
  });

  it("언마운트에서 도어벨 mutation 만 비운다", async () => {
    const client = new QueryClient();
    expect(purgeHostedDoorbellMutations(client)).toBe(0);

    const registerMutation = client.getMutationCache().build(client, {
      ...HOSTED_DOORBELL_MUTATION_SCOPE,
      mutationFn: async () => ({ ok: true }),
    });
    const ringMutation = client.getMutationCache().build(client, {
      ...HOSTED_DOORBELL_MUTATION_SCOPE,
      mutationFn: async () => ({ requestedAtMs: 1, nextAllowedAtMs: 60_001 }),
    });
    const credentialMutation = client.getMutationCache().build(client, {
      mutationKey: HOSTED_CREDENTIAL_MUTATION_KEY,
      mutationFn: async () => ({ credential: "keep" }),
    });
    await registerMutation.execute(undefined);
    await ringMutation.execute(undefined);
    await credentialMutation.execute(undefined);

    expect(client.getMutationCache().getAll()).toHaveLength(3);
    expect(purgeHostedDoorbellMutations(client)).toBe(2);

    const remaining = client.getMutationCache().getAll();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.options.mutationKey).toEqual(HOSTED_CREDENTIAL_MUTATION_KEY);
    expect(purgeHostedDoorbellMutations(client)).toBe(0);
  });
});
