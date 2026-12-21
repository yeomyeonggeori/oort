// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { catalog as esCatalog } from "@momo/core/i18n/generated/es-419";
import { catalog as frCatalog } from "@momo/core/i18n/generated/fr-FR";
import { createMessageCopy } from "@momo/core/testkit/i18n";
import { agentTurnBadgeCopy, turnHubSentence, turnWord } from "@/features/agents/turnCopy";
import type { AgentWorkingSignal } from "@/features/agents/agentWorkingSignal";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { createAppLocale, type AppLocale } from "@/i18n/localeStore";
import { AgentTurnBadge } from "./AgentTurnBadge";

const NOW = 1_700_000_000_000;

let en: AppLocale;

beforeAll(async () => {
  en = await createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
});

function turn(overrides: Partial<AgentWorkingSignal> = {}): AgentWorkingSignal {
  return {
    memberId: "agent-1",
    channelId: "chan-1",
    state: "working",
    source: "run",
    headlines: [],
    lastActivityAtMs: NOW,
    ...overrides,
  };
}

afterEach(cleanup);

describe("영어 화면 (#6524): 채널 줄 상태 알약 · 허브 칩에 한글이 남지 않는다", () => {
  it("채널 줄 알약과 오프라인 접근성 이름이 영어 사전에서 나온다", () => {
    const fm = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
    const copy = agentTurnBadgeCopy(
      [turn({ state: "awaiting_approval" })],
      () => ({ name: "Atlas" }),
      fm
    );
    expect(copy?.text).toBe("Approval needed");
    expect(copy?.label).toBe("Atlas is waiting for approval.");

    render(
      <LocaleProvider locale={en}>
        <AgentTurnBadge
          state={copy!.state}
          text={copy!.text}
          label={copy!.label}
          live={false}
          testId="agent-turn-badge"
        />
      </LocaleProvider>
    );
    const badge = screen.getByTestId("agent-turn-badge");
    expect(badge.textContent ?? "").toContain("Approval needed");
    expect(badge.getAttribute("title") ?? "").toContain("Disconnected, so updates paused");
    expect(badge.textContent ?? "").not.toMatch(/[가-힣]/);
    expect(badge.getAttribute("title") ?? "").not.toMatch(/[가-힣]/);
  });

  it("허브 칩(turnWord · turnHubSentence)과 프랑스어·스페인어 알약도 한글이 없고 같은 낱말을 쓴다", () => {
    const enFm = createMessageCopy({ messageLocale: "en-US", catalog: enCatalog });
    const frFm = createMessageCopy({ messageLocale: "fr-FR", catalog: frCatalog });
    const esFm = createMessageCopy({ messageLocale: "es-419", catalog: esCatalog });
    const claimed = { phase: "claimed" as const, leaseState: "live" as const, queuedAtMs: NOW - 10_000 };
    expect(turnWord("queued", claimed, enFm)).toBe("Picked up");
    expect(turnHubSentence("Atlas", "queued", claimed, enFm)).toBe(
      "Agent Atlas picked up the work. No report yet."
    );
    expect(turnWord("queued", claimed, frFm)).toBe("Pris");
    expect(turnWord("queued", claimed, esFm)).toBe("Tomado");
    expect(turnWord("awaiting_approval", undefined, frFm)).toBe("Approbation requise");
    expect(turnWord("awaiting_approval", undefined, esFm)).toBe("Requiere aprobación");
  });
});
