// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { MembershipRole, RosterMember } from "@momo/core/lib/api";
import {
  AI_CONNECT_HUB_PATH,
  LOCAL_AGENT_REENTRY_PATH,
} from "@momo/core/features/commands/registry";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { SidebarMyAgent } from "./SidebarMyAgent";

// =============================================================================
// 사이드바의 「에이전트」 줄 (#6840, 시안 O6): 켜진 내 개인 에이전트가 있으면 그 이름과 「나만」, 없으면
// 「에이전트 연결」(누르면 에이전트 연결 장). 게스트 · 역할 모름 · 명부 읽는 중에는 서지 않는다.
// =============================================================================

const WS = "00000000-0000-7000-8000-000000000001";
const ME = "00000000-0000-7000-8000-000000000101";
const OTHER = "00000000-0000-7000-8000-000000000102";


const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const koLocale = await koreanLocale();
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

function agent(ownerId: string, label: string, enabled = true): RosterMember {
  return {
    id: `agent-${ownerId}-${label}`,
    workspaceId: WS,
    kind: "agent",
    status: "active",
    displayName: label,
    handle: label.toLowerCase(),
    channelCount: 0,
    channelIds: [],
    personalAgent: { ownerId, harness: "claude-code", enabled, mentionable: true, label },
  } as unknown as RosterMember;
}

function render(input: { role?: MembershipRole; members?: RosterMember[]; rosterReady?: boolean }): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      createElement(
        MemoryRouter,
        null,
        createElement(LocaleProvider, {
          locale: koLocale,
          children: createElement(SidebarMyAgent, {
            rosterReady: input.rosterReady ?? true,
            members: input.members ?? [],
            selfId: ME,
            role: input.role,
          }),
        })
      )
    );
  });
  return host;
}

function q(id: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${id}"]`);
}

describe("사이드바 「에이전트」 줄", () => {
  it("켜진 내 개인 에이전트가 있으면 그 이름과 「나만」이 서고, 내 도구 화면으로 간다", () => {
    render({ role: "member", members: [agent(OTHER, "남의것"), agent(ME, "내코드")] });
    const row = q("sidebar-my-agent-row");
    expect(row?.textContent).toContain("내코드");
    expect(row?.textContent).toContain("나만");
    expect(row?.textContent).not.toContain("남의것");
    expect(row?.getAttribute("href")).toBe(AI_CONNECT_HUB_PATH);
    expect(q("sidebar-my-agent-connect")).toBeNull();
  });

  it("없으면(남의 것 · 꺼진 것만) 「에이전트 연결」 줄이 서고, 에이전트 연결 장(명령 팔레트와 같은 주소)으로 간다", () => {
    render({ role: "owner", members: [agent(OTHER, "남의것"), agent(ME, "꺼짐", false)] });
    expect(q("sidebar-my-agent-row")).toBeNull();
    const connect = q("sidebar-my-agent-connect");
    expect(connect?.textContent).toContain("에이전트 연결");
    expect(connect?.getAttribute("href")).toBe(LOCAL_AGENT_REENTRY_PATH);
  });

  it("게스트 · 역할 모름 · 명부 읽는 중에는 줄 자체가 없다 (음성 대조)", () => {
    for (const input of [
      { role: "guest" as const },
      { role: undefined },
      { role: "member" as const, rosterReady: false },
    ]) {
      render(input);
      expect(q("sidebar-my-agent"), JSON.stringify(input)).toBeNull();
      act(() => root?.unmount());
      root = null;
      host?.remove();
      host = null;
    }
  });
});
