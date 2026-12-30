import { describe, expect, it } from "vitest";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { catalog as enUS } from "../../i18n/generated/en-US/hostedAgents";
import { catalog as es419 } from "../../i18n/generated/es-419/hostedAgents";
import { catalog as frFR } from "../../i18n/generated/fr-FR/hostedAgents";
import { catalog as jaJP } from "../../i18n/generated/ja-JP/hostedAgents";
import { catalog as zhHans } from "../../i18n/generated/zh-Hans/hostedAgents";
import { catalog as zhHant } from "../../i18n/generated/zh-Hant/hostedAgents";
import { createMessageCopy } from "../../testkit/i18n";
import { ApiError } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import type { ApprovalChannelInput } from "./approval";
import {
  buildOauthApprove,
  buildOauthDeny,
  classifyOauthDecisionError,
  isOauthAlreadyDecided,
  isOauthRequestUnavailable,
  isOauthSessionExpired,
  normalizeOauthScopes,
  oauthCanDecide,
  oauthConsentCapabilities,
  oauthConsentConsequence,
  oauthConsentFacts,
  oauthConsentFactSpecs,
  oauthConsentFailureMessage,
  oauthConsentScreen,
  oauthRedirectHost,
  oauthRequestExpiry,
  oauthReturnsToChatGptApp,
  oauthScopeChoices,
  parseOauthConsentPreview,
  parseOauthDecision,
  type OauthConsentScreenInput,
} from "./oauthConsent";

// =============================================================================
// #1369 HAP-UX4 — resource-owner OAuth consent 판정.
//
// RED PROOF 다섯:
//
//   ① preview 는 이름 붙은 필드만 다시 짓는다. 필수 칸이 빠지거나 접속 상한이
//      없으면 `WireShapeError`. 스프레드로 바꾸면 붉어진다.
//   ② 승인 범위는 요청된 상한을 넘지 못하고 접속을 반드시 포함한다.
//      `normalizeOauthScopes` 의 상한 필터를 지우면 붉어진다.
//   ③ decision 의 redirectTo 는 절대 http(s) 여야 한다. javascript:/data: 를
//      통과시키면 붉어진다.
//   ④ 404 와 403 은 한 문장이다(non-enumerable). 어떤 실패 문구도 static bearer 로
//      내려가라고 말하지 않는다.
//   ⑤ 결과 문장은 닫히는 쪽을 말한다.
// =============================================================================

const REQUEST = "signed.envelope.value";
const CONNECTION = "00000000-0000-7000-8000-0000000000c1";
const AGENT = "00000000-0000-7000-8000-0000000000a1";
const GENERAL = "00000000-0000-7000-8000-000000000201";
const DM = "00000000-0000-7000-8000-0000000002d1";

function previewWire(overrides: Record<string, unknown> = {}): unknown {
  return {
    clientId: "grok-bot",
    redirectUri: "https://grok.example/callback",
    resource: "https://oort.example/v1/mcp/agent-port",
    issuer: "https://oort.example",
    requestedScopes: ["agent:port:connect", "agent:inbox:read", "messages:write"],
    expiresAtMs: 1_000_000,
    candidates: [
      {
        connectionId: CONNECTION,
        agentMemberId: AGENT,
        agentDisplayName: "Grok 리서치",
        createdAtMs: 10,
      },
    ],
    ...overrides,
  };
}

function channels(): ApprovalChannelInput[] {
  return [
    { id: GENERAL, label: "#general", kind: "public" },
    { id: DM, label: "민수", kind: "dm" },
  ];
}

