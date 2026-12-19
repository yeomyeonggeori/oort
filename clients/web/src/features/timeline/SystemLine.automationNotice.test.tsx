// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
afterEach(cleanup);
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
        props: { kind: "signal_stage_promoted_pr", actorName: "Alex" },
      },
      {
        id: "m-3",
        seq: 3,
        type: "system" as const,
        authorMemberId: "admin-1",
        body: "",
        props: { kind: "signal_repo_added", actorName: "Alex", repository: "acme/oort" },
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
        props: { kind: "signal_repo_added", noticeKey, actorName: "지민", repository: "acme/oort" },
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
});
