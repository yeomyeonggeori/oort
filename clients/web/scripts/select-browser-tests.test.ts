import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { selectBrowserTests } from "./select-browser-tests.mjs";

const channel = "src/features/channels/CreateChannelDialog.nameRule.browser.test.ts";
const emoji = "src/features/emoji/EmojiPickerDialog.fit.browser.test.ts";
const schedule = "src/features/scheduled/ScheduleDialog.browser.test.ts";
const download = "src/features/downloads/DownloadPanel.rowName.browser.test.ts";
const tests = [channel, emoji, schedule, download];
const spaTests = [
  "src/app/accountSwitchDrafts.browser.test.ts",
  "src/app/channelReclickRead.browser.test.ts",
  "src/app/signOutDrafts.browser.test.ts",
  "src/features/auth/ConnectPage.handoff.browser.test.ts",
  "src/features/auth/heldInvite.browser.test.ts",
  "src/features/channels/connectAgentInChannel.browser.test.ts",
  "src/features/chat/ChatShell.headerMenuSlot.browser.test.ts",
  "src/features/getApp/getApp.browser.test.ts",
  "src/features/hostedAgents/agentInvite.browser.test.ts",
  "src/features/hostedAgents/dotsBring.browser.test.ts",
  "src/features/hostedAgents/inviteScope.browser.test.ts",
  "src/features/hostedAgents/museBring.browser.test.ts",
  "src/features/huddles/HuddlePanel.browser.test.ts",
  "src/features/sidebar/WorkspaceRail.multi.browser.test.ts",
  "src/features/sidebar/sidebarOneScroller.browser.test.ts",
];

// 창을 나중에 받는 화면들도 그 창에 닿는다(#8029).
const lazyDialogTests = [
  "src/design/iconButton.browser.test.ts",
  "src/features/channels/ChannelMemberPanel.removeStage.browser.test.ts",
  "src/features/channels/channelMemberPanel.browser.test.ts",
];

function select(...paths: string[]) {
  const log = vi.fn();
  const files = selectBrowserTests(tests, "pull_request", () => paths, log);
  return { files, log };
}