describe("RED PROOF ① preview 는 이름 붙은 필드만 다시 짓는다", () => {
  it("필드를 그대로 읽고 candidate 를 파싱한다", () => {
    const preview = parseOauthConsentPreview(previewWire());
    expect(preview.clientId).toBe("grok-bot");
    expect(preview.redirectUri).toBe("https://grok.example/callback");
    expect(preview.resource).toBe("https://oort.example/v1/mcp/agent-port");
    expect(preview.issuer).toBe("https://oort.example");
    expect(preview.expiresAtMs).toBe(1_000_000);
    expect(preview.requestedScopes).toEqual([
      "agent:port:connect",
      "agent:inbox:read",
      "messages:write",
    ]);
    expect(preview.candidates).toEqual([
      {
        connectionId: CONNECTION,
        agentMemberId: AGENT,
        agentDisplayName: "Grok 리서치",
        createdAtMs: 10,
      },
    ]);
  });

  it("서버가 몰래 더 실은 필드는 타입에 닿지 못한다", () => {
    const preview = parseOauthConsentPreview(
      previewWire({ accessToken: "momo_oauth_at_v1.leak", code: "leak" })
    );
    expect(Object.keys(preview)).toEqual([
      "clientId",
      "redirectUri",
      "resource",
      "issuer",
      "requestedScopes",
      "expiresAtMs",
      "candidates",
    ]);
  });

  it("신호를 켠다는 두 칸은 있을 때만 읽는다 (#8092, ADR-0162 증보 23 AS1)", () => {
    expect(parseOauthConsentPreview(previewWire({ turnsOnSignals: true, signalsReachOthers: 2 }))).toMatchObject({ turnsOnSignals: true, signalsReachOthers: 2 });
    expect(parseOauthConsentPreview(previewWire({ turnsOnSignals: "true", signalsReachOthers: "2" }))).not.toHaveProperty("turnsOnSignals");
    expect(parseOauthConsentPreview(previewWire())).not.toHaveProperty("signalsReachOthers");
  });

  it("돌아갈 곳이 ChatGPT인지는 https의 그 호스트일 때만이다 (#8092)", () => {
    const to = (redirectUri: string) => oauthReturnsToChatGptApp(parseOauthConsentPreview(previewWire({ redirectUri })));
    expect(to("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(true);
    for (const other of [
      "https://grok.example/callback",
      "https://chatgpt.com.example.test/callback",
      "https://notchatgpt.com/callback",
      "https://example.test/chatgpt.com",
      "http://chatgpt.com/callback",
      "chatgpt.com",
    ]) expect(to(other), other).toBe(false);
  });

  it("이 빌드가 모르는 scope 는 버린다", () => {
    const preview = parseOauthConsentPreview(
      previewWire({
        requestedScopes: ["agent:port:connect", "work:control", "messages:write"],
      })
    );
    expect(preview.requestedScopes).toEqual([
      "agent:port:connect",
      "messages:write",
    ]);
  });

  it("필수 칸이 빠지면 형상 오류다", () => {
    for (const missing of [
      "clientId",
      "redirectUri",
      "resource",
      "issuer",
      "requestedScopes",
      "expiresAtMs",
      "candidates",
    ]) {
      const wire = previewWire();
      delete (wire as Record<string, unknown>)[missing];
      expect(() => parseOauthConsentPreview(wire)).toThrow(WireShapeError);
    }
  });

  it("접속 상한이 없는 요청은 그리지 않는다", () => {
    expect(() =>
      parseOauthConsentPreview(previewWire({ requestedScopes: ["messages:write"] }))
    ).toThrow(WireShapeError);
  });

  it("반쯤 그린 candidate 는 조용히 빠진다", () => {
    const preview = parseOauthConsentPreview(
      previewWire({
        candidates: [
          { connectionId: CONNECTION, agentMemberId: AGENT, agentDisplayName: "온전" , createdAtMs: 1 },
          { connectionId: "x", agentDisplayName: "빠진 멤버id", createdAtMs: 2 },
        ],
      })
    );
    expect(preview.candidates).toHaveLength(1);
    expect(preview.candidates[0]?.agentDisplayName).toBe("온전");
  });
});

describe("RED PROOF ② 승인 범위는 요청된 상한을 넘지 못한다", () => {
  const requested = ["agent:port:connect", "agent:inbox:read", "messages:write"] as const;

  it("요청 밖 scope 는 버리고 접속은 반드시 넣는다", () => {
    const scopes = normalizeOauthScopes(requested, [
      "messages:write",
      "messages:read", // 요청되지 않음
      "agent:jobs:read", // 요청되지 않음
    ]);
    expect(scopes).toEqual(["agent:port:connect", "messages:write"]);
  });

  it("아무것도 안 골라도 접속은 남는다", () => {
    expect(normalizeOauthScopes(requested, [])).toEqual(["agent:port:connect"]);
  });

  it("정규 순서로 정렬하고 중복을 없앤다", () => {
    const scopes = normalizeOauthScopes(requested, [
      "messages:write",
      "agent:inbox:read",
      "messages:write",
    ]);
    expect(scopes).toEqual([
      "agent:port:connect",
      "agent:inbox:read",
      "messages:write",
    ]);
  });

  it("권한 줄은 요청된 상한만 세우고 접속은 잠긴다", () => {
    const rows = oauthScopeChoices(requested);
    expect(rows.map((row) => row.id)).toEqual([
      "agent:port:connect",
      "agent:inbox:read",
      "messages:write",
    ]);
    expect(rows[0]?.required).toBe(true);
  });

  it("먼저 제안(workspace:initiate)은 요청했을 때만 줄이 서고, 요청하지 않으면 승인 본문에도 없다", () => {
    // ADR-0186 증보 v5 U-b: 기본 요청에 섞이지 않고, 요청된 상한을 넘어 고를 수도 없다.
    expect(oauthScopeChoices(requested).map((row) => row.id)).not.toContain(
      "workspace:initiate"
    );
    expect(normalizeOauthScopes(requested, ["workspace:initiate"])).not.toContain(
      "workspace:initiate"
    );
    const asked = [...requested, "workspace:initiate" as const];
    const rows = oauthScopeChoices(asked);
    expect(rows.at(-1)?.id).toBe("workspace:initiate");
    expect(rows.at(-1)?.required).toBe(false);
    expect(normalizeOauthScopes(asked, ["workspace:initiate"])).toContain(
      "workspace:initiate"
    );
  });

  it("approve 본문은 자격 없는 채널과 요청 밖 scope 를 싣지 않는다", () => {
    const body = buildOauthApprove(
      REQUEST,
      CONNECTION,
      requested,
      ["messages:write", "agent:jobs:read"],
      channels(),
      [GENERAL, DM] // DM 은 승인 대상이 아니다
    );
    expect(body).toEqual({
      request: REQUEST,
      connectionId: CONNECTION,
      approvedScopes: ["agent:port:connect", "messages:write"],
      approvedChannelIds: [GENERAL],
    });
  });

  it("deny 본문은 scope·channel 을 싣지 않는다", () => {
    expect(buildOauthDeny(REQUEST, CONNECTION)).toEqual({
      request: REQUEST,
      connectionId: CONNECTION,
    });
  });
});

describe("RED PROOF ③ decision 의 redirectTo 는 절대 http(s) 여야 한다", () => {
  it("정상 응답을 읽는다", () => {
    const result = parseOauthDecision(
      { redirectTo: "https://grok.example/callback?code=abc&state=s&iss=i", connectionId: CONNECTION },
      { connectionId: CONNECTION }
    );
    expect(result.redirectTo).toContain("https://grok.example/callback");
    expect(result.connectionId).toBe(CONNECTION);
  });

  it("javascript: 나 data: scheme 을 통과시키지 않는다", () => {
    for (const redirectTo of [
      "javascript:alert(1)",
      "data:text/html,<script>1</script>",
      "not a url",
      "",
    ]) {
      expect(() =>
        parseOauthDecision({ redirectTo, connectionId: CONNECTION }, { connectionId: CONNECTION })
      ).toThrow(WireShapeError);
    }
  });

  it("다른 연결의 결정이면 그 redirect 를 따라가지 않는다", () => {
    expect(() =>
      parseOauthDecision(
        { redirectTo: "https://grok.example/cb", connectionId: AGENT },
        { connectionId: CONNECTION }
      )
    ).toThrow(WireShapeError);
  });

  it("대소문자만 다른 연결 id 는 같은 것으로 본다", () => {
    const result = parseOauthDecision(
      { redirectTo: "https://grok.example/cb", connectionId: CONNECTION.toUpperCase() },
      { connectionId: CONNECTION }
    );
    expect(result.connectionId).toBe(CONNECTION.toUpperCase());
  });
});

const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koCatalog });

