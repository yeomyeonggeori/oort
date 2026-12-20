// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError, type WorkSpawnBody } from "@momo/core/lib/api";
import { CALL_MAC_OFF_KEY, CALL_NEEDS_APP_KEY } from "@momo/core/features/auth/personalAgentCall";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { MemoryRouter } from "react-router-dom";
import {
  CALL_READINESS_SETTINGS_STEPS,
  CALL_READINESS_STEPS,
  type CallReadiness,
  type CallReadinessStep,
} from "@momo/core/features/auth/callReadiness";
import type { HumanControlSigner } from "@momo/core/features/auth/signedControl";
import type { PersonalCallSpec } from "@/features/work/personalAgentCalling";
import { PersonalCallNotice, PersonalCallPreview, CALL_SENT_KEY } from "./PersonalCallLine";
import type { CallNotice } from "./usePersonalCall";

// 사유의 문장은 사전에 있다(#6064). 한국어 언어 객체 아래에서 예전 한국어를 그대로 단정한다.
const koLocale = await koreanLocale();
const CALL_MAC_OFF_LINE = koLocale.service.formatMessage(CALL_MAC_OFF_KEY);
const CALL_NEEDS_APP_LINE = koLocale.service.formatMessage(CALL_NEEDS_APP_KEY);
const CALL_SENT_LINE = koLocale.service.formatMessage(CALL_SENT_KEY);

let root: Root | null = null;
let host: HTMLElement | null = null;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function show(notice: CallNotice, onRetry = vi.fn()) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(LocaleProvider, {
        locale: koLocale,
        children: createElement(PersonalCallNotice, { notice, onRetry, onDismiss: () => undefined }),
      })
    )
  );
  return { host, onRetry };
}

const signed = { tool: "claude" } as unknown as WorkSpawnBody;

describe("the line after a call", () => {
  it("success says it went and offers no retry", () => {
    const { host } = show({ channelId: "c", retrying: false, call: { state: "called", replayed: false, controlId: "x" } });
    expect(host.querySelector("[data-testid='composer-call-text']")?.textContent).toBe(CALL_SENT_LINE);
    expect(host.querySelector("[data-testid='composer-call-retry']")).toBeNull();
  });

  it("Mac off is labelled 전달 안 됨, says the core sentence, and the retry resends the same signature", () => {
    const { host, onRetry } = show({
      channelId: "c",
      retrying: false,
      call: { state: "not_delivered", stage: "server", message: { key: CALL_MAC_OFF_KEY }, error: new ApiError(409, "", "work_host_offline"), signed },
    });
    expect(host.querySelector("[data-testid='composer-call-label']")?.textContent).toBe("전달 안 됨");
    expect(host.querySelector("[data-testid='composer-call-text']")?.textContent).toBe(CALL_MAC_OFF_LINE);
    act(() => host.querySelector<HTMLButtonElement>("[data-testid='composer-call-retry']")?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("a refusal that cannot be retried (no stored signature) offers no retry button", () => {
    const { host } = show({
      channelId: "c",
      retrying: false,
      call: { state: "not_delivered", stage: "server", message: { raw: "x" }, error: null, signed: null },
    });
    expect(host.querySelector("[data-testid='composer-call-retry']")).toBeNull();
  });

  it("a browser's message-only outcome shows the sentence with no retry", () => {
    const { host } = show({
      channelId: "c",
      retrying: false,
      call: { state: "message_only", reason: "no_signer", message: { key: CALL_NEEDS_APP_KEY } },
    });
    expect(host.querySelector("[data-testid='composer-call-label']")?.textContent).toBe("메시지만 보냈어요");
    expect(host.querySelector("[data-testid='composer-call-text']")?.textContent).toBe(CALL_NEEDS_APP_LINE);
    expect(host.querySelector("[data-testid='composer-call-retry']")).toBeNull();
  });
});

// 보내기 전 한 줄 (#6739): 남은 첫 걸음의 문장, 설정에서 끝나는 걸음이면 그 자리로 가는 길.
const SIGNER: HumanControlSigner = { sign: async () => Promise.reject(new Error("unused")) };

function firstStep(step: CallReadinessStep): CallReadiness {
  return { checks: [], remaining: [step], unknown: [], waiting: [], first: step, ready: false };
}

function previewSpec(readiness: CallReadiness | null): Pick<PersonalCallSpec, "agent" | "host" | "signer" | "audience" | "readiness"> {
  return {
    agent: { memberId: "a", handle: "my-claude", label: "my-claude", harness: "claude" },
    host: { hostId: "h", hostName: "Studio Mac", folderId: "f", online: true },
    signer: SIGNER,
    audience: "channel",
    readiness,
  };
}

function showPreview(spec: ReturnType<typeof previewSpec>, korean: boolean) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const preview = createElement(MemoryRouter, null, createElement(PersonalCallPreview, { spec }));
  act(() => root?.render(korean ? createElement(LocaleProvider, { locale: koLocale, children: preview }) : preview));
  return host;
}

describe("the line before a call (#6739)", () => {
  for (const step of CALL_READINESS_STEPS) {
    it(`「${step}」: its own sentence; a settings step links to 설정 › 기기; English shows no Hangul`, () => {
      const ko = showPreview(previewSpec(firstStep(step)), true);
      const blocked = ko.querySelector("[data-testid='composer-call-blocked']");
      expect(blocked?.getAttribute("data-call-step")).toBe(step);
      expect(blocked?.textContent ?? "").toMatch(/[가-힣]/);
      const link = ko.querySelector("[data-testid='composer-call-settings']");
      expect(link !== null, step).toBe(CALL_READINESS_SETTINGS_STEPS.has(step));
      act(() => root?.unmount());
      ko.remove();
      const en = showPreview(previewSpec(firstStep(step)), false);
      expect(en.textContent ?? "").not.toBe("");
      expect(en.textContent ?? "", step).not.toMatch(/[ㄱ-ㆎ가-힣]/);
    });
  }

  it("no step left: the destination line, in Korean as before and with no Hangul in English", () => {
    const ko = showPreview(previewSpec(null), true);
    expect(ko.querySelector("[data-testid='composer-call-destination']")?.textContent).toBe("내 맥 · Studio Mac · Claude Code");
    act(() => root?.unmount());
    ko.remove();
    const en = showPreview(previewSpec(null), false);
    expect(en.querySelector("[data-testid='composer-call-destination']")?.textContent).toBe("Your Mac · Studio Mac · Claude Code");
    expect(en.textContent ?? "").not.toMatch(/[ㄱ-ㆎ가-힣]/);
  });

  it("a browser tab with no readiness yet: no Hangul in English either", () => {
    const en = showPreview({ ...previewSpec(null), signer: null }, false);
    expect(en.querySelector("[data-testid='composer-call-blocked']")?.getAttribute("data-call-step")).toBe("not_desktop_app");
    expect(en.textContent ?? "").not.toMatch(/[ㄱ-ㆎ가-힣]/);
  });
});
