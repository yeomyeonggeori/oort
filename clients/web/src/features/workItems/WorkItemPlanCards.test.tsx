// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaimCard, PlanDraftCard } from "@momo/core/features/workItems/cards";
import { SessionProvider, type SessionContextValue } from "@/app/session";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import type { AppLocale } from "@/i18n/localeStore";
import { koreanLocale } from "@/testing/koLocale";

// #7269: 허락 카드(W1c) · 작업 계획 초안(W1d) — 기능 표시 뒤, 결정할 사람에게만 같은 결정 부품.

// 결정 부품은 진짜(`ApprovalActions`)를 그린다 — 단추 차례와 낱말을 실제 DOM에서 잰다.
vi.mock("@/features/common/useOffline", () => ({ useOffline: () => false }));

import { WorkItemPlanCards } from "./WorkItemPlanCards";

const plan: PlanDraftCard = {
  approvalId: "ap-plan", agentMemberId: "agent", revision: 1, goal: "목표 글", steps: ["걸음 하나", "걸음 둘"],
  sources: [{ kind: "memory", label: "기억 하나" }, { kind: "repo", label: "저장소 하나" }], deliverables: "결과 글", ifBlocked: "막힘 글", canDecide: true,
};
const claim: ClaimCard = { approvalId: "ap-claim", agentMemberId: "agent", canAllow: true, canDeny: true, expiresAtMs: null };

let root: Root | null = null;
let host: HTMLElement | null = null;
let ko: AppLocale;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ko = await koreanLocale();
});
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});
async function mount(props: { claim?: ClaimCard | null; plan?: PlanDraftCard | null; enabled?: boolean }) {
  root = createRoot(host!);
  const session = { workspaceId: "w", connStatus: "connected", session: { member: { id: "me" } } } as unknown as SessionContextValue;
  await act(async () => {
    root?.render(createElement(QueryClientProvider, { client: new QueryClient() },
      createElement(SessionProvider, { value: session },
        createElement(LocaleProvider, { locale: ko, children: createElement(WorkItemPlanCards, {
          workspaceId: "w", number: 7, claim: props.claim ?? null, plan: props.plan ?? null, nameOf: () => "에이전트 셋", enabled: props.enabled ?? true,
        }) }))));
  });
  return (id: string) => host!.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

describe("기능 표시", () => {
  it("꺼져 있으면 두 카드 모두 그리지 않는다", async () => {
    const $ = await mount({ claim, plan, enabled: false });
    expect($("work-item-claim")).toBeNull();
    expect($("work-item-plan")).toBeNull();
  });
});

describe("작업 계획 초안", () => {
  it("결정할 사람에게 같은 결정 부품으로 「진행 · 고치기 · 그만」 차례, 「에이전트 보고」 꼬리표", async () => {
    const $ = await mount({ plan });
    const order = [...$("work-item-plan")!.querySelectorAll("button")].map((b) => b.textContent);
    expect(order).toEqual(["진행", "고치기", "그만"]);
    expect($("work-item-plan-approve")?.dataset.decision).toBe("approve");
    expect($("work-item-plan-reject")?.dataset.decision).toBe("reject");
    expect($("work-item-plan")?.textContent).toContain("에이전트 보고");
    expect($("work-item-plan-revision")).toBeNull();
  });
  it("결정할 사람이 아니면 단추가 하나도 없다", async () => {
    const $ = await mount({ plan: { ...plan, canDecide: false } });
    expect($("work-item-plan-approve")).toBeNull();
    expect($("work-item-plan")?.querySelector("button")).toBeNull();
  });
  it("「고치기」를 누르면 카드 아래 말 칸이 열리고, 고친 판은 「고친 판 n」 칩", async () => {
    const $ = await mount({ plan: { ...plan, revision: 2 } });
    expect($("work-item-plan-note")).toBeNull();
    await act(async () => $("work-item-plan-revise")?.click());
    expect($("work-item-plan-note")).not.toBeNull();
    expect($("work-item-plan-revision")?.textContent).toBe("고친 판 2");
  });
});

describe("허락 카드", () => {
  it("허락 · 아니요를 둘 다 가진 사람에게만 결정 부품", async () => {
    const $ = await mount({ claim });
    expect([...$("work-item-claim")!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["허락", "아니요"]);
  });
  it("한쪽만 가졌거나 없으면 단추 없이 대기 줄", async () => {
    const $ = await mount({ claim: { ...claim, canDeny: false } });
    expect($("work-item-claim")?.querySelector("button")).toBeNull();
    expect($("work-item-claim-waiting")?.textContent).toContain("기다려요");
  });
});