describe("RED PROOF ④ 없는 것과 거절된 것은 한 문장이고 fallback 이 없다", () => {
  it("403 과 404 는 글자까지 같은 문구다", () => {
    const at403 = oauthConsentFailureMessage(ko, "approve", new ApiError(403, "x"));
    const at404 = oauthConsentFailureMessage(ko, "approve", new ApiError(404, "y"));
    expect(at403).toBe(at404);
    expect(isOauthRequestUnavailable(new ApiError(404, ""))).toBe(true);
    expect(isOauthRequestUnavailable(new ApiError(403, ""))).toBe(true);
    expect(isOauthRequestUnavailable(new ApiError(409, ""))).toBe(false);
  });

  it("409 는 이미 끝난 하나의 결정으로 읽는다", () => {
    expect(isOauthAlreadyDecided(new ApiError(409, ""))).toBe(true);
    expect(oauthConsentFailureMessage(ko, "approve", new ApiError(409, ""))).toContain(
      "이미 처리됐어요"
    );
  });

  it("401 만 로그인으로 되돌린다", () => {
    expect(isOauthSessionExpired(new ApiError(401, ""))).toBe(true);
    expect(isOauthSessionExpired(new ApiError(404, ""))).toBe(false);
  });

  it("어떤 실패 문구도 static bearer 로 내려가라고 말하지 않는다", () => {
    for (const status of [400, 401, 403, 404, 409, 429, 500]) {
      const message = oauthConsentFailureMessage(ko, "approve", new ApiError(status, ""));
      expect(message).not.toMatch(/고정 bearer|static/i);
    }
    expect(
      oauthConsentFailureMessage(ko, "preview", new NetworkError("unreachable", 15_000))
    ).not.toMatch(/고정 bearer|static/i);
    expect(
      oauthConsentFailureMessage(ko, "deny", new WireShapeError())
    ).not.toMatch(/고정 bearer|static/i);
  });

  it("네트워크 실패는 자기 문구를 잇는다", () => {
    const message = oauthConsentFailureMessage(
      ko,
      "preview",
      new NetworkError("timeout", 15_000)
    );
    expect(message).toContain("응답하지 않았어요");
  });
});

