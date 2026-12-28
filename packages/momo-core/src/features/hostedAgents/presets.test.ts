import { describe, expect, it } from "vitest";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createMessageCopy } from "../../testkit/i18n";
import {
  agentPortEndpoint,
  hostedMemberIdShort,
  hostedPreset,
  hostedRoutineLabel,
  parseHostedRoutineLabel,
  HOSTED_PRESETS,
  HOSTED_ROUTINE_TEMPLATE,
} from "./presets";
import { parseCleanupArtifacts } from "./cleanup";

// =============================================================================
// #1360 HAP-UX1 — preset 과 주소.
//
// RED PROOF 둘:
//
//   ① Grok 줄이 성공을 미리 선언하지 않는다. `verified: false` 를 뒤집으면
//      붉어진다 (ADR-0162 D8: 폐곡선 전에는 그렇게 쓰지 않는다).
//   ② 다른 origin 으로 해석되는 주소를 내밀지 않는다. `agentPortEndpoint` 의
//      거절 세 줄 중 하나를 지우면 붉어진다.
// =============================================================================

describe("RED PROOF ① 실측되지 않은 것을 실측된 것처럼 말하지 않는다", () => {
  it("Grok preset 은 확인되지 않았다고 스스로 말한다", () => {
    const grok = hostedPreset("grok");
    expect(grok.verified).toBe(false);
    expect(grok.unverifiedNote).toContain("아직 확인되지 않았어요");
  });

  it("어느 preset 문구도 즉시나 매끄러움을 약속하지 않는다", () => {
    for (const preset of HOSTED_PRESETS) {
      const text = [preset.detail, preset.unverifiedNote ?? "", ...preset.steps].join(" ");
      expect(text).not.toMatch(/즉시|자동으로 완료|바로 연결돼요/);
    }
  });

  it("연결 창과 안내 창에 실제로 보이는 글도 같은 규칙을 지킨다 (#8037)", () => {
    // 연결 창은 위 `detail` · `steps` 가 아니라 사전 글을 그린다. 확인 안 됐다는 사실을 말하고,
    // 고르는 줄이 저절로 · 즉시 된다고 약속하지 않는다.
    const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });
    const en = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
    expect(ko("hostedAgents.wizard.grokNote")).toContain("확인하지 못했어요");
    expect(en("hostedAgents.wizard.grokNote")).toContain("haven’t confirmed");
    for (const key of ["hostedAgents.quickAdd.guideGrokDetail", "hostedAgents.quickAdd.guideGenericDetail"] as const) {
      expect(ko(key), key).not.toMatch(/즉시|바로|저절로|자동|알아서/);
      expect(en(key), key).not.toMatch(/instant|automatic|itself|right away/i);
    }
  });

  it("Grok 방식이 남기는 것을 미리 적는다", () => {
    // #1344 실측: connector Uninstall 은 앱 목록만 지우고 local plugin source 를
    // 남겼다. 나중에 해제할 사람이 그 사실을 지금 알아야 한다.
    expect(hostedPreset("grok").leavesBehind).toContain("플러그인 소스를 남겨요");
  });

  it("모르는 preset id 는 일반 recipe 로 떨어진다", () => {
    expect(hostedPreset("generic").id).toBe("generic");
    expect(HOSTED_PRESETS.map((preset) => preset.id)).toEqual(["generic", "grok"]);
  });
});

describe("RED PROOF ② 주소는 조립하되 추측하지 않는다", () => {
  it("이 서버의 Agent Port 주소를 만든다", () => {
    expect(agentPortEndpoint("https://oort.example.com")).toBe(
      "https://oort.example.com/v1/mcp/agent-port"
    );
  });

  it("경로가 붙은 base 도 같은 origin 의 정규 경로로 해석한다", () => {
    expect(agentPortEndpoint("https://oort.example.com/api")).toBe(
      "https://oort.example.com/v1/mcp/agent-port"
    );
  });

  it("http/https 가 아니면 내밀지 않는다", () => {
    expect(agentPortEndpoint("tauri://localhost")).toBeNull();
    expect(agentPortEndpoint("ws://oort.example.com")).toBeNull();
  });

  it("계정 정보가 붙은 주소는 주소가 아니라 자격증명이다", () => {
    expect(agentPortEndpoint("https://user:pw@oort.example.com")).toBeNull();
  });

  it("읽을 수 없는 값에는 아무 주소도 지어내지 않는다", () => {
    expect(agentPortEndpoint("")).toBeNull();
    expect(agentPortEndpoint("   ")).toBeNull();
    expect(agentPortEndpoint("oort.example.com")).toBeNull();
  });
});

