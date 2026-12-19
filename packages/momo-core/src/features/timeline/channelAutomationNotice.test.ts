import { describe, expect, it } from "vitest";
import { createLocaleService, resolveLocaleContext } from "../../i18n";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import {
  dedupeChannelAutomationNotices,
  formatChannelAutomationNotice,
  isChannelAutomationNotice,
  parseChannelAutomationNotice,
  sanitizeNoticeHost,
  sanitizeNoticeRepoName,
} from "./channelAutomationNotice";

function makeLocale(tag: "ko-KR" | "en-US") {
  const svc = createLocaleService(
    resolveLocaleContext(tag, { languages: [tag], timeZone: "Asia/Seoul" })
  );
  svc.updateContext({
    ...svc.context,
    messageLocale: tag,
    catalog: tag === "ko-KR" ? koCatalog : enCatalog,
  });
  return svc;
}

const HANGUL = /[\uAC00-\uD7A3]/;

function makeMessage(overrides: Partial<{
  id: string;
  seq: number;
  type: string;
  props: Record<string, unknown>;
  authorMemberId: string;
}> = {}) {
  return {
    id: overrides.id ?? "msg-1",
    seq: overrides.seq ?? 10,
    type: overrides.type ?? "system",
    props: overrides.props ?? {},
    authorMemberId: overrides.authorMemberId ?? "member-admin-1",
  };
}