describe("RED PROOF ⑤ 결과 문장은 닫히는 쪽을 말한다", () => {
  it("승인이 여는 것과 닫는 것을 함께 말한다", () => {
    const sentence = oauthConsentConsequence("Grok 리서치", 2, [
      "agent:port:connect",
      "messages:write",
    ]);
    expect(sentence).toContain("2개 채널");
    expect(sentence).toContain("승인하지 않은 채널");
  });

  it("권한도 채널도 없으면 아무 데도 닿지 못한다고 말한다", () => {
    const sentence = oauthConsentConsequence("Grok 리서치", 0, ["agent:port:connect"]);
    expect(sentence).toContain("접속만 하고");
  });

  it("채널만 없으면 데려온 사람과의 1:1은 된다고 말한다 (ADR-0162 증보 2)", () => {
    const sentence = oauthConsentConsequence("이서연의 닷츠", 0, ["agent:port:connect", "messages:write"]);
    expect(sentence).toBe("이서연의 닷츠는 데려온 사람과의 1:1에서만 쓸 수 있어요. 채널을 하나도 고르지 않았기 때문이에요.");
  });

  it("빈 이름은 조사만 남기지 않는다 (#2327)", () => {
    const empty = oauthConsentConsequence("", 2, [
      "agent:port:connect",
      "messages:write",
    ]);
    expect(empty).toBe(
      "승인하면 이 에이전트는 2개 채널에서 메시지 쓰기를 할 수 있어요. 승인하지 않은 채널에서는 이 에이전트를 멘션해도 작업이 만들어지지 않아요."
    );
    expect(empty).not.toMatch(/승인하면\s+는\s/);
  });

  it("주어를 두 번 표지하지 않는다 (design-review M1)", () => {
    // 조사는 koreanParticle 이 정한다(라틴 종성 처리). 핵심은 앞에 별도 주어를
    // 덧대 한 대상에 표지가 겹치지 않는 것이다.
    const sentence = oauthConsentConsequence("Grok", 1, [
      "agent:port:connect",
      "messages:write",
    ]);
    expect(sentence).not.toContain("이 외부 에이전트가");
    expect(sentence.startsWith("승인하면 Grok")).toBe(true);
  });
});

