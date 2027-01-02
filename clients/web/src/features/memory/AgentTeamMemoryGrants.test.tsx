// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@momo/core/lib/api";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { parseAgentTeamMemoryGrant } from "@momo/core/features/memory/agentGrantsModel";
import { projectQueryKeys } from "@momo/core/features/projects/api";
import { koreanLocale } from "@/testing/koLocale";
import { AgentDefaultAsk } from "../inbox/AgentDefaultAsk";
import { useAgentAsk } from "../inbox/useAgentAsk";
import { AgentTeamMemoryGrantsSection } from "./AgentTeamMemoryGrantsSection";
import { AGENT, ME, WS, byTestId, click, flush, mount, unmount, waitUntil } from "./memoryTestKit";

const api = vi.hoisted(() => ({
  listAgentTeamMemoryGrants: vi.fn(), grantAgentTeamMemory: vi.fn(), revokeAgentTeamMemory: vi.fn(),
  setAgentDefault: vi.fn(), askAgentDefaultLater: vi.fn(),
}));
vi.mock("@momo/core/features/memory/agentGrantsApi", async importOriginal => ({
  ...await importOriginal<typeof import("@momo/core/features/memory/agentGrantsApi")>(), ...api,
}));

const grant = parseAgentTeamMemoryGrant({
  agentId: AGENT, displayName: "도구", handle: "helper", status: "active",
  classificationStatus: "classified", classification: "team", invocationScope: "workspace",
  callableBy: "teammates", executionPlace: "shared_runner", authLocation: "server_vault",
  modelLicenseOwner: "team", modelName: "hidden-model", grantState: "not_granted",
  canReadTeamMemory: false, adminGranted: false, ownerOptedOut: false,
});
const defaults = { seq: 7, defaultOn: false, keptOffCount: 0, eligibleCount: 1, operatorEnabled: true };
const list = { agentDefault: defaults, agents: [{ ...grant, reason: "needs_grant", defaultEligible: true }] };
const directory = makeDirectory([]);
const switches = { readToolsEnabled: true, offServerDeliveryEnabled: true };
const control = (name: string) => byTestId(document, "memory-agent-grant-switch-" + name);
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.resetAllMocks();
  api.listAgentTeamMemoryGrants.mockResolvedValue(list);
});
afterEach(() => { unmount(); vi.useRealTimers(); });

async function show(role: "admin" | "member" = "admin", offline = false) {
  const view = mount(<AgentTeamMemoryGrantsSection workspaceId={WS} role={role} offline={offline}
    directory={directory} operatorSwitches={switches} />, { locale: await koreanLocale() });
  await flush();
  await flush();
  return view;
}