describe("routine 이름과 지시", () => {
  const MEMBER = "019F9A01-0000-7000-8000-0000000000aa";
  const SHORT = "m-019f9a01";

  it("이름은 결정적이라 나중에 정리할 때 찾을 수 있다", () => {
    expect(hostedRoutineLabel("오르트", "김인턴")).toBe("Oort Inbox: 오르트 / 김인턴");
  });

  it("비어 있지 않은 핸들 출력은 member id 를 넘겨도 바이트가 같다", () => {
    expect(hostedRoutineLabel("오르트", "김인턴", MEMBER)).toBe(
      "Oort Inbox: 오르트 / 김인턴"
    );
  });

  it("긴 이름도 한 줄 안에 담긴다", () => {
    const label = hostedRoutineLabel("가".repeat(50), "나".repeat(50));
    expect(label).toContain("…");
    expect(label.startsWith("Oort Inbox: ")).toBe(true);
  });

  it("빈 핸들은 끝에 구분자를 남기지 않고 member id 단축형을 쓴다", () => {
    const label = hostedRoutineLabel("oort", "", MEMBER);
    expect(label).toBe(`Oort Inbox: oort / ${SHORT}`);
    expect(label.endsWith(" / ")).toBe(false);
    expect(label).toContain(SHORT);
    expect(hostedRoutineLabel("oort", "   ", MEMBER)).toBe(label);
    expect(hostedMemberIdShort(MEMBER)).toBe(SHORT);
  });

  it("단축형을 만들 수 없으면 구분자를 붙이지 않는다", () => {
    expect(hostedRoutineLabel("oort", "")).toBe("Oort Inbox: oort");
    expect(hostedRoutineLabel("oort", "", "zz")).toBe("Oort Inbox: oort");
    expect(hostedRoutineLabel("oort", "").endsWith(" / ")).toBe(false);
  });

  it("라벨을 파싱하면 같은 식별자가 나온다", () => {
    const emptyHandle = hostedRoutineLabel("oort", "", MEMBER);
    expect(parseHostedRoutineLabel(emptyHandle)).toEqual({
      workspace: "oort",
      identifier: SHORT,
    });
    expect(parseHostedRoutineLabel(emptyHandle)?.identifier).toBe(
      hostedMemberIdShort(MEMBER)
    );

    const named = hostedRoutineLabel("오르트", "김인턴", MEMBER);
    expect(parseHostedRoutineLabel(named)).toEqual({
      workspace: "오르트",
      identifier: "김인턴",
    });
  });

  it("개정 전의 빈 핸들 꼬리 구분자는 식별자가 아니므로 거절한다", () => {
    expect(parseHostedRoutineLabel("Oort Inbox: oort / ")).toBeNull();
  });

  it("cleanup 매니페스트 파서가 단축형 라벨을 그대로 왕복한다", () => {
    const label = hostedRoutineLabel("oort", "", MEMBER);
    const rows = parseCleanupArtifacts({
      cleanupArtifacts: [
        {
          id: MEMBER,
          kind: "routine",
          externalRef: label,
          expectedAction: "remove",
          currentStatus: "present",
          disposition: "pending",
          resolved: false,
          required: true,
          updatedAtMs: 1_700_000_000_000,
        },
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.externalRef).toBe(label);
    expect(parseHostedRoutineLabel(rows[0]?.externalRef ?? "")).toEqual({
      workspace: "oort",
      identifier: SHORT,
    });
  });

  it("routine 지시는 inbox 확인과 claim으로 시작한다", () => {
    expect(HOSTED_ROUTINE_TEMPLATE).toContain("inbox");
    expect(HOSTED_ROUTINE_TEMPLATE).toContain("claim");
  });
});

// =============================================================================
// #4622 / ADR-0200 증보 5 — routine 지시가 싣는 행동 규칙.
//
// 규칙은 문장이 아니라 **핵심 낱말 집합**이다. 지시문 한 줄 안에 모든 낱말 묶음이 있어야
// 하고(묶음 안의 대안 중 하나면 된다), 낱말이 다른 곳에 있다고 통과하지 않는다. 시험은 스스로
// 실패할 수 있음을 세 번 보인다:
//   ① 각 규칙은 #4622 이전 문장(`OLD_ROUTINE_TEMPLATE`, track/engine 9fbdfeb4d)에서 붉다.
//   ② 실제 문장에서 묶음 하나를 지우면 정확히 그 규칙·묶음이 붉어진다.
//   ③ 규칙과 상관없는 문장은 아무 규칙도 채우지 못한다.
// 못 보는 것: 낱말이 그대로인 채 부정문으로 바뀐 경우, 모델이 실제로 따르는지(ADR-0200 증보 5 「한계」).
// Rust 쪽 짝: server-rust/bins/momo-server/tests/agent_conversation_rules.rs
// =============================================================================

interface ConversationRule {
  name: string;
  /** 묶음마다 하나의 생각. 묶음 안의 낱말은 대안이라 하나만 있으면 채워진다. */
  groups: readonly (readonly string[])[];
}

const OLD_ROUTINE_TEMPLATE =
  "oort inbox를 확인하고, 할 일이 있으면 claim한 뒤 결과를 원래 thread에 게시한다.";

const ROUTINE_RULES: readonly ConversationRule[] = [
  { name: "진행은 stage로 보낸다", groups: [["진행은"], ["oort_run_event"], ["stage"]] },
  {
    name: "최종 답은 oort가 올리는 body다",
    groups: [["oort_run_complete"], ["body"], ["결과는"]],
  },
  {
    name: "대화에는 결과·막힌 점·사람이 할 일만 쓴다",
    groups: [["대화에는"], ["막힌 점"], ["사람이 할 일"], ["만 쓰고"]],
  },
  {
    name: "빈 인사와 진행 중계는 쓰지 않는다",
    groups: [["빈 인사"], ["확인했어요"], ["진행 중계"], ["쓰지 않는다"]],
  },
  {
    name: "직접 올리는 메시지는 물어본 자리에 답한다",
    groups: [
      ["물어본 자리"],
      ["thread 안은 같은 thread"],
      // #8097: 사람이 둘 이하인 DM(1:1 포함)은 대화에, 그 밖(채널 최상위 · 사람이 셋 이상인 DM)은 그 메시지 밑의 새 thread 다. 서버의 안내 글과 같은 규칙이다.
      ["사람이 둘 이하인 다이렉트 메시지는 rootId 없이 대화에"],
      ["최상위 멘션"],
      ["셋 이상인 그룹 DM"],
      ["새 thread"],
      ["몇 사람인지 모르면 rootId를 넣지 않는다"],
    ],
  },
];

const normalized = (text: string): string =>
  text.split(/\s+/).filter(Boolean).join(" ").toLowerCase();

const hasGroup = (scope: string, group: readonly string[]): boolean =>
  group.some((alternative) => scope.includes(alternative.toLowerCase()));

/** 채워지지 않은 묶음을 `규칙 이름#묶음 번호`로 돌려준다. */
function missingGroups(text: string, rules: readonly ConversationRule[]): string[] {
  const scope = normalized(text);
  return rules.flatMap((rule) =>
    rule.groups.flatMap((group, index) => (hasGroup(scope, group) ? [] : [`${rule.name}#${index}`]))
  );
}

/** 묶음의 모든 대안을 고정점까지 지운 문장. 지운 자리가 이웃을 이어 붙여 새 대안을 만들 수 있어서 한 번으로 끝내지 않는다. */
function withoutGroup(text: string, group: readonly string[]): string {
  let current = normalized(text);
  for (;;) {
    const before = current;
    for (const alternative of group) current = current.split(alternative.toLowerCase()).join("");
    if (current === before) return current;
  }
}

describe("#4622 routine 지시가 행동 규칙을 싣는다 (핵심 낱말 집합 + 사보타주)", () => {
  it("실제 지시문은 모든 규칙의 모든 낱말 묶음을 채운다", () => {
    expect(missingGroups(HOSTED_ROUTINE_TEMPLATE, ROUTINE_RULES)).toEqual([]);
  });

  it("영어 지시문도 같은 규칙을 채우고, 규칙 하나를 지우면 붉어진다 (#8037)", () => {
    // 영어는 완성 언어라 그대로 나간다. 낱말은 다르지만 규칙의 수와 뜻은 한국어와 같다.
    const task = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog })("hostedAgents.prompt.task");
    const rules: readonly ConversationRule[] = [
      { name: "progress as stage", groups: [["record progress"], ["oort_run_event"], ["stage"]] },
      { name: "result is the body", groups: [["result as the body"], ["oort_run_complete"]] },
      { name: "only results, blockers, human steps", groups: [["only results"], ["blockers"], ["a person needs to do"]] },
      { name: "no greetings or commentary", groups: [["don’t write"], ["empty greetings"], ["progress commentary"]] },
      {
        name: "answer where asked",
        groups: [
          ["answer where you were asked"], ["same thread"], ["direct message with at most two people stays in the conversation without rootid"],
          ["top-level channel mention"], ["group dm with three or more people"], ["new thread"], ["cannot tell how many people"], ["leave rootid out"],
        ],
      },
    ];
    expect(rules).toHaveLength(ROUTINE_RULES.length);
    expect(missingGroups(task, rules)).toEqual([]);
    for (const rule of rules) {
      rule.groups.forEach((group, index) => {
        expect(missingGroups(withoutGroup(task, group), rules)).toContain(`${rule.name}#${index}`);
      });
    }
  });

  it("각 규칙은 #4622 이전 문장에서 붉었다 (원래 있던 낱말로 채워지는 규칙은 아무것도 증명하지 않는다)", () => {
    const old = missingGroups(OLD_ROUTINE_TEMPLATE, ROUTINE_RULES);
    for (const rule of ROUTINE_RULES) {
      expect(
        old.some((gap) => gap.startsWith(`${rule.name}#`)),
        rule.name
      ).toBe(true);
    }
  });

  it("묶음 하나를 지우면 정확히 그 규칙·묶음이 붉어진다 (사보타주)", () => {
    for (const rule of ROUTINE_RULES) {
      rule.groups.forEach((group, index) => {
        const sabotaged = withoutGroup(HOSTED_ROUTINE_TEMPLATE, group);
        expect(missingGroups(sabotaged, ROUTINE_RULES), `${rule.name} / ${group.join("|")}`).toContain(
          `${rule.name}#${index}`
        );
      });
    }
  });

  it("규칙과 상관없는 문장은 아무 낱말 묶음도 채우지 못한다", () => {
    const total = ROUTINE_RULES.reduce((sum, rule) => sum + rule.groups.length, 0);
    expect(missingGroups("the quick brown fox jumps over the lazy dog", ROUTINE_RULES)).toHaveLength(
      total
    );
  });

  it("검사기 자체의 약속: 대소문자·줄바꿈은 상관없고, 지운 묶음만 붉어진다", () => {
    const rules: readonly ConversationRule[] = [
      { name: "r", groups: [["Alpha", "beta"], ["gamma delta"]] },
    ];
    expect(missingGroups("ALPHA  gamma\n delta", rules)).toEqual([]);
    expect(missingGroups("alpha only", rules)).toEqual(["r#1"]);
    expect(withoutGroup("aalphalpha", ["alpha"])).toBe("");
    expect(missingGroups(withoutGroup("alpha gamma delta", ["Alpha", "beta"]), rules)).toEqual(["r#0"]);
    expect(missingGroups(withoutGroup("alpha gamma delta", ["gamma delta"]), rules)).toEqual(["r#1"]);
  });

  it("지시문은 한 줄이고 최종 답의 자리를 약속하지 않는다 (서버가 정한다)", () => {
    // routine 구획의 `- 지시: …` 한 줄에 들어가는 문장이라 줄바꿈이 있으면 구획이 깨진다.
    expect(HOSTED_ROUTINE_TEMPLATE).not.toMatch(/\n/);
    // 「원래 thread에 게시한다」는 서버가 하는 일과 달라서 뺐다(ADR-0200 증보 5 「바뀌는 기존 결정」).
    // 최종 답은 `oort_run_complete` 가 올리고 자리는 서버가 정한다(규칙 10; 사람이 둘 이하인 DM 은 대화, 그 밖은 스레드 — #4646 · #8097).
    expect(HOSTED_ROUTINE_TEMPLATE).not.toContain("원래 thread");
    expect(HOSTED_ROUTINE_TEMPLATE).not.toContain("에 게시한다");
  });
});