describe("만료와 사실 목록", () => {
  it("만료 라벨은 분으로 반올림한다", () => {
    expect(oauthRequestExpiry(1000, 2000, ko).expired).toBe(true);
    expect(oauthRequestExpiry(5 * 60_000, 0, ko).label).toBe("약 5분 뒤 만료");
    expect(oauthRequestExpiry(30_000, 0, ko).label).toBe("1분 안에 만료");
  });

  it("사실 목록은 clientId·redirect 를 운영자 등록 값으로 세운다", () => {
    const facts = oauthConsentFacts(parseOauthConsentPreview(previewWire()));
    expect(facts.map((fact) => fact.value)).toContain("grok-bot");
    expect(facts.map((fact) => fact.value)).toContain("https://grok.example/callback");
    expect(facts.every((fact) => fact.token === true)).toBe(true);
  });
});

// =============================================================================
// 화면 분기 기계 — 사람의 승인을 가르는 판단. 이 클라이언트의 웹 하네스는 React 를
// 렌더하지 못하므로(testing-library·jsdom 없음), 컴포넌트의 분기를 이 순수 함수로
// 떼어 여기서 못으로 박는다(coordinator H1 증거).
// =============================================================================

function screenInput(
  overrides: Partial<OauthConsentScreenInput> = {}
): OauthConsentScreenInput {
  return {
    decisionTerminal: null,
    returning: false,
    previewPending: false,
    previewError: null,
    data: parseOauthConsentPreview(previewWire()),
    nowMs: 0,
    ...overrides,
  };
}

describe("oauthConsentScreen — 어느 화면인가", () => {
  it("preview 성공·candidate 있음 → 폼", () => {
    expect(oauthConsentScreen(ko, screenInput()).kind).toBe("form");
  });

  it("대기 중 → 로딩", () => {
    expect(
      oauthConsentScreen(ko, screenInput({ previewPending: true, data: null })).kind
    ).toBe("loading");
  });

  it("결정 종료가 preview 폼보다 우선한다", () => {
    // 폼을 그릴 데이터가 다 있어도, 결정이 종료를 냈으면 그 종료가 이긴다.
    expect(
      oauthConsentScreen(ko, screenInput({ decisionTerminal: "already-decided" })).kind
    ).toBe("already-decided");
    expect(
      oauthConsentScreen(ko, screenInput({ decisionTerminal: "unavailable" })).kind
    ).toBe("unavailable");
  });

  it("returning 은 폼보다 우선한다", () => {
    expect(oauthConsentScreen(ko, screenInput({ returning: true })).kind).toBe("returning");
  });

  it("preview 404·403 → 같은 unavailable (non-enumerable)", () => {
    expect(
      oauthConsentScreen(ko, screenInput({ previewError: new ApiError(404, ""), data: null }))
        .kind
    ).toBe("unavailable");
    expect(
      oauthConsentScreen(ko, screenInput({ previewError: new ApiError(403, ""), data: null }))
        .kind
    ).toBe("unavailable");
  });

  it("preview 401 → 로딩 (라우트가 로그인으로 되돌린다)", () => {
    expect(
      oauthConsentScreen(ko, screenInput({ previewError: new ApiError(401, ""), data: null }))
        .kind
    ).toBe("loading");
  });

  it("그 밖의 preview 오류 → 재시도 배너 + 사유", () => {
    const screen = oauthConsentScreen(
      ko,
      screenInput({ previewError: new ApiError(500, ""), data: null })
    );
    expect(screen.kind).toBe("retry");
    if (screen.kind === "retry") {
      expect(screen.message).toContain("불러오지 못했어요");
      expect(screen.message).not.toMatch(/고정 bearer|static/i);
    }
  });

  it("만료된 요청 → expired", () => {
    const data = parseOauthConsentPreview(previewWire({ expiresAtMs: 1000 }));
    expect(oauthConsentScreen(ko, screenInput({ data, nowMs: 2000 })).kind).toBe("expired");
  });

  it("candidate 가 없으면 → no-candidate", () => {
    const data = parseOauthConsentPreview(previewWire({ candidates: [] }));
    expect(oauthConsentScreen(ko, screenInput({ data })).kind).toBe("no-candidate");
  });
});

