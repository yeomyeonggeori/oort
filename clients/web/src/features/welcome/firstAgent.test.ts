import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOSTED_PRESETS } from "@momo/core/features/hostedAgents/presets";
import {
  JOIN_CAP_DETAIL_KEY,
  JOIN_CAP_KEY,
  joinWaitingKey,
} from "@momo/core/features/onboarding/aiConnect";
import { createLocaleService, resolveLocaleContext } from "@momo/core/i18n";
import { catalog as koCatalog } from "@momo/core/i18n/generated/ko-KR";

// 문장은 사전에 있다(#6064). 한국어 생성물로 풀어 예전 한국어를 그대로 단정한다.
const { formatMessage } = createLocaleService({
  ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"] }),
  catalog: koCatalog,
});
const JOIN_CAP_LINE = formatMessage(JOIN_CAP_KEY);
const JOIN_CAP_DETAIL = formatMessage(JOIN_CAP_DETAIL_KEY);
const joinWaitingLine = (label: "Claude Code" | "그록봇"): string =>
  formatMessage(joinWaitingKey(label === "그록봇" ? "grok" : "claude"));
import {
  DETECT_CAP_MS,
  DETECT_INITIAL_MS,
  DETECT_MAX_DELAY_MS,
  FIRST_AGENT_CARDS as FIRST_AGENT_CARD_KEYS,
  FIRST_AGENT_CLAUDE_DETAIL_KEY,
  FIRST_AGENT_CODEX_DETAIL_KEY,
  FIRST_AGENT_DETECTING_WAIT_KEY,
  FIRST_AGENT_OPENAI_DETAIL_KEY,
  FIRST_AGENT_STAGE_ORDER,
  countsTowardAutoPass,
  firstAgentCaptureAgent,
  firstAgentCaptureDetected,
  firstAgentCaptureSecret,
  firstAgentDetectingDetail as formattedDetectingDetail,
  type FirstAgentCardId,
  isHostedDetected,
  nextDetectDelayMs,
  parseFirstAgentCapturePose,
  shouldAutoPass,
  type DetectDelay,
  FIRST_AGENT_CAPTURE_POSES,
} from "./firstAgent";

const FIRST_AGENT_CLAUDE_DETAIL = formatMessage(FIRST_AGENT_CLAUDE_DETAIL_KEY);
const FIRST_AGENT_CODEX_DETAIL = formatMessage(FIRST_AGENT_CODEX_DETAIL_KEY);
const FIRST_AGENT_DETECTING_WAIT = formatMessage(FIRST_AGENT_DETECTING_WAIT_KEY);
const FIRST_AGENT_OPENAI_DETAIL = formatMessage(FIRST_AGENT_OPENAI_DETAIL_KEY);

const FIRST_AGENT_CONNECTED_CLAIM = formatMessage("common.state.connected");
const FIRST_AGENT_GROK_WHAT_HAPPENS = "고르면 그록봇 연결 값을 발급해요.";
const FIRST_AGENT_DETAIL_FORBIDDEN = ["아래", "이 순서로", "다음 단계", "두 화면"] as const;
const FIRST_AGENT_CARDS = FIRST_AGENT_CARD_KEYS.map((card) => ({
  ...card,
  label: formatMessage(card.labelKey),
  detail: formatMessage(card.detail.key, card.detail.values as never).trim(),
}));

function readFirstAgentCard(id: FirstAgentCardId) {
  return FIRST_AGENT_CARDS.find((card) => card.id === id)!;
}

function copyClaimsConnected(text: string): boolean {
  return text.includes(FIRST_AGENT_CONNECTED_CLAIM);
}

function firstAgentDetectingDetail(cardId: FirstAgentCardId) {
  return formattedDetectingDetail(formatMessage, cardId);
}

