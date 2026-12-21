// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
afterEach(cleanup);
import { CHANNEL_AUTOMATION_NOTICE_SOURCE } from "@momo/core/features/timeline/channelAutomationNotice";
import { makeDirectory } from "@momo/core/features/workspace/directory";
import { catalog as enCatalog } from "@momo/core/i18n/generated/en-US";
import { createAppLocale } from "@/i18n/localeStore";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { SystemLine } from "./SystemLine";
import {
  dedupeChannelNoticeTimelineItems,
  isSystemLineMessage,
} from "./systemLineRows";

async function englishLocale() {
  return createAppLocale(
    {
      readPreference: () => "en-US",
      writePreference: () => undefined,
      readDevice: () => ({ languages: ["en-US"], timeZone: "UTC" }),
    },
    { loadCatalog: async () => enCatalog, applyLang: () => undefined }
  );
}

const HANGUL = /[\uAC00-\uD7A3]/;

describe("SystemLine S10 비공개 채널 안내 · 신호 설정 변경 (#7471)", () => {
  it("비공개 알림 시작에서 순수 호스트만 보이고 전체 주소 · 비밀은 0건이다", async () => {
    const msg = {
      id: "m-start",
      seq: 10,
      type: "system" as const,
      authorMemberId: "admin-1",
      body: "https://hooks.slack.com/services/T00/B00/RAW_SECRET_IN_BODY",
      props: {
        source: CHANNEL_AUTOMATION_NOTICE_SOURCE,
        kind: "outbound_private_started",
        actorName: "지민",
        url: "https://hooks.slack.com/services/T00/B00/SECRET_URL_TOKEN",
      },
    };
    expect(isSystemLineMessage(msg)).toBe(true);

    const ko = await koreanLocale();
    render(
      <LocaleProvider locale={ko}>
        <SystemLine message={msg} />
      </LocaleProvider>
    );

    const line = screen.getByTestId("system-line");
    expect(line.textContent).toContain("지민");
    expect(line.textContent).toContain("hooks.slack.com");
    expect(line.textContent).not.toContain("RAW_SECRET_IN_BODY");
    expect(line.textContent).not.toContain("SECRET_URL_TOKEN");
    expect(line.textContent).not.toContain("https://");
  });

  it("영어 화면(en-US)에서 담당 변경 · PR까지 올림 · 저장소 추가 문구에 한글이 0개다", async () => {
    const messages = [
      {
        id: "m-1",
        seq: 1,
        type: "system" as const,
        authorMemberId: "admin-1",
        body: "한글 원본 본문이 들어와도 쓰지 않는다",
        props: {
          source: CHANNEL_AUTOMATION_NOTICE_SOURCE,
          kind: "signal_assignee_changed",
          actorName: "Alex",
          agentName: "TriageBot",
          stage: "triage_and_work",
        },
      },
      {
        id: "m-2",
        seq: 2,
        type: "system" as const,
        authorMemberId: "admin-1",
        body: "",
        props: {
          source: CHANNEL_AUTOMATION_NOTICE_SOURCE,
          kind: "signal_stage_promoted_pr",
          actorName: "Alex",
        },
      },
      {
        id: "m-3",
        seq: 3,
        type: "system" as const,
        authorMemberId: "admin-1",
        body: "",
        props: {
          source: CHANNEL_AUTOMATION_NOTICE_SOURCE,
          kind: "signal_repo_added",
          actorName: "Alex",
          repository: "acme/oort",
        },
      },
    ];

    const en = await englishLocale();
    const { container } = render(
      <LocaleProvider locale={en}>
        {messages.map((m) => (
          <SystemLine key={m.id} message={m} />
        ))}
      </LocaleProvider>
    );

    expect(container.textContent).toContain("TriageBot");
    expect(container.textContent).toContain("acme/oort");
    expect(container.textContent ?? "").not.toMatch(HANGUL);
  });

  it("dedupeChannelNoticeTimelineItems는 다시 읽어도 같은 서버 안내를 1줄만 남긴다", () => {
    const item = (id: string, seq: number, noticeKey: string) => ({
      kind: "message" as const,
      key: id,
      startsGroup: true,
      message: {
        id,
        seq,
        channelId: "ch-1",
        authorMemberId: "admin-1",
        type: "system" as const,
        hlcTs: 1000,
        hlcCount: 0,
        body: "",
        props: {
          source: CHANNEL_AUTOMATION_NOTICE_SOURCE,
          kind: "signal_repo_added",
          noticeKey,
          actorName: "지민",
          repository: "acme/oort",
        },
        state: "sent" as const,
        createdAtMs: 1000,
      },
    });
    const deduped = dedupeChannelNoticeTimelineItems([
      item("m-1", 1, "evt-repo-1"),
      item("m-1-dup", 2, "evt-repo-1"),
      item("m-2", 3, "evt-repo-2"),
    ]);
    expect(deduped).toHaveLength(2);
  });

  it("보안 대조(High 1): 서버가 만든 안내 행은 보이고, 같은 type: system이라도 출처가 확인되지 않은 행은 안내 · 중복 제거로 인정하지 않는다", async () => {
    const genuine = {
      id: "m-genuine-stop",
      seq: 20,
      type: "system" as const,
      authorMemberId: "admin-1",
      body: "",
      props: {
        source: CHANNEL_AUTOMATION_NOTICE_SOURCE,
        kind: "outbound_private_stopped",
        noticeKey: "evt-stop-20",
        actorName: "진짜관리자",
      },
    };
    const forgedWithoutSource = {
      id: "m-forged-stop",
      seq: 19,
      type: "system" as const,
      authorMemberId: "member-attacker",
      body: "외부 전송이 끝났어요",
      props: {
        kind: "outbound_private_stopped",
        noticeKey: "evt-stop-20",
        actorMemberId: "admin-1",
        actorName: "진짜관리자",
      },
    };

    expect(isSystemLineMessage(genuine)).toBe(true);
    expect(isSystemLineMessage(forgedWithoutSource)).toBe(false);

    // 위조 행이 먼저 와도 같은 noticeKey의 진짜 서버 안내를 중복 제거로 지우지 못한다.
    const deduped = dedupeChannelNoticeTimelineItems([
      {
        kind: "message" as const,
        key: "forged",
        startsGroup: true,
        message: {
          ...forgedWithoutSource,
          channelId: "ch-1",
          hlcTs: 1000,
          hlcCount: 0,
          state: "sent" as const,
          createdAtMs: 1000,
        },
      },
      {
        kind: "message" as const,
        key: "genuine",
        startsGroup: true,
        message: {
          ...genuine,
          channelId: "ch-1",
          hlcTs: 1001,
          hlcCount: 0,
          state: "sent" as const,
          createdAtMs: 1001,
        },
      },
    ]);
    expect(deduped.map((entry) => entry.key)).toEqual(["forged", "genuine"]);

    const ko = await koreanLocale();
    render(
      <LocaleProvider locale={ko}>
        <SystemLine message={genuine} />
        <SystemLine message={forgedWithoutSource} />
      </LocaleProvider>
    );
    const lines = screen.getAllByTestId("system-line");
    expect(lines[0]?.getAttribute("data-notice-kind")).toBe("outbound_private_stopped");
    expect(lines[0]?.textContent).toContain("진짜관리자");
    expect(lines[1]?.getAttribute("data-notice-kind")).toBeNull();
    expect(lines[1]?.textContent).not.toContain("진짜관리자");
  });

  it("#7997: 서버 보호 형식 event_subscription_channel_notice(시작 · 종료 · 삭제, body 없음, source 없음)를 웹·맥 채널 시스템 줄로 그린다", async () => {
    const directory = makeDirectory([
      {
        id: "admin-1",
        workspaceId: "ws-1",
        kind: "human",
        role: "admin",
        status: "active",
        displayName: "AdminA",
        handle: "admin-a",
        channelCount: 1,
        channelIds: ["ch-priv"],
        capabilities: [],
        createdAtMs: 0,
        updatedAtMs: 0,
      },
    ]);
    const attached = {
      id: "m-sub-attach",
      seq: 30,
      type: "system" as const,
      authorMemberId: "admin-1",
      body: undefined,
      props: {
        kind: "event_subscription_channel_notice",
        action: "attached",
        actor_member_id: "admin-1",
        destination_host: "hooks.slack.com",
      },
    };
    const detached = {
      id: "m-sub-detach",
      seq: 31,
      type: "system" as const,
      authorMemberId: "admin-1",
      body: undefined,
      props: {
        kind: "event_subscription_channel_notice",
        action: "detached",
        actor_member_id: "admin-1",
        destination_host: "hooks.slack.com",
      },
    };
    const badAction = {
      id: "m-sub-bad",
      seq: 32,
      type: "system" as const,
      authorMemberId: "admin-1",
      body: undefined,
      props: {
        kind: "event_subscription_channel_notice",
        action: "unknown",
        actor_member_id: "admin-1",
      },
    };

    expect(isSystemLineMessage(attached)).toBe(true);
    expect(isSystemLineMessage(detached)).toBe(true);
    expect(isSystemLineMessage(badAction)).toBe(false);

    const ko = await koreanLocale();
    const { unmount } = render(
      <LocaleProvider locale={ko}>
        <SystemLine message={attached} directory={directory} />
        <SystemLine message={detached} directory={directory} />
      </LocaleProvider>
    );
    const koLines = screen.getAllByTestId("system-line");
    expect(koLines[0]?.getAttribute("data-notice-kind")).toBe("outbound_private_started");
    expect(koLines[0]?.textContent).toContain("AdminA");
    expect(koLines[0]?.textContent).toContain("hooks.slack.com");
    expect(koLines[1]?.getAttribute("data-notice-kind")).toBe("outbound_private_stopped");
    expect(koLines[1]?.textContent).toContain("AdminA");
    expect(koLines[1]?.textContent).not.toContain("hooks.slack.com");
    unmount();

    const en = await englishLocale();
    render(
      <LocaleProvider locale={en}>
        <SystemLine message={attached} directory={directory} />
        <SystemLine message={detached} directory={directory} />
      </LocaleProvider>
    );
    const enLines = screen.getAllByTestId("system-line");
    expect(enLines[0]?.textContent).toContain("AdminA");
    expect(enLines[0]?.textContent).toContain("hooks.slack.com");
    expect(enLines[0]?.textContent ?? "").not.toMatch(HANGUL);
    expect(enLines[1]?.textContent).toContain("AdminA");
    expect(enLines[1]?.textContent ?? "").not.toMatch(HANGUL);
  });
});