describe("팀 기억", () => {
  it("켜기와 끄기는 응답 전에 바뀌고 한 줄만 바꿔도 질문과 수를 갱신한다", async () => {
    const { client } = await show();
    const refresh = vi.spyOn(client, "invalidateQueries");
    const on = { ...list.agents[0], reason: "direct_grant", canReadTeamMemory: true };
    let done!: (value: unknown) => void;
    api.grantAgentTeamMemory.mockReturnValue(new Promise(resolve => { done = resolve; }));
    click(control("helper"));
    await waitUntil(() => control("helper")?.getAttribute("aria-checked") === "true", "즉시 켜짐");
    expect(control("all")?.hasAttribute("disabled")).toBe(true);
    expect(api.grantAgentTeamMemory).toHaveBeenCalledWith(WS, AGENT);
    api.listAgentTeamMemoryGrants.mockResolvedValue({ ...list, agents: [on] });
    done({ grant: on, changed: true });
    await waitUntil(() => refresh.mock.calls.length > 0, "갱신");
    expect(refresh).toHaveBeenCalledWith(expect.objectContaining({queryKey: ["inbox", WS]}));
    expect(refresh).toHaveBeenCalledWith({queryKey: projectQueryKeys.confirmations(WS)});
    await waitUntil(() => !control("helper")?.hasAttribute("disabled"), "저장 완료");
    api.revokeAgentTeamMemory.mockReturnValue(new Promise(() => undefined));
    click(control("helper"));
    await waitUntil(() => control("helper")?.getAttribute("aria-checked") === "false", "즉시 꺼짐");
    expect(api.revokeAgentTeamMemory).toHaveBeenCalledWith(WS, AGENT);
  });

  it("409는 새 목록을 읽고 덮어쓰지 않는다", async () => {
    const { host } = await show();
    api.setAgentDefault.mockRejectedValue(new ApiError(409, "internal"));
    api.listAgentTeamMemoryGrants.mockResolvedValue({ ...list, agentDefault: {...defaults, seq: 8, defaultOn: true} });
    click(control("all"));
    await waitUntil(() => !!host.querySelector('[role="alert"]'), "충돌");
    expect(host.textContent).toContain("다른 관리자");
    expect(host.textContent).not.toContain("internal");
    expect(control("all")?.getAttribute("aria-checked")).toBe("true");
    expect(api.setAgentDefault.mock.calls).toEqual([[WS, "all_on", 7, "settings"]]);
    expect(api.listAgentTeamMemoryGrants).toHaveBeenCalledTimes(2);
  });

  it("옛 목록은 개별 스위치만 보이고 저장 실패에서 돌아온다", async () => {
    api.listAgentTeamMemoryGrants.mockResolvedValue({agents: [grant]});
    const {host} = await show();
    expect(control("all")).toBeNull();
    api.grantAgentTeamMemory.mockRejectedValue(new ApiError(500, "internal"));
    click(control("helper"));
    await waitUntil(() => !!host.querySelector('[role="alert"]'), "오류");
    expect(control("helper")?.getAttribute("aria-checked")).toBe("false");
  });

  it("개별 스위치와 전체 스위치 모두 확인 창을 열지 않는다", async () => {
    for (const name of ["helper", "all"]) {
      const {host} = await show();
      api.grantAgentTeamMemory.mockReturnValue(new Promise(() => undefined));
      api.setAgentDefault.mockReturnValue(new Promise(() => undefined));
      click(control(name));
      await flush();
      expect(host.querySelector('[role="dialog"],[role="alertdialog"]')).toBeNull();
      expect(name === "all" ? api.setAgentDefault : api.grantAgentTeamMemory).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it("모델과 소유자 정보는 노출하지 않는다", async () => {
    expect((await show()).host.textContent).not.toMatch(/hidden-model|서버 안|팀용|소유자/);
  });

  it("비관리자는 목록도 요청하지 않는다", async () => {
    const { host } = await show("member");
    expect(host.textContent).toBe("");
    expect(api.listAgentTeamMemoryGrants).not.toHaveBeenCalled();
  });

  it("연결이 없으면 잠근다", async () => {
    await show("admin", true);
    expect(control("helper")?.hasAttribute("disabled")).toBe(true);
  });

  it("빈 목록과 읽기 실패를 구분한다", async () => {
    api.listAgentTeamMemoryGrants.mockResolvedValue({agents: []});
    expect((await show()).host.textContent).toContain("아직 없어요");
    unmount();
    api.listAgentTeamMemoryGrants.mockRejectedValue(new ApiError(500, "internal"));
    const { host } = await show();
    await waitUntil(() => host.textContent?.includes("다시 시도") === true, "읽기 실패");
  });
});

function askButton(host: HTMLElement, label: string) {
  return Array.from(host.querySelectorAll("button")).find(button => button.textContent === label) ?? null;
}

function Ask() {
  const ask = useAgentAsk(WS, ME, "ask");
  return ask.visible ? <AgentDefaultAsk ask={ask} count={1} directory={directory} offline={false} /> : null;
}

it("모두 켜고 응답 번호로 기본값만 되돌린다", async () => {
  api.setAgentDefault.mockResolvedValue({ ...defaults, seq: 3 });
  const { host } = mount(<Ask />, {locale: await koreanLocale()});
  click(askButton(host, "모두 켜기"));
  await waitUntil(() => !!host.textContent?.includes("되돌리기"), "접힌 줄");
  const undo = host.querySelector("button");
  expect(document.activeElement).toBe(undo);
  vi.useFakeTimers();
  await act(() => vi.advanceTimersByTimeAsync(4100));
  expect(host.textContent).toContain("켰어요");
  vi.useRealTimers();
  click(undo);
  await waitUntil(() => !host.textContent, "사라짐");
  expect(api.setAgentDefault.mock.calls).toEqual([[WS, "all_on", 0, "one_time_ask"], [WS, "one_by_one", 3, "one_time_ask"]]);
});

it("손이나 초점이 떠난 뒤 4초 동안만 유지한다", async () => {
  api.setAgentDefault.mockResolvedValue({ ...defaults, seq: 3 });
  const {host} = mount(<Ask />, {locale: await koreanLocale()});
  click(askButton(host, "모두 켜기"));
  await waitUntil(() => !!host.textContent?.includes("되돌리기"), "접힌 줄");
  vi.useFakeTimers();
  act(() => host.querySelector("button")?.blur());
  await act(() => vi.advanceTimersByTimeAsync(3999));
  expect(host.textContent).toContain("켰어요");
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(host.textContent).toBe("");
});

it("되돌리기 경합에서는 한 줄만 남긴다", async () => {
  api.setAgentDefault.mockResolvedValueOnce({...defaults, seq: 3}).mockRejectedValueOnce(new ApiError(409, "internal"));
  const {host} = mount(<Ask />, {locale: await koreanLocale()});
  click(askButton(host, "모두 켜기"));
  await waitUntil(() => !!host.textContent?.includes("되돌리기"), "접힌 줄");
  click(host.querySelector("button"));
  await waitUntil(() => !!host.querySelector('[role="alert"]'), "경합");
  expect(host.textContent).toContain("다른 관리자");
  expect(host.querySelector("button")).toBeNull();
  expect(api.setAgentDefault).toHaveBeenCalledTimes(2);
});

it("나중에는 개인 요청만 남긴다", async () => {
  const { host } = mount(<Ask />, {locale: await koreanLocale()});
  expect(Array.from(host.querySelectorAll("button"), item => item.textContent)).toEqual(["나중에", "고르기", "모두 켜기"]);
  click(askButton(host, "나중에"));
  await waitUntil(() => !host.textContent, "나중에");
  expect(api.askAgentDefaultLater).toHaveBeenCalledWith(WS);
  expect(api.setAgentDefault).not.toHaveBeenCalled();
});