/** 프리셋 문구 정책: 네 줄이 서로 다른 한 줄이고, 단계는 카드에 없다. */
function firstAgentCardsUseHostedPresets(): boolean {
  const grok = HOSTED_PRESETS.find((preset) => preset.id === "grok");
  const generic = HOSTED_PRESETS.find((preset) => preset.id === "generic");
  if (!grok || !generic) return false;
  const grokCard = readFirstAgentCard("grok");
  const claude = readFirstAgentCard("claude-code");
  const codex = readFirstAgentCard("codex");
  const openai = readFirstAgentCard("openai-compat");
  const recipe = generic.steps[1] ?? "";
  const details = FIRST_AGENT_CARDS.map((card) => card.detail);
  const pairwiseDifferent = details.every(
    (detail, index) => details.indexOf(detail) === index
  );
  const noForbidden = FIRST_AGENT_CARDS.every((card) =>
    FIRST_AGENT_DETAIL_FORBIDDEN.every((needle) => !card.detail.includes(needle))
  );
  return (
    grokCard.label === grok.label &&
    Boolean(grok.unverifiedNote) &&
    grokCard.detail.includes(grok.unverifiedNote ?? "") &&
    grokCard.detail.includes(FIRST_AGENT_GROK_WHAT_HAPPENS) &&
    claude.detail === FIRST_AGENT_CLAUDE_DETAIL &&
    codex.detail === FIRST_AGENT_CODEX_DETAIL &&
    openai.detail === FIRST_AGENT_OPENAI_DETAIL &&
    claude.detail.includes("원격 MCP 서버") &&
    codex.detail.includes("MCP 커넥터") &&
    claude.detail !== generic.detail &&
    codex.detail !== generic.detail &&
    pairwiseDifferent &&
    noForbidden &&
    claude.detail !== recipe &&
    codex.detail !== recipe &&
    grokCard.detail !== recipe &&
    openai.detail !== recipe &&
    !grokCard.detail.includes(generic.detail) &&
    !openai.detail.includes(generic.detail)
  );
}

function src(name: string): string {
  return readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");
}

describe("첫 에이전트 카드 4종", () => {
  it("카드가 넷이고 Grok·generic 문구는 HOSTED_PRESETS 를 쓴다", () => {
    expect(FIRST_AGENT_CARDS).toHaveLength(4);
    expect(FIRST_AGENT_CARDS.map((card) => card.id)).toEqual([
      "claude-code",
      "codex",
      "grok",
      "openai-compat",
    ]);
    expect(firstAgentCardsUseHostedPresets()).toBe(true);
    const grok = HOSTED_PRESETS.find((preset) => preset.id === "grok");
    const generic = HOSTED_PRESETS.find((preset) => preset.id === "generic");
    expect(grok?.verified).toBe(false);
    expect(grok?.unverifiedNote).toBeTruthy();
    expect(FIRST_AGENT_CARDS[2]?.detail).toContain(grok?.unverifiedNote ?? "");
    expect(FIRST_AGENT_CARDS[2]?.detail).toContain(FIRST_AGENT_GROK_WHAT_HAPPENS);
    expect(FIRST_AGENT_CARDS[0]?.detail).toBe(FIRST_AGENT_CLAUDE_DETAIL);
    expect(FIRST_AGENT_CARDS[1]?.detail).toBe(FIRST_AGENT_CODEX_DETAIL);
    expect(FIRST_AGENT_CARDS[0]?.detail).not.toBe(FIRST_AGENT_CARDS[1]?.detail);
    expect(FIRST_AGENT_CARDS[0]?.detail).not.toBe(generic?.detail);
    expect(FIRST_AGENT_CARDS[1]?.detail).not.toBe(generic?.detail);
    expect(FIRST_AGENT_CARDS[3]?.detail).toBe(FIRST_AGENT_OPENAI_DETAIL);
    expect(FIRST_AGENT_CARDS[0]?.detail).not.toBe(generic?.steps[1]);
    expect(FIRST_AGENT_CARDS[1]?.detail).not.toBe(generic?.steps[1]);
    expect(src("./firstAgent.ts")).not.toContain("FIRST_AGENT_GENERIC_HINT");
    expect(src("./firstAgent.ts")).not.toContain("FIRST_AGENT_MENTION_TITLE_CHARS");
    expect(src("./FirstAgentStage.tsx")).not.toContain("FIRST_AGENT_GENERIC_HINT");
  });

  it("네 줄 설명은 서로 다르고 금지 문구가 없다", () => {
    const generic = HOSTED_PRESETS.find((preset) => preset.id === "generic");
    expect(generic?.steps[1]).toContain("아래");
    const details = FIRST_AGENT_CARDS.map((card) => card.detail);
    expect(new Set(details).size).toBe(details.length);
    for (const card of FIRST_AGENT_CARDS) {
      expect(card.detail, card.id).toBeTruthy();
      expect(card.detail, card.id).not.toBe("");
      for (const needle of FIRST_AGENT_DETAIL_FORBIDDEN) {
        expect(card.detail, `${card.id} ${needle}`).not.toContain(needle);
      }
      expect(card.detail, card.id).not.toBe(generic?.steps[1]);
    }
  });
});