describe("PR 브라우저 시험 선택", () => {
  it("실제 러너가 병합 결과의 첫 부모와 비교해 채널 만들기 시험과 앱 전체를 여는 시험을 고른다", () => {
    // git 응답만 대체하고 실제 목록·그래프를 읽는다. 엔진 확인 단계에서 멈춰 브라우저는 띄우지 않는다.
    const probe = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import child from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      child.execFileSync = (cmd, args) => {
        if (cmd === "git" && args.join(" ") === "rev-parse --verify HEAD^2") return "parent";
        if (cmd === "git" && args.join(" ") === "diff --no-renames --name-only -z HEAD^1 HEAD --") {
          return "docs/with space.md\\0clients/web/src/features/channels/CreateChannelDialog.tsx\\0";
        }
        throw new Error("unexpected command");
      };
      syncBuiltinESMExports();
      await import("./scripts/run-web-engine-nightly.mjs");
    `], {
      encoding: "utf8",
      env: {
        ...process.env, CODEX_SANDBOX: "selector-test", WEB_BROWSER_EVENT: "pull_request",
        WEB_NIGHTLY_ENGINES: "chromium", WEB_NIGHTLY_ONLY: "browser-tests", WEB_NIGHTLY_BROWSER_KIND: "browser",
        WEB_NIGHTLY_SKIP_BROWSER_TESTS: "0",
      },
    });
    expect(probe.status).toBe(1);
    expect(probe.stderr).toContain("CODEX_SANDBOX=selector-test");
    expect(probe.stdout.trim().split("\n")).toEqual(
      [...spaTests, ...lazyDialogTests, channel].sort().map((test) => `[browser] "${test}" ← "src/features/channels/CreateChannelDialog.tsx"`),
    );
  }, 20_000);

  it.each([
    ["huddles/HuddleBar.tsx", spaTests],
    // 화면에 다른 경로로도 닿을 수 있으므로 esbuild가 실제로 여는 파일도 각각 확인한다.
    ["timeline/timelineOlder.harness.tsx", ["src/features/timeline/Timeline.olderRetry.browser.test.ts"]],
    ["updates/railCard.harness.tsx", ["src/features/updates/railCard.browser.test.ts"]],
    ["timeline/Timeline.tsx", ["src/features/timeline/Timeline.olderRetry.browser.test.ts"]],
    ["updates/UpdateButton.tsx", ["src/features/updates/railCard.browser.test.ts"]],
    ["timeline/MessageRow.tsx", [
      "src/features/timeline/quoteCardSurface.browser.test.ts",
      "src/features/timeline/rowSurface.browser.test.ts",
    ]],
    ["timeline/QuoteBlock.tsx", ["src/features/timeline/quoteCardSurface.browser.test.ts"]],
    ["inbox/FeedRow.tsx", ["src/features/timeline/rowSurface.browser.test.ts"]],
    ["inbox/InboxRoute.tsx", ["src/features/hostedAgents/agentInvite.browser.test.ts"]],
    ["chat/Composer.tsx", ["src/design/fieldTextFloor.browser.test.ts"]],
  ] as const)("앱·하네스·소스 읽기 경로로 %s에 닿는 시험을 고른다", (screen, expected) => {
    const source = `src/features/${screen}`;
    const log = vi.fn();
    // 무관한 시험까지 돌리는 전체 폴백으로는 통과할 수 없다.
    const files = selectBrowserTests([...expected, channel], "pull_request", () => [`clients/web/${source}`], log);
    expect(files).toEqual(expected);
    expect(log.mock.calls).toEqual(expected.map((test) => [`[browser] "${test}" ← "${source}"`]));
  }, 20_000);

  it("HTML 진입점 → 별칭 → 상대 경로를 따라 채널 만들기 시험만 고른다", () => {
    const source = "src/features/channels/ChannelNameField.tsx";
    const { files, log } = select(`clients/web/${source}`);
    expect(files).toEqual([channel]);
    expect(log.mock.calls).toEqual([[`[browser] "${channel}" ← "${source}"`]]);
  });

  it("문자열 속 번들과 일반 import 양쪽의 변경을 합친다", () => {
    const { files, log } = select(
      "clients/web/src/features/scheduled/ScheduleDialog.tsx",
      "clients/web/src/features/downloads/DownloadPanel.tsx",
    );
    expect(files).toEqual([schedule, download]);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("다른 화면에 관련 시험이 있어도 연결되지 않은 화면이 섞이면 전체로 돌아간다", () => {
    const missing = "clients/web/src/features/updates/UpdateSection.tsx";
    const { files, log } = select("clients/web/src/features/channels/CreateChannelDialog.tsx", missing);
    expect(files).toEqual(tests);
    expect(log.mock.calls).toEqual([[expect.stringContaining(missing)]]);
  });

  it("한 시험에 연결된 두 화면은 모두 확인하고 단위 시험은 화면에서 제외한다", () => {
    const { files } = select(
      "clients/web/src/features/channels/CreateChannelDialog.tsx",
      "clients/web/src/features/channels/ChannelNameField.tsx",
      "clients/web/src/features/channels/channelVocabulary.test.ts",
      "clients/web/src/features/channels/ChannelRoute.test.tsx",
    );
    expect(files).toEqual([channel]);
  });

  it.each([
    "clients/web/src/design/ui/button.tsx",
    "clients/web/src/design/tokens.css",
    "clients/web/src/testkit/keyboard.browser.ts",
    "clients/web/src/testing/waitForSettle.ts",
    "clients/web/src/features/common/States.tsx",
    "packages/momo-core/src/design/color.ts",
    "clients/web/vite.config.ts",
  ])("공용 경로가 섞이면 전체를 유지한다 — %s", (path) => {
    const { files, log } = select(`clients/web/${emoji}`, path);
    expect(files).toEqual(tests);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(path));
  });

  it("시험만 바뀌면 그 파일만 고른다", () => {
    expect(select(`clients/web/${emoji}`).files).toEqual([emoji]);
  });

  it("이동 전 경로가 섞이면 새 경로에 닿는 시험만 남기지 않는다", () => {
    const { files, log } = select(`clients/web/${emoji}`, "clients/web/src/features/old.tsx");
    expect(files).toEqual(tests);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("이전 경로"));
  });

  it("관련 시험이 없으면 전체로 돌아간다", () => {
    const { files, log } = select("clients/web/src/features/channels/channelVocabulary.test.ts");
    expect(files).toEqual(tests);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("관련 시험 0개"));
  });

  it("변경 목록 조회 실패와 빈 목록은 전체로 돌아간다", () => {
    const log = vi.fn();
    const fail = () => { throw new Error("diff failed"); };
    expect(selectBrowserTests(tests, "pull_request", fail, log)).toEqual(tests);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("diff failed"));
    expect(select().files).toEqual(tests);
  });

  it("일부 시험을 고른 뒤 그래프 읽기에 실패해도 전체로 돌아간다", () => {
    const catalog = [channel, "src/missing.browser.test.ts", emoji];
    const paths = () => ["clients/web/src/features/channels/CreateChannelDialog.tsx"];
    const log = vi.fn();
    expect(selectBrowserTests(catalog, "pull_request", paths, log)).toEqual(catalog);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("선택 오류"));
  });

  it.each(["push", "workflow_dispatch", undefined])("%s에서는 변경 목록을 읽지 않는다", (event) => {
    const changes = vi.fn(() => [`clients/web/${channel}`]);
    expect(selectBrowserTests(tests, event, changes, vi.fn())).toEqual(tests);
    expect(changes).not.toHaveBeenCalled();
  });
});