describe("channelAutomationNotice (S10 · #7471)", () => {
  it("비공개 알림 시작 안내에 설정한 사람 이름과 순수 호스트만 붙이고 전체 주소 · 비밀은 0건이다", () => {
    const ko = makeLocale("ko-KR");
    const msg = makeMessage({
      props: {
        kind: "outbound_private_started",
        actorName: "지민",
        url: "https://user:supersecret@hooks.slack.com/services/T000/B000/SECRET_TOKEN_123?token=abc#frag",
      },
    });
    const notice = parseChannelAutomationNotice(msg);
    expect(notice).not.toBeNull();
    expect(notice?.destinationHost).toBe("hooks.slack.com");

    const text = formatChannelAutomationNotice(notice!, ko.formatMessage);
    expect(text).toContain("지민");
    expect(text).toContain("hooks.slack.com");
    expect(text).not.toContain("https://");
    expect(text).not.toContain("SECRET_TOKEN_123");
    expect(text).not.toContain("supersecret");
    expect(text).not.toContain("token=abc");
    expect(text).not.toContain("/services/");
  });

  it("sanitizeNoticeHost는 비밀 토큰 꼴이나 비정상 호스트를 버려 전체 주소 · 비밀 0건을 지킨다", () => {
    expect(sanitizeNoticeHost("https://hooks.slack.com/services/T1/B2/XYZ")).toBe("hooks.slack.com");
    expect(sanitizeNoticeHost("discord.com/api/webhooks/12345/secret_token")).toBe("discord.com");
    expect(sanitizeNoticeHost("api.example.com:443")).toBe("api.example.com");
    expect(sanitizeNoticeHost("ghs_1234567890abcdef")).toBeNull();
    expect(sanitizeNoticeHost("whsec_secretvalue")).toBeNull();
    expect(sanitizeNoticeHost("javascript:alert(1)")).toBeNull();
    expect(sanitizeNoticeHost("")).toBeNull();
  });

  it("비공개 알림 해제와 신호 담당 변경 · PR까지 올림 · 저장소 추가 5종에 설정한 사람 이름과 필요한 필드를 붙인다", () => {
    const ko = makeLocale("ko-KR");
    const lookup = {
      resolveMemberName: (id: string) =>
        id === "member-admin-1" ? "하늘" : id === "agent-1" ? "트리아지봇" : undefined,
    };

    const stopped = parseChannelAutomationNotice(
      makeMessage({ props: { kind: "outbound_private_stopped" } })
    );
    expect(formatChannelAutomationNotice(stopped!, ko.formatMessage, lookup)).toBe(
      "하늘 님이 이 비공개 채널의 외부 알림을 해제했어요"
    );

    const assigned = parseChannelAutomationNotice(
      makeMessage({
        props: {
          kind: "signal_assignee_changed",
          agentMemberId: "agent-1",
          automationStage: "triage_and_work",
        },
      })
    );
    const assignedText = formatChannelAutomationNotice(assigned!, ko.formatMessage, lookup);
    expect(assignedText).toContain("하늘");
    expect(assignedText).toContain("트리아지봇");
    expect(assignedText).toContain("분류와 업무 열기까지");

    const promoted = parseChannelAutomationNotice(
      makeMessage({
        props: {
          kind: "signal_stage_promoted_pr",
          automationStage: "pull_request",
        },
      })
    );
    const promotedText = formatChannelAutomationNotice(promoted!, ko.formatMessage, lookup);
    expect(promotedText).toContain("하늘");
    expect(promotedText).toContain("PR까지");

    const repoAdded = parseChannelAutomationNotice(
      makeMessage({
        props: {
          kind: "signal_repo_added",
          repository: "https://github.com/acme/oort-web.git?token=secret",
        },
      })
    );
    expect(repoAdded?.repositoryName).toBe("acme/oort-web");
    const repoText = formatChannelAutomationNotice(repoAdded!, ko.formatMessage, lookup);
    expect(repoText).toContain("하늘");
    expect(repoText).toContain("acme/oort-web");
    expect(repoText).not.toContain("token=secret");
    expect(sanitizeNoticeRepoName("bad/repo/extra/path")).toBeNull();
  });

  it("음성 대조: 일반 글(type !== system)이 props.kind를 흉내 내도 서버 안내로 인정하지 않는다", () => {
    const spoofed = makeMessage({
      type: "text",
      props: {
        kind: "outbound_private_started",
        actorName: "공격자",
        host: "evil.example.com",
      },
    });
    expect(parseChannelAutomationNotice(spoofed)).toBeNull();
    expect(isChannelAutomationNotice(spoofed)).toBe(false);
  });

  it("담당 변경 · PR까지 올림 · 저장소 추가 안내를 다시 읽어도 중복 0건으로 1줄씩만 남긴다", () => {
    const m1 = makeMessage({
      id: "m-1",
      seq: 1,
      props: { kind: "signal_assignee_changed", noticeKey: "evt-1", agentName: "봇", stage: "triage_and_work" },
    });
    const m1Dup = makeMessage({
      id: "m-1-reread",
      seq: 2,
      props: { kind: "signal_assignee_changed", noticeKey: "evt-1", agentName: "봇", stage: "triage_and_work" },
    });
    const m2 = makeMessage({
      id: "m-2",
      seq: 3,
      props: { kind: "signal_stage_promoted_pr", noticeKey: "evt-2" },
    });
    const m2Dup = makeMessage({
      id: "m-2",
      seq: 3,
      props: { kind: "signal_stage_promoted_pr", noticeKey: "evt-2" },
    });
    const m3 = makeMessage({
      id: "m-3",
      seq: 4,
      props: { kind: "signal_repo_added", noticeKey: "evt-3", repository: "acme/app" },
    });
    const normal = makeMessage({ id: "m-4", seq: 5, type: "text", props: {} });

    const deduped = dedupeChannelAutomationNotices([m1, m1Dup, m2, m2Dup, m3, normal]);
    expect(deduped.map((m) => m.id)).toEqual(["m-1", "m-2", "m-3", "m-4"]);
  });

  it("영어 화면(en-US)에서는 5종 서버 안내 문구에 새 한글 문구가 0개다", () => {
    const en = makeLocale("en-US");
    const samples = [
      makeMessage({ props: { kind: "outbound_private_started", actorName: "Alex", host: "hooks.slack.com" } }),
      makeMessage({ props: { kind: "outbound_private_stopped", actorName: "Alex" } }),
      makeMessage({ props: { kind: "signal_assignee_changed", actorName: "Alex", agentName: "TriageBot", stage: "pull_request" } }),
      makeMessage({ props: { kind: "signal_stage_promoted_pr", actorName: "Alex" } }),
      makeMessage({ props: { kind: "signal_repo_added", actorName: "Alex", repository: "acme/app" } }),
    ];
    for (const sample of samples) {
      const notice = parseChannelAutomationNotice(sample);
      expect(notice).not.toBeNull();
      const text = formatChannelAutomationNotice(notice!, en.formatMessage);
      expect(text).not.toMatch(HANGUL);
    }
  });
});