describe("로그인 뒤 first-run 순서", () => {
  it("렌더 계약은 킥오프 → 첫 에이전트다(폰 연결은 첫 대화 채널 카드, #2818)", () => {
    expect(FIRST_AGENT_STAGE_ORDER).toEqual(["kickoff", "first-agent"]);
  });
});

describe("자동 통과", () => {
  it("감지된 연결이 있을 때만 통과한다", () => {
    expect(shouldAutoPass([])).toBe(false);
    expect(shouldAutoPass([{ status: "expired" }])).toBe(false);
    expect(shouldAutoPass([{ status: "pairing_pending" }])).toBe(false);
    expect(shouldAutoPass([{ status: "detected" }])).toBe(true);
    expect(shouldAutoPass([{ status: "active" }])).toBe(true);
    expect(shouldAutoPass([], true)).toBe(true);
    expect(shouldAutoPass([{ status: "pairing_pending" }], true)).toBe(true);
  });

  it("pairing_pending 은 감지 규칙과 같이 자동 통과가 아니다", () => {
    expect(countsTowardAutoPass("pairing_pending")).toBe(false);
    expect(countsTowardAutoPass("detected")).toBe(isHostedDetected("detected"));
    expect(countsTowardAutoPass("active")).toBe(isHostedDetected("active"));
    expect(src("./firstAgent.ts")).toContain("`pairing_pending` 은 자격만 발급된 상태");
  });
});

describe("감지는 서버 상태만 본다", () => {
  it("detected 와 active 만 감지다", () => {
    expect(isHostedDetected("pairing_pending")).toBe(false);
    expect(isHostedDetected("detected")).toBe(true);
    expect(isHostedDetected("active")).toBe(true);
  });

  it("감지 문장은 연결됨을 말하지 않는다", () => {
    expect(copyClaimsConnected(joinWaitingLine("Claude Code"))).toBe(false);
    expect(copyClaimsConnected(FIRST_AGENT_DETECTING_WAIT)).toBe(false);
    expect(copyClaimsConnected(firstAgentDetectingDetail("grok"))).toBe(false);
    expect(copyClaimsConnected(JOIN_CAP_LINE)).toBe(false);
    expect(copyClaimsConnected(JOIN_CAP_DETAIL)).toBe(false);
    expect(JOIN_CAP_LINE).not.toMatch(/[—–]/);
    expect(copyClaimsConnected("\u{c5f0}\u{acb0}\u{b428}")).toBe(true);
  });

  it("감지 안내는 그 도구의 할 일이고 구현 계약을 말하지 않는다", () => {
    expect(firstAgentDetectingDetail("claude-code")).not.toMatch(/routine|provider/);
    expect(firstAgentDetectingDetail("claude-code")).not.toContain("감지는 서버");
    expect(firstAgentDetectingDetail("grok")).toContain("그록봇");
    expect(firstAgentDetectingDetail("grok")).not.toContain("감지는 서버");
    expect(src("./firstAgent.ts")).toContain("감지는 서버 상태만 따른다는 문장은 여기 주석");
  });
});

describe("폴링 상한", () => {
  it("상한에 닿으면 cap 이다", () => {
    expect(nextDetectDelayMs(0, 0)).toBe(DETECT_INITIAL_MS);
    expect(nextDetectDelayMs(0, 4)).toBe(DETECT_MAX_DELAY_MS);
    expect(nextDetectDelayMs(DETECT_CAP_MS, 0)).toBe("cap");
    expect(nextDetectDelayMs(DETECT_CAP_MS + 1, 99)).toBe("cap");
  });
});

describe("사보타주 ③ 폴링 상한을 빼면 붉다", () => {
  it("상한 없는 대기는 숫자를 계속 돌려 무한 폴링이 된다", () => {
    const withoutCap = (elapsedMs: number, attempt: number): DetectDelay => {
      void elapsedMs;
      return Math.min(
        DETECT_INITIAL_MS * 2 ** Math.max(0, attempt),
        DETECT_MAX_DELAY_MS
      );
    };
    expect(nextDetectDelayMs(DETECT_CAP_MS, 0)).toBe("cap");
    expect(withoutCap(DETECT_CAP_MS, 0)).not.toBe("cap");
    expect(src("./firstAgent.ts")).toContain("if (elapsedMs >= DETECT_CAP_MS) return \"cap\"");
  });
});

