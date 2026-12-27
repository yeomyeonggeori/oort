import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 「기본 AI」 표의 「고르지 않으면」 문장은 서버가 실제로 하는 일을 옮긴 것이다(AIH-6, #3400).
// 서버 코드가 바뀌면(예: 채널 요약이 팀 에이전트를 따라가지 않게 되면) 이 시험이 먼저 실패해서 문장을 다시 쓰게 한다.

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const summary = readFileSync(join(REPO, "server-rust/bins/momo-agent-worker/src/summary.rs"), "utf8");
const worker = readFileSync(join(REPO, "server-rust/bins/momo-agent-worker/src/lib.rs"), "utf8");
const order = readFileSync(join(REPO, "server-rust/crates/momo-settings/src/default_ai.rs"), "utf8");

describe("서버의 기본 AI 해석(코드 확인)", () => {
  it("첫 인사 · 채널 요약: 고른 줄이 없으면 팀 에이전트의 줄을 따라간다(#8097)", () => {
    expect(order).toContain("stored(DefaultAiRole::Summary).or_else(|| stored(DefaultAiRole::TeamAgent))");
    expect(worker).toContain("let Some(row) = answering_row(&rows, role).cloned() else {");
    expect(worker).toMatch(/is_welcome\(\) \{\s*DefaultAiRole::Summary/);
  });

  it("채널 요약: 두 줄이 다 없으면 맨 위 키로 만들고, 고른 줄이 안 맞으면 다른 걸로 대신 가지 않는다", () => {
    expect(summary).toContain("DefaultAiOutcome::NotApplicable => (false, head, None),");
    expect(summary).toMatch(/DefaultAiOutcome::Unresolved\(detail\) => \{\s*return SummaryModel::NotConfigured \{/);
  });

  it("채널 요약: 아무도 고르지 않은 ChatGPT 구독 연결로는 만들지 않는다", () => {
    expect(summary).toMatch(/if !picked && transport\.is_oauth\(\) \{\s*return SummaryModel::NotConfigured \{/);
  });

  it("채널 요약이 쉬는 동안 팀 기억도 새 요약을 쌓지 않는다(커서가 움직이지 않음): 「요약 쉬는 중」 까닭 띠의 둘째 문장", () => {
    expect(summary).toContain("memory summary is not configured: no model is called and no cursor moves");
  });

  it("팀 에이전트: 줄이 없으면 턴은 그대로 간다(맨 위 키)", () => {
    expect(worker).toContain("/// The agent has its own model, or no stored row answers for the role: the turn is unchanged.");
    expect(worker).toMatch(/answering_row\(&rows, role\)[\s\S]{0,40}else \{\s*return DefaultAiOutcome::NotApplicable;/);
  });
});