describe("classifyOauthDecisionError — 결정 실패를 어떻게 접는가", () => {
  it("401 → 로그인으로", () => {
    expect(classifyOauthDecisionError(ko, "approve", new ApiError(401, "")).kind).toBe(
      "session-expired"
    );
  });

  it("409 → 이미 결정됨 종료", () => {
    expect(classifyOauthDecisionError(ko, "deny", new ApiError(409, ""))).toEqual({
      kind: "terminal",
      terminal: "already-decided",
    });
  });

  it("404·403 → preview 와 같은 unavailable 종료 (design-review M2)", () => {
    for (const status of [404, 403]) {
      expect(classifyOauthDecisionError(ko, "approve", new ApiError(status, ""))).toEqual({
        kind: "terminal",
        terminal: "unavailable",
      });
    }
  });

  it("그 밖 → 배너 사유, static 으로 내려가지 않는다", () => {
    const outcome = classifyOauthDecisionError(ko, "approve", new ApiError(400, ""));
    expect(outcome.kind).toBe("failure");
    if (outcome.kind === "failure") {
      expect(outcome.message).not.toMatch(/고정 bearer|static/i);
    }
  });
});

describe("oauthCanDecide — 지금 결정을 누를 수 있는가", () => {
  const ready = { connectionId: "c1", offline: false, busy: false, decided: false };

  it("에이전트를 고른 뒤에만 누를 수 있다", () => {
    expect(oauthCanDecide(ready)).toBe(true);
    expect(oauthCanDecide({ ...ready, connectionId: null })).toBe(false);
  });

  it("오프라인·요청 중·이미 결정됨이면 불가", () => {
    expect(oauthCanDecide({ ...ready, offline: true })).toBe(false);
    expect(oauthCanDecide({ ...ready, busy: true })).toBe(false);
    // 결정이 떠 있는 동안 approve 는 불활성이다(decided-ref guard).
    expect(oauthCanDecide({ ...ready, decided: true })).toBe(false);
  });
});