describe("사보타주 ② 서버 전에 연결됨을 말하면 붉다", () => {
  it("감지 카피가 연결됨을 포함하면 이 단정이 실패한다", () => {
    expect(FIRST_AGENT_CONNECTED_CLAIM).toBe("연결됨");
    expect(copyClaimsConnected("연결됨")).toBe(true);
    expect(copyClaimsConnected("\u{c5f0}\u{acb0}\u{b428}")).toBe(true);
    expect(copyClaimsConnected(joinWaitingLine("그록봇"))).toBe(false);
  });
});

describe("캡처 포즈", () => {
  it("여덟 포즈만 받는다", () => {
    expect(parseFirstAgentCapturePose("cards")).toBe("cards");
    expect(parseFirstAgentCapturePose("one-time")).toBe("one-time");
    expect(parseFirstAgentCapturePose("detecting")).toBe("detecting");
    expect(parseFirstAgentCapturePose("cap-exceeded")).toBe("cap-exceeded");
    expect(parseFirstAgentCapturePose("done")).toBe("done");
    expect(parseFirstAgentCapturePose("loading")).toBe("loading");
    expect(parseFirstAgentCapturePose("offline")).toBe("offline");
    expect(parseFirstAgentCapturePose("error")).toBe("error");
    expect(parseFirstAgentCapturePose("wizard")).toBeNull();
  });
});

describe("캡처 비밀은 디자인 모드만", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("제품 번들 경로에서 캡처 비밀을 비운다", () => {
    expect(src("./firstAgent.ts")).toContain(
      'if (import.meta.env.MODE !== "design") return ""'
    );
    expect(firstAgentCaptureSecret()).toBe("");
  });

  it("제품 모드에서 캡처 detected 는 없다", () => {
    vi.stubEnv("MODE", "production");
    for (const pose of FIRST_AGENT_CAPTURE_POSES) {
      expect(firstAgentCaptureDetected(pose), pose).toBeNull();
    }
    expect(firstAgentCaptureDetected(null)).toBeNull();
    expect(firstAgentCaptureAgent()).toEqual({
      agentMemberId: "",
      displayName: "",
      handle: "",
    });
  });

  it("디자인 모드에서 detected 픽스처는 합류 자세(done·sub-joined)만이다", () => {
    vi.stubEnv("MODE", "design");
    const fixture = firstAgentCaptureDetected("done");
    expect(fixture).not.toBeNull();
    expect(fixture?.status).toBe("detected");
    expect(fixture?.agentMemberId).not.toBe("");
    expect(firstAgentCaptureDetected("sub-joined")).not.toBeNull();
    for (const pose of FIRST_AGENT_CAPTURE_POSES) {
      if (pose === "done" || pose === "sub-joined") continue;
      expect(firstAgentCaptureDetected(pose), pose).toBeNull();
    }
    expect(firstAgentCaptureDetected(null)).toBeNull();
  });

  it("done 이 아닌 포즈는 detected 를 심지 않는다", () => {
    expect(src("./FirstAgentStage.tsx")).toContain(
      "firstAgentCaptureDetected(pose)"
    );
    expect(src("./FirstAgentStage.tsx")).not.toContain(
      'firstAgentCaptureDetected("done")'
    );
    expect(src("./FirstAgentStage.tsx")).not.toMatch(
      /useState<HostedAgentConnection \| null>\(\s*firstAgentCaptureDetected/
    );
  });

  it("캡처 픽스처는 코어 상수를 쓴다", () => {
    expect(src("./firstAgent.ts")).toContain("HOSTED_AUTH_MODE");
    expect(src("./firstAgent.ts")).toContain("HOSTED_AGENT_PORT_AUDIENCE");
    expect(src("./firstAgent.ts")).not.toMatch(/authMode:\s*"static_bearer"/);
    expect(src("./firstAgent.ts")).not.toMatch(
      /audience:\s*"\/v1\/mcp\/agent-port"/
    );
  });
});