describe("oauthRedirectHost — 운영자 등록 주소에서 HTTPS만 생략한다", () => {
  it("https 주소에서 호스트를 꺼낸다", () => {
    expect(oauthRedirectHost("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(
      "chatgpt.com"
    );
    expect(oauthRedirectHost("https://app.example:8443/cb")).toBe("app.example:8443");
  });

  it("HTTP면 프로토콜과 포트까지 보인다", () => {
    expect(oauthRedirectHost("http://127.0.0.1:9010/cb")).toBe("http://127.0.0.1:9010");
  });

  it("잘못된 URL 은 원문을 그대로 돌려준다", () => {
    expect(oauthRedirectHost("not-a-url")).toBe("not-a-url");
  });
});

describe("oauthConsentCapabilities — 켠 권한만으로 첫 화면 사람 말 셋을 고른다", () => {
  const optional = [
    "agent:inbox:read", "agent:jobs:read", "agent:runs:callback", "messages:read",
    "messages:write", "workspace:propose", "workspace:initiate",
  ] as const;

  // 1:1을 읽는 조건(주인이 승인할 때)은 「자세히」의 줄이 말한다(증보 26). 사전 키 대신 화면에 찍히는 능력별 표현을 검사한다. 순서는 알림, 일 읽기, 답,
  // 지난 대화, 주인과의 1:1, 새 글 쓰기, 변경 승인, 먼저 제안이다.
  it.each([
    ["ko-KR", koCatalog, ["새 글 소식", /부르면 읽|부른 글을 읽/, "답해요", "고른 채널", "주인과의 1:1", /글을 [쓰써]/, "바꿀 일은 승인", "부르지 않아도 제안"]],
    ["en-US", enUS, ["new post alerts", /reads calls/i, "replies", "selected channels", "owner’s private chat", "Posts in channels", "approval for changes", "unprompted"]],
    ["es-419", es419, ["llamadas y mensajes nuevos", "sus mensajes y tareas", "responde donde", "canales elegidos", "chat privado con su propietario", "Publica en canales", "aprobación para los cambios", "por iniciativa propia"]],
    ["fr-FR", frFR, ["d’appel et de nouveau message", "ses messages et tâches", "répond là où", "canaux choisis", "conversation privée avec son propriétaire", "Publie dans les canaux", "accord avant tout changement", "spontanées"]],
    ["ja-JP", jaJP, ["呼び出しと新着", "メッセージと依頼を読", "呼ばれた場所で返信", "選んだチャンネル", "所有者との1:1", "チャンネルに投稿", "変更には承認", "呼ばれなくても"]],
    ["zh-Hans", zhHans, ["呼叫和新消息通知", "自己的消息和任务", "被呼叫处回复", "所选频道", "与所有者的私聊", "在频道发帖", "更改前会请求批准", "无需呼叫"]],
    ["zh-Hant", zhHant, ["呼叫和新訊息通知", "自己的訊息和任務", "被呼叫處回覆", "所選頻道", "與擁有者的私訊", "在頻道發文", "變更前會請求核准", "無需呼叫"]],
  ] as const)("%s의 128개 조합에서 첫 화면의 말과 실제 능력이 일치한다", (messageLocale, catalog, phrases) => {
    const copy = createMessageCopy({ messageLocale, catalog });
    for (let mask = 0; mask < 128; mask++) {
      const enabled = optional.map((_, i) => Boolean(mask & (1 << i)));
      const [notify, jobs, callback, past, write, propose, initiate] = enabled;
      const scopes = optional.filter((_, i) => enabled[i]);
      const caps = oauthConsentCapabilities(["agent:port:connect", ...scopes]);
      const words = caps.map(({ key }) => copy(key)).join(" ");
      expect(caps).toHaveLength(3);
      expect((phrases as readonly (string | RegExp)[]).map((phrase) => (typeof phrase === "string" ? words.includes(phrase) : phrase.test(words))), `${scopes.join(", ")} → ${words}`)
        .toEqual([notify, jobs, jobs && callback, past, past, write, propose, initiate]);
      if (messageLocale === "ko-KR") expect(words).not.toMatch(/접속만|부른 글은 못|글은 못 쓰고/);
    }
  });

  it("전부 켠 경우 셋 다 활성 요약이다", () => {
    const caps = oauthConsentCapabilities([
      "agent:port:connect",
      "agent:inbox:read",
      "messages:read",
      "messages:write",
      "agent:jobs:read",
      "agent:runs:callback",
      "workspace:propose",
      "workspace:initiate",
    ]);
    expect(caps.map((c) => [c.id, c.key, c.active])).toEqual([
      ["call", "hostedAgents.oauthConsent.capCallFull", true],
      ["past", "hostedAgents.oauthConsent.capPastOn", true],
      ["make", "hostedAgents.oauthConsent.capMakeFull", true],
    ]);
  });

  it("접속만 남으면 셋 다 비활성 요약이다", () => {
    const caps = oauthConsentCapabilities(["agent:port:connect"]);
    expect(caps.map((c) => [c.id, c.key, c.active])).toEqual([
      ["call", "hostedAgents.oauthConsent.capCallNone", false],
      ["past", "hostedAgents.oauthConsent.capPastOff", false],
      ["make", "hostedAgents.oauthConsent.capMakeNone", false],
    ]);
  });

  it("부분 권한을 꺼진 것을 약속하지 않는 문장으로 매핑한다", () => {
    const caps = oauthConsentCapabilities([
      "agent:port:connect",
      "agent:jobs:read",
      "agent:runs:callback",
      "messages:write",
    ]);
    expect(caps.map((c) => [c.id, c.key, c.active])).toEqual([
      ["call", "hostedAgents.oauthConsent.capCallNoNotify", true],
      ["past", "hostedAgents.oauthConsent.capPastOff", false],
      ["make", "hostedAgents.oauthConsent.capMakeWriteOnly", true],
    ]);
  });
});

describe("oauthConsentFactSpecs — 「자세히」 안의 서버 사실 넷", () => {
  it("운영자 등록 돌아갈 주소 · 앱 식별자 · 접속 주소 · 승인 서버 넷을 모두 싣는다", () => {
    const preview = parseOauthConsentPreview(previewWire());
    const specs = oauthConsentFactSpecs(preview);
    expect(specs.map((s) => s.labelKey)).toEqual([
      "hostedAgents.oauthConsent.factRedirectUri",
      "hostedAgents.oauthConsent.factClientId",
      "hostedAgents.oauthConsent.factResource",
      "hostedAgents.oauthConsent.factIssuer",
    ]);
    expect(specs.map((s) => s.value)).toEqual([
      preview.redirectUri,
      preview.clientId,
      preview.resource,
      preview.issuer,
    ]);
  });
});
