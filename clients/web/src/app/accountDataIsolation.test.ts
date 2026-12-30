// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { slotScopedName } from "@momo/core/lib/accountSet";
import { createMemoryDiskBackend } from "@/features/expressions/disk/memory";
import { expressionDiskKey, expressionDiskName } from "@momo/core/features/expressions/diskCache";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

// =============================================================================
// #6368 (마3b · ADR-0227 D5 · I-4 · I-5):
//   1. 두 계정이 서로 다른 초안(채널·스레드·실패 전송·첨부 트레이)을 쓰고 두 번 전환해도
//      다른 계정 초안 노출 0건, 원래 초안 누락 0건 — 두 서버의 데모 workspaceId가 같아도 격리.
//   2. 계정 전환 때 일회성 메모리(대화상자 입력·아바타 승인 미리보기·ADE 서랍·타이핑·작업 로그·
//      실행 진행·깨우기 쿨다운·DM 나가기 확인창·열린 초안 채널·세션 안내·온보딩 불러오기·킥오프 보류·
//      원격 작업 안내)는 비워지고, 계정별 저장값과 캐시는 칸별로 남는다.
//   3. 로그아웃(한 계정·전체 계정) 뒤 폐기할 모든 계정 저장소와 메모리 캐시는 0이 되고,
//      다른 계정 자료와 기기 설정(테마·언어·단축키·사이드바 접힘·보내기 키·이모지 살색·서버 기억)은 남는다.
//   4. 재시작(모듈 리셋 + sessionStorage 초기화 + initSessionStore) 뒤에도 두 계정의 초안·계정 자료와
//      기기 설정이 유지되고, 폐기한 계정의 자료는 재시작 뒤에도 0이다.
//   5. 보안 음성/양성 대조: 계정 삭제 뒤 늦게 도착한 첨부/언펄/아바타/스레드 추적 응답은 캐시에
//      들어오지 않고, 닫힌 칸의 쓰기 문은 해당 칸만 막고 다른 칸의 쓰기는 열어 둔다.
// =============================================================================

const SERVER = "https://oort.example.test";
const LEGACY_SESSION_KEY = "momo.web.session.v1";
const WS1 = "00000000-0000-7000-8000-0000000000a1";
const WS2 = "00000000-0000-7000-8000-0000000000a2";
const CH = "00000000-0000-7000-8000-0000000000c1";
const ROOT = "00000000-0000-7000-8000-0000000000r1";
const AGENT = "00000000-0000-7000-8000-0000000000e1";
const M1 = "00000000-0000-7000-8000-000000000101";
const M2 = "00000000-0000-7000-8000-000000000102";

const DEVICE_KEYS: ReadonlyArray<readonly [string, string]> = [
  ["momo.web.server.v1", SERVER],
  ["momo.theme.v1", "dark"],
  ["momo.locale.v1", "ko"],
  ["momo.web.sidebarCollapsed.v1", "1"],
  ["momo.shortcuts.v1", JSON.stringify({ quickSwitcher: "mod+k" })],
  ["momo.emoji.skinTone.v1", "1f3fb"],
  ["momo.web.recentServers.v1", JSON.stringify([SERVER])],
  ["momo.web.rememberedLogin.v1", JSON.stringify({ server: SERVER, email: "alpha@example.test" })],
  // 이 기기의 온보딩 「본 것」 표지(#6725): 계정을 지워도 남아야 다시 로그인했을 때 온보딩이 서지 않는다.
  ["oort.onboarding.deviceSeen.v1", "1"],
];

function memberOf(id: string, workspaceId: string, handle: string, displayName: string) {
  return { id, workspaceId, kind: "human", displayName, handle };
}

function pendingRow(clientMsgId: string, channelId: string, authorMemberId: string, body: string, createdAtMs = Date.now()): PendingMessage {
  return {
    clientMsgId,
    channelId,
    authorMemberId,
    body,
    createdAtMs,
    sinceSeq: null,
    status: "failed",
  };
}

function seedDeviceSettings(): void {
  for (const [key, value] of DEVICE_KEYS) localStorage.setItem(key, value);
}

function expectDeviceSettingsIntact(): void {
  for (const [key, value] of DEVICE_KEYS) {
    expect(localStorage.getItem(key), `device key ${key}`).toBe(value);
  }
}

function seedFirstSlotSession(ws = WS1, memberId = M1): void {
  localStorage.setItem("momo.web.server.v1", SERVER);
  localStorage.setItem(
    LEGACY_SESSION_KEY,
    JSON.stringify({
      refreshToken: "rt-1",
      realtimeWebSocketUrl: "wss://oort.example.test/ws",
      member: memberOf(memberId, ws, "alpha", "계정 하나"),
    })
  );
}

function stubAuthFetch(secondWs = WS2, secondMemberId = M2) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/login")) {
        return new Response(
          JSON.stringify({
            accessToken: "at-2",
            refreshToken: "rt-2",
            realtimeWebSocketUrl: "wss://oort.example.test/ws",
            member: memberOf(secondMemberId, secondWs, "beta", "계정 둘"),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    })
  );
}

async function bootAppModules() {
  vi.resetModules();
  const session = await import("@/lib/session");
  await import("@/lib/coreHost");
  await import("./accountData");
  const drafts = await import("@/features/chat/draftStore");
  const attachments = await import("@/features/attachments/draftStore");
  const commandUsage = await import("@/app/commandUsageStore");
  const downloads = await import("@/features/downloads/downloadsStore");
  const expressionStore = await import("@/features/expressions/ExpressionStore");
  const expressionDiskGen = await import("@/features/expressions/disk/generation");
  const expressionDiskSignOut = await import("@/features/expressions/disk/signOut");
  const expressionSuggest = await import("@/features/expressions/suggestSetting");
  const askAgent = await import("@/features/quickAsk/askAgentStore");
  const firstMention = await import("@/features/hostedAgents/firstMentionStore");
  const durableSlot = await import("@/features/onboarding/durableSlot");
  const aiDefaults = await import("@/features/settings/aiDefaultsStore");
  const hiddenDefaults = await import("@/features/settings/aiMyAccountsModel");
  const cohosted = await import("@/features/settings/cohostedPrompt");
  const deviceLink = await import("@/features/settings/deviceLinkLive");
  const dmClosure = await import("@/features/sidebar/sidebarDmClosure");
  const dmClosureCache = await import("@/features/sidebar/dmClosureCache");
  const sidebarSection = await import("@/features/sidebar/sidebarSectionPreference");
  const watermark = await import("@/features/reminders/watermark");
  const projectMemory = await import("@/features/projects/projectMemory");
  const notifPref = await import("@/features/notifications/preference");
  const firstAgent = await import("@/features/welcome/firstAgentStore");
  const phoneLink = await import("@/features/welcome/phoneLinkCardStore");
  const startCards = await import("@/features/welcome/startCardsStore");
  const welcomeKickoff = await import("@/features/welcome/welcomeKickoff");
  const agentPanes = await import("@/features/workbench/agent/agentPanes");
  const repoChannel = await import("@/features/workbench/local/share/repoChannelStore");
  const caches = await import("./queryClient");
  const usage = await import("@momo/core/features/settings/usageModel");
  const quota = await import("@momo/core/features/settings/quotaModel");
  return {
    session,
    drafts,
    attachments,
    commandUsage,
    downloads,
    expressionStore,
    expressionDiskGen,
    expressionDiskSignOut,
    expressionSuggest,
    askAgent,
    firstMention,
    durableSlot,
    aiDefaults,
    hiddenDefaults,
    cohosted,
    deviceLink,
    dmClosure,
    dmClosureCache,
    sidebarSection,
    watermark,
    projectMemory,
    notifPref,
    firstAgent,
    phoneLink,
    startCards,
    welcomeKickoff,
    agentPanes,
    repoChannel,
    caches,
    usage,
    quota,
  };
}

async function setupTwoAccounts() {
  seedDeviceSettings();
  seedFirstSlotSession(WS1, M1);
  stubAuthFetch(WS2, M2);
  const mods = await bootAppModules();
  await mods.session.initSessionStore();
  mods.drafts.openDraftsForSignIn(M1, 1);
  const added = await mods.session.addAccount({ email: "beta@example.test", password: "pw", workspace: "team-b" });
  expect(added).toEqual({ kind: "added", slot: 2 });
  mods.drafts.openDraftsForSignIn(M2, 2);
  return mods;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("수용기준 1 — 두 계정 초안·첨부 트레이 격리와 두 번 전환 (#6368)", { timeout: 20_000 }, () => {
  it("두 계정이 채널·스레드·실패 전송·첨부 트레이를 각각 쓰고 두 번 왕복 전환해도 노출 0건·누락 0건이다", async () => {
    const mods = await setupTwoAccounts();
    const { session, drafts, attachments } = mods;
    const now = Date.now();

    // 둘째 계정(slot 2)에서 초안·답글 초안·실패 전송·첨부 트레이 작성
    expect(session.getCurrentSlot()).toBe(2);
    drafts.writeDraft(WS2, CH, "계정2 채널 초안");
    drafts.writeThreadDraft(WS2, ROOT, "계정2 스레드 초안", now, CH);
    drafts.rememberFailedSend(WS2, pendingRow("cm-2", CH, M2, "계정2 못 보낸 글", now), "offline", now);
    attachments.addFiles(attachments.surfaceKey(WS2, CH), { workspaceId: WS2, channelId: CH }, [new File(["b"], "beta.txt", { type: "text/plain" })]);

    // 첫째 계정(slot 1)으로 전환해 같은 채널에 다른 초안 작성
    expect(session.switchAccount(1)).toBe(true);
    drafts.writeDraft(WS1, CH, "계정1 채널 초안");
    drafts.writeThreadDraft(WS1, ROOT, "계정1 스레드 초안", now, CH);
    drafts.rememberFailedSend(WS1, pendingRow("cm-1", CH, M1, "계정1 못 보낸 글", now), "offline", now);
    attachments.addFiles(attachments.surfaceKey(WS1, CH), { workspaceId: WS1, channelId: CH }, [new File(["a"], "alpha.txt", { type: "text/plain" })]);

    // 두 번 왕복 전환 (1 → 2 → 1 → 2 → 1)
    for (let round = 0; round < 2; round++) {
      expect(session.switchAccount(2)).toBe(true);
      // 양성 대조: 계정 2의 원래 초안 누락 0건
      expect(drafts.readDraft(WS2, CH)).toBe("계정2 채널 초안");
      expect(drafts.readThreadDraft(WS2, ROOT, now)).toBe("계정2 스레드 초안");
      expect(drafts.readFailedSends(WS2, CH, M2, now).map((f) => f.row.body)).toEqual(["계정2 못 보낸 글"]);
      expect(attachments.readSurface(attachments.surfaceKey(WS2, CH)).drafts.map((d) => d.name)).toEqual(["beta.txt"]);
      // 음성 대조: 계정 2에서 계정 1의 워크스페이스/채널 초안 노출 0건
      expect(drafts.readDraft(WS1, CH)).toBe("");
      expect(drafts.readThreadDraft(WS1, ROOT, now)).toBe("");
      expect(drafts.readFailedSends(WS1, CH, M1, now)).toEqual([]);
      expect(attachments.readSurface(attachments.surfaceKey(WS1, CH)).drafts).toEqual([]);

      expect(session.switchAccount(1)).toBe(true);
      // 양성 대조: 계정 1의 원래 초안 누락 0건
      expect(drafts.readDraft(WS1, CH)).toBe("계정1 채널 초안");
      expect(drafts.readThreadDraft(WS1, ROOT, now)).toBe("계정1 스레드 초안");
      expect(drafts.readFailedSends(WS1, CH, M1, now).map((f) => f.row.body)).toEqual(["계정1 못 보낸 글"]);
      expect(attachments.readSurface(attachments.surfaceKey(WS1, CH)).drafts.map((d) => d.name)).toEqual(["alpha.txt"]);
      // 음성 대조: 계정 1에서 계정 2의 초안 노출 0건
      expect(drafts.readDraft(WS2, CH)).toBe("");
      expect(drafts.readThreadDraft(WS2, ROOT, now)).toBe("");
      expect(drafts.readFailedSends(WS2, CH, M2, now)).toEqual([]);
      expect(attachments.readSurface(attachments.surfaceKey(WS2, CH)).drafts).toEqual([]);
    }
  });

  it("서로 다른 두 칸이 동일한 workspaceId·channelId를 써도 초안과 첨부 트레이가 서로 겹치지 않는다", async () => {
    const mods = await setupTwoAccounts();
    const { session, drafts, attachments } = mods;
    const SAME_WS = WS1;
    const now = Date.now();

    // 둘째 칸에 SAME_WS + CH 초안 기록
    drafts.writeDraft(SAME_WS, CH, "칸2의 같은 채널 글");
    drafts.writeThreadDraft(SAME_WS, ROOT, "칸2의 같은 스레드 글", now, CH);
    drafts.rememberFailedSend(SAME_WS, pendingRow("same-2", CH, M2, "칸2 실패", now), "offline", now);
    attachments.addFiles(attachments.surfaceKey(SAME_WS, CH), { workspaceId: SAME_WS, channelId: CH }, [new File(["2"], "two.txt", { type: "text/plain" })]);

    // 첫째 칸에 SAME_WS + CH 초안 기록
    session.switchAccount(1);
    drafts.writeDraft(SAME_WS, CH, "칸1의 같은 채널 글");
    drafts.writeThreadDraft(SAME_WS, ROOT, "칸1의 같은 스레드 글", now, CH);
    drafts.rememberFailedSend(SAME_WS, pendingRow("same-1", CH, M1, "칸1 실패", now), "offline", now);
    attachments.addFiles(attachments.surfaceKey(SAME_WS, CH), { workspaceId: SAME_WS, channelId: CH }, [new File(["1"], "one.txt", { type: "text/plain" })]);

    // 두 번 전환하며 동일 ID 충돌 0건 검증
    for (let i = 0; i < 2; i++) {
      session.switchAccount(2);
      expect(drafts.readDraft(SAME_WS, CH)).toBe("칸2의 같은 채널 글");
      expect(drafts.readThreadDraft(SAME_WS, ROOT, now)).toBe("칸2의 같은 스레드 글");
      expect(drafts.readFailedSends(SAME_WS, CH, M2, now).map((item) => item.row.body)).toEqual(["칸2 실패"]);
      expect(attachments.readSurface(attachments.surfaceKey(SAME_WS, CH)).drafts.map((d) => d.name)).toEqual(["two.txt"]);

      session.switchAccount(1);
      expect(drafts.readDraft(SAME_WS, CH)).toBe("칸1의 같은 채널 글");
      expect(drafts.readThreadDraft(SAME_WS, ROOT, now)).toBe("칸1의 같은 스레드 글");
      expect(drafts.readFailedSends(SAME_WS, CH, M1, now).map((item) => item.row.body)).toEqual(["칸1 실패"]);
      expect(attachments.readSurface(attachments.surfaceKey(SAME_WS, CH)).drafts.map((d) => d.name)).toEqual(["one.txt"]);
    }
  });
});

describe("수용기준 2 — 로그아웃·재시작 뒤 폐기할 계정 자료와 남길 기기 설정 (#6368)", { timeout: 20_000 }, () => {
  it("계정 2만 로그아웃하면 계정 2의 모든 계정 저장소와 표현 디스크가 0이 되고, 계정 1과 기기 설정은 그대로 남는다", async () => {
    const mods = await setupTwoAccounts();
    const {
      session,
      drafts,
      attachments,
      commandUsage,
      downloads,
      expressionStore,
      expressionDiskGen,
      expressionDiskSignOut,
      expressionSuggest,
      askAgent,
      firstMention,
      durableSlot,
      aiDefaults,
      hiddenDefaults,
      cohosted,
      deviceLink,
      dmClosure,
      dmClosureCache,
      sidebarSection,
      watermark,
      projectMemory,
      notifPref,
      firstAgent,
      phoneLink,
      startCards,
      welcomeKickoff,
      agentPanes,
      repoChannel,
      caches,
      usage,
      quota,
    } = mods;
    const now = Date.now();

    // 계정 2(slot 2)의 모든 계정 저장소 채우기
    expect(session.getCurrentSlot()).toBe(2);
    drafts.writeDraft(WS2, CH, "계정2 초안");
    drafts.writeThreadDraft(WS2, ROOT, "계정2 스레드", now, CH);
    drafts.rememberFailedSend(WS2, pendingRow("f-2", CH, M2, "계정2 실패", now), "offline", now);
    attachments.addFiles(attachments.surfaceKey(WS2, CH), { workspaceId: WS2, channelId: CH }, [new File(["2"], "s2.txt", { type: "text/plain" })]);
    commandUsage.writeCommandUsage({ recent: ["open-settings"], counts: { "open-settings": 5 } });
    localStorage.setItem(downloads.downloadStorageKey(2), JSON.stringify([{ id: "d2", name: "b.pdf" }]));
    localStorage.setItem(expressionStore.expressionUsageKey(WS2, M2, 2), JSON.stringify({ e1: 3 }));
    localStorage.setItem(expressionStore.expressionFavoritesKey(WS2, M2, 2), JSON.stringify(["e1"]));
    const gen2Before = expressionDiskGen.ensureSessionGeneration(2);
    expressionSuggest.writeExpressionSuggestOn(WS2, M2, false);
    localStorage.setItem(askAgent.askAgentKey(WS2, M2), AGENT);
    firstMention.writeFirstMentionRecord(WS2, CH, AGENT, "complete");
    durableSlot.writeDurable("momo.web.ownerOnboarding.v1", "stage-2", now);
    aiDefaults.writeAiDefaults({ appCommand: { kind: "teamKey" } });
    hiddenDefaults.writeHiddenDefaults(["claude"]);
    const cohostedKey2 = cohosted.cohostedPromptKey({ memberId: M2, workspaceId: WS2, endpointLabel: "ep-2" }, 2);
    cohosted.markCohostedPromptShown(cohostedKey2);
    deviceLink.writeDeviceLinkLive({ id: "link-2", expiresAt: now + 60_000 });
    dmClosure.closeDmOnDevice(WS2, CH, 9);
    dmClosureCache.writeDmClosureCache(WS2, { [CH]: [null, 1, 1, 0, null] });
    dmClosureCache.dmMigrationStorage(2)?.setItem("momo.web.dm-closure-migrated.v1", JSON.stringify([WS2]));
    sidebarSection.setSidebarSectionCollapsed("channels", true);
    watermark.writeReminderWatermark(WS2, 200);
    projectMemory.writeProjectHint(WS2, true);
    projectMemory.writeProjectLook("p2", { quick: "doing" });
    projectMemory.writeAttachMarks({ "c-2": { used: true } });
    notifPref.setDesktopNotificationKind("mention", false);
    firstAgent.markFirstAgentPending(WS2);
    firstAgent.writeFirstAgentMarker(WS2, "done");
    phoneLink.dismissPhoneLinkCard(WS2);
    startCards.markStartCardsPending(WS2);
    startCards.markStartCard(WS2, "invite", "done");
    welcomeKickoff.writeShownMarker(WS2, M2);
    agentPanes.agentPaneStore().bind("pane-2", "session-2");
    repoChannel.rememberChannelFor(WS2, "repo-2", CH);
    const cache2 = caches.currentQueryClient();
    cache2.setQueryData(["probe"], "slot2");
    usage.rememberUsage(slotScopedName(WS2, 2), { period: "30d", bucket: "day" }, {} as never, 100);
    quota.rememberQuota(slotScopedName(WS2, 2), {} as never, 100);

    // 계정 1(slot 1)의 모든 계정 저장소 채우기
    expect(session.switchAccount(1)).toBe(true);
    drafts.writeDraft(WS1, CH, "계정1 초안");
    drafts.writeThreadDraft(WS1, ROOT, "계정1 스레드", now, CH);
    drafts.rememberFailedSend(WS1, pendingRow("f-1", CH, M1, "계정1 실패", now), "offline", now);
    attachments.addFiles(attachments.surfaceKey(WS1, CH), { workspaceId: WS1, channelId: CH }, [new File(["1"], "s1.txt", { type: "text/plain" })]);
    commandUsage.writeCommandUsage({ recent: ["open-settings"], counts: { "open-settings": 2 } });
    localStorage.setItem(downloads.downloadStorageKey(1), JSON.stringify([{ id: "d1", name: "a.pdf" }]));
    localStorage.setItem(expressionStore.expressionUsageKey(WS1, M1, 1), JSON.stringify({ e1: 7 }));
    localStorage.setItem(expressionStore.expressionFavoritesKey(WS1, M1, 1), JSON.stringify(["e9"]));
    const gen1Before = expressionDiskGen.ensureSessionGeneration(1);
    expressionSuggest.writeExpressionSuggestOn(WS1, M1, false);
    localStorage.setItem(askAgent.askAgentKey(WS1, M1), AGENT);
    firstMention.writeFirstMentionRecord(WS1, CH, AGENT, "complete");
    durableSlot.writeDurable("momo.web.ownerOnboarding.v1", "stage-1", now);
    aiDefaults.writeAiDefaults({ appCommand: { kind: "teamKey" } });
    hiddenDefaults.writeHiddenDefaults(["codex"]);
    const cohostedKey1 = cohosted.cohostedPromptKey({ memberId: M1, workspaceId: WS1, endpointLabel: "ep-1" }, 1);
    cohosted.markCohostedPromptShown(cohostedKey1);
    deviceLink.writeDeviceLinkLive({ id: "link-1", expiresAt: now + 60_000 });
    dmClosure.closeDmOnDevice(WS1, CH, 4);
    dmClosureCache.writeDmClosureCache(WS1, { [CH]: [null, 2, 2, 0, null] });
    dmClosureCache.dmMigrationStorage(1)?.setItem("momo.web.dm-closure-migrated.v1", JSON.stringify([WS1]));
    sidebarSection.setSidebarSectionCollapsed("dms", true);
    watermark.writeReminderWatermark(WS1, 100);
    projectMemory.writeProjectHint(WS1, true);
    projectMemory.writeProjectLook("p1", { quick: "blocked" });
    projectMemory.writeAttachMarks({ "c-1": { used: true, since: 1, before: ["c-0"] } });
    notifPref.setDesktopNotificationKind("thread-reply", false);
    firstAgent.markFirstAgentPending(WS1);
    firstAgent.writeFirstAgentMarker(WS1, "done");
    phoneLink.dismissPhoneLinkCard(WS1);
    startCards.markStartCardsPending(WS1);
    startCards.markStartCard(WS1, "ai", "dismissed");
    welcomeKickoff.writeShownMarker(WS1, M1);
    agentPanes.agentPaneStore().bind("pane-1", "session-1");
    repoChannel.rememberChannelFor(WS1, "repo-1", CH);
    const cache1 = caches.currentQueryClient();
    cache1.setQueryData(["probe"], "slot1");
    usage.rememberUsage(slotScopedName(WS1, 1), { period: "30d", bucket: "day" }, {} as never, 100);
    quota.rememberQuota(slotScopedName(WS1, 1), {} as never, 100);

    // 표현 디스크(메모리 백엔드): 계정 2 삭제가 계정 2의 DB만 지우고 계정 1의 DB는 남긴다
    const diskBackend = createMemoryDiskBackend();
    const lineage = expressionDiskKey("00000000-0000-4000-8000-000000000011", "large", "a".repeat(64));
    const slot1Disk = slotScopedName(expressionDiskName(WS1, M1)!, 1);
    const slot2Disk = slotScopedName(expressionDiskName(WS2, M2)!, 2);
    diskBackend.plant(slot1Disk, lineage, { bytes: new ArrayBuffer(8), mime: "image/png" });
    diskBackend.plant(slot2Disk, lineage, { bytes: new ArrayBuffer(8), mime: "image/png" });
    await expressionDiskSignOut.forgetExpressionDiskForSlot(2, WS2, M2, diskBackend);
    expect(diskBackend.names()).toEqual([slot1Disk]);

    // 계정 2만 로그아웃!
    await session.forgetAccount(2);

    // 음성 대조: 계정 2의 모든 저장소·메모리·세대가 0 / 갱신됨
    expect(localStorage.getItem(drafts.draftKey(WS2, CH, 2))).toBeNull();
    expect(localStorage.getItem(drafts.threadDraftKey(WS2, ROOT, 2))).toBeNull();
    expect(drafts.readFailedSends(WS2, CH, M2, now, 2)).toEqual([]);
    expect(attachments.readSurface(attachments.surfaceKey(WS2, CH, undefined, 2)).drafts).toEqual([]);
    expect(localStorage.getItem(commandUsage.commandUsageKey(2))).toBeNull();
    expect(localStorage.getItem(downloads.downloadStorageKey(2))).toBeNull();
    expect(localStorage.getItem(expressionStore.expressionUsageKey(WS2, M2, 2))).toBeNull();
    expect(localStorage.getItem(expressionStore.expressionFavoritesKey(WS2, M2, 2))).toBeNull();
    expect(expressionDiskGen.readSessionGeneration(2)).not.toBe(gen2Before);
    expect(expressionSuggest.readExpressionSuggestOn(WS2, M2, 2)).toBe(true); // 기본값으로 복귀(저장 키 0건)
    expect(localStorage.getItem(askAgent.askAgentKey(WS2, M2, 2))).toBeNull();
    expect(firstMention.readFirstMentionRecord(WS2, CH, AGENT, 2)).toBeNull();
    expect(Object.keys(localStorage).filter((k) => k.includes(`momo.web.ownerOnboarding.v1.slot2`))).toEqual([]);
    expect(localStorage.getItem("oort.aiDefaults.v1.slot2")).toBeNull();
    expect(localStorage.getItem(hiddenDefaults.hiddenDefaultsKey(2))).toBeNull();
    expect(cohosted.wasCohostedPromptShown(cohostedKey2)).toBe(false);
    expect(sessionStorage.getItem(deviceLink.deviceLinkLiveKey(2))).toBeNull();
    expect(localStorage.getItem(`${dmClosure.SIDEBAR_CLOSED_DMS_STORAGE_KEY}.slot2`)).toBeNull();
    expect(localStorage.getItem(dmClosureCache.dmClosureCacheKey(2))).toBeNull();
    expect(localStorage.getItem(dmClosureCache.dmClosureMigratedKey(2))).toBeNull();
    expect(localStorage.getItem(sidebarSection.sidebarSectionPreferenceKey(2))).toBeNull();
    expect(localStorage.getItem(watermark.reminderWatermarkKey(2))).toBeNull();
    expect(localStorage.getItem(projectMemory.projectHintKey(WS2, 2))).toBeNull();
    expect(localStorage.getItem(projectMemory.projectLooksKey(2))).toBeNull();
    expect(localStorage.getItem(projectMemory.attachMarksKey(2))).toBeNull();
    expect(localStorage.getItem(notifPref.desktopNotificationStorageKey(2))).toBeNull();
    expect(localStorage.getItem(firstAgent.firstAgentMarkerKey(WS2, 2))).toBeNull();
    expect(sessionStorage.getItem(slotScopedName("momo.web.firstAgentPending.v1", 2))).toBeNull();
    expect(localStorage.getItem(phoneLink.phoneLinkCardKey(WS2, 2))).toBeNull();
    expect(localStorage.getItem(startCards.startCardsKey(WS2, 2))).toBeNull();
    expect(localStorage.getItem(welcomeKickoff.welcomeShownKey(WS2, M2, 2))).toBeNull();
    expect(localStorage.getItem(agentPanes.agentPaneStorageKey(2))).toBeNull();
    expect(cache2.getQueryData(["probe"])).toBeUndefined();
    expect(usage.recallUsage(slotScopedName(WS2, 2), { period: "30d", bucket: "day" })).toBeNull();
    expect(quota.recallQuota(slotScopedName(WS2, 2))).toBeNull();

    // 양성 대조: 계정 1의 모든 저장소·메모리·세대가 그대로 남는다
    expect(drafts.readDraft(WS1, CH)).toBe("계정1 초안");
    expect(drafts.readThreadDraft(WS1, ROOT, now)).toBe("계정1 스레드");
    expect(drafts.readFailedSends(WS1, CH, M1, now).map((f) => f.row.body)).toEqual(["계정1 실패"]);
    expect(attachments.readSurface(attachments.surfaceKey(WS1, CH)).drafts.map((d) => d.name)).toEqual(["s1.txt"]);
    expect(commandUsage.readCommandUsage()).toEqual({ recent: ["open-settings"], counts: { "open-settings": 2 } });
    expect(localStorage.getItem(downloads.downloadStorageKey(1))).not.toBeNull();
    expect(localStorage.getItem(expressionStore.expressionUsageKey(WS1, M1, 1))).not.toBeNull();
    expect(localStorage.getItem(expressionStore.expressionFavoritesKey(WS1, M1, 1))).not.toBeNull();
    expect(expressionDiskGen.readSessionGeneration(1)).toBe(gen1Before);
    expect(expressionSuggest.readExpressionSuggestOn(WS1, M1)).toBe(false);
    expect(localStorage.getItem(askAgent.askAgentKey(WS1, M1, 1))).toBe(AGENT);
    expect(firstMention.readFirstMentionRecord(WS1, CH, AGENT)).toBe("complete");
    expect(durableSlot.readDurable("momo.web.ownerOnboarding.v1", now)).toBe("stage-1");
    expect(Object.keys(aiDefaults.readAiDefaults())).not.toHaveLength(0);
    expect(hiddenDefaults.readHiddenDefaults()).toEqual(["codex"]);
    expect(cohosted.wasCohostedPromptShown(cohostedKey1)).toBe(true);
    expect(deviceLink.readDeviceLinkLive()?.id).toBe("link-1");
    expect(dmClosure.closedDmsFor(WS1)).toEqual({ [CH]: 4 });
    expect(dmClosureCache.readDmClosureCache(WS1)).not.toBeNull();
    expect(sidebarSection.sidebarSectionsCollapsed().dms).toBe(true);
    expect(watermark.readReminderWatermark(WS1)).toBe(100);
    expect(projectMemory.readProjectHint(WS1)).toBe(true);
    expect(projectMemory.readProjectLook("p1")).toEqual({ quick: "blocked" });
    expect(projectMemory.readAttachMarks()).toEqual({ "c-1": { used: true, since: 1, before: ["c-0"] } });
    expect(notifPref.desktopNotificationKinds()["thread-reply"]).toBe(false);
    expect(firstAgent.readFirstAgentMarker(WS1)).toBe("done");
    expect(phoneLink.readPhoneLinkCard(WS1)).toBe("dismissed");
    expect(startCards.readStartCards(WS1)).toEqual({ ai: "dismissed" });
    expect(welcomeKickoff.readShownMarker(WS1, M1)).toBe(true);
    expect(agentPanes.agentPaneStore().get()["pane-1"]).toBe("session-1");
    expect(repoChannel.lastChannelFor(WS1, "repo-1")).toBe(CH);
    expect(cache1.getQueryData(["probe"])).toBe("slot1");
    expect(usage.recallUsage(slotScopedName(WS1, 1), { period: "30d", bucket: "day" })).not.toBeNull();
    expect(quota.recallQuota(slotScopedName(WS1, 1))).not.toBeNull();

    // 기기 설정 보존
    expectDeviceSettingsIntact();

    // 전체 로그아웃: 계정 1의 계정 자료도 모두 0, 기기 설정은 여전히 보존!
    await session.forgetAllAccounts();
    expect(localStorage.getItem(drafts.draftKey(WS1, CH, 1))).toBeNull();
    expect(localStorage.getItem(commandUsage.commandUsageKey(1))).toBeNull();
    expect(localStorage.getItem(downloads.downloadStorageKey(1))).toBeNull();
    expect(localStorage.getItem(sidebarSection.sidebarSectionPreferenceKey(1))).toBeNull();
    expect(localStorage.getItem(notifPref.desktopNotificationStorageKey(1))).toBeNull();
    expect(localStorage.getItem(agentPanes.agentPaneStorageKey(1))).toBeNull();
    expect(localStorage.getItem(askAgent.askAgentKey(WS1, M1, 1))).toBeNull();
    expect(localStorage.getItem("oort.aiDefaults.v1")).toBeNull();
    expect(localStorage.getItem(hiddenDefaults.hiddenDefaultsKey(1))).toBeNull();
    expect(sessionStorage.getItem(deviceLink.deviceLinkLiveKey(1))).toBeNull();
    expectDeviceSettingsIntact();
  });

  it("재시작(모듈 리셋 + sessionStorage 초기화) 뒤에도 두 계정의 초안·설정이 각각 돌아오고, 로그아웃한 계정은 재시작 뒤에도 0이다", async () => {
    const first = await setupTwoAccounts();
    // 계정 2에 기록
    first.drafts.writeDraft(WS2, CH, "재시작 뒤 남을 계정2 초안");
    first.sidebarSection.setSidebarSectionCollapsed("channels", true);
    first.notifPref.setDesktopNotificationKind("mention", false);
    first.commandUsage.writeCommandUsage({ recent: ["cmd-2"], counts: { "cmd-2": 9 } });
    // 계정 1에 기록
    first.session.switchAccount(1);
    first.drafts.writeDraft(WS1, CH, "재시작 뒤 남을 계정1 초안");
    first.sidebarSection.setSidebarSectionCollapsed("dms", true);
    first.notifPref.setDesktopNotificationKind("thread-reply", false);
    first.commandUsage.writeCommandUsage({ recent: ["cmd-1"], counts: { "cmd-1": 4 } });

    // 콜드 재시작 1회: sessionStorage 비우고 모듈을 모두 다시 올린다
    sessionStorage.clear();
    stubAuthFetch(WS2, M2);
    const restarted = await bootAppModules();
    await restarted.session.initSessionStore();

    // 재시작 뒤 lastSlot(1) 복원 + 계정 1 자료 유지 / 계정 2 자료 비노출
    expect(restarted.session.getCurrentSlot()).toBe(1);
    expect(restarted.drafts.readDraft(WS1, CH)).toBe("재시작 뒤 남을 계정1 초안");
    expect(restarted.drafts.readDraft(WS2, CH)).toBe("");
    expect(restarted.sidebarSection.sidebarSectionsCollapsed().dms).toBe(true);
    expect(restarted.sidebarSection.sidebarSectionsCollapsed().channels).toBe(false);
    expect(restarted.notifPref.desktopNotificationKinds()["thread-reply"]).toBe(false);
    expect(restarted.notifPref.desktopNotificationKinds().mention).toBe(true);
    expect(restarted.commandUsage.readCommandUsage()).toEqual({ recent: ["cmd-1"], counts: { "cmd-1": 4 } });
    expectDeviceSettingsIntact();

    // 재시작 뒤 계정 2로 전환: 계정 2 자료 유지 / 계정 1 자료 비노출
    expect(restarted.session.switchAccount(2)).toBe(true);
    expect(restarted.drafts.readDraft(WS2, CH)).toBe("재시작 뒤 남을 계정2 초안");
    expect(restarted.drafts.readDraft(WS1, CH)).toBe("");
    expect(restarted.sidebarSection.sidebarSectionsCollapsed().channels).toBe(true);
    expect(restarted.sidebarSection.sidebarSectionsCollapsed().dms).toBe(false);
    expect(restarted.notifPref.desktopNotificationKinds().mention).toBe(false);
    expect(restarted.notifPref.desktopNotificationKinds()["thread-reply"]).toBe(true);
    expect(restarted.commandUsage.readCommandUsage()).toEqual({ recent: ["cmd-2"], counts: { "cmd-2": 9 } });

    // 계정 1로 돌아와 계정 2를 로그아웃한 뒤 다시 콜드 재시작
    restarted.session.switchAccount(1);
    await restarted.session.forgetAccount(2);
    sessionStorage.clear();
    stubAuthFetch(WS2, M2);
    const afterSignOutRestart = await bootAppModules();
    await afterSignOutRestart.session.initSessionStore();

    expect(afterSignOutRestart.session.getAccountLedger()?.rows.map((r) => r.slot)).toEqual([1]);
    expect(afterSignOutRestart.drafts.readDraft(WS1, CH)).toBe("재시작 뒤 남을 계정1 초안");
    expect(localStorage.getItem(afterSignOutRestart.drafts.draftKey(WS2, CH, 2))).toBeNull();
    expect(localStorage.getItem(afterSignOutRestart.commandUsage.commandUsageKey(2))).toBeNull();
    expectDeviceSettingsIntact();
  });
});

describe("전환 때 비울 일회성 메모리와 계정별 유지 자료 구별 (#6368)", { timeout: 20_000 }, () => {
  it("계정을 바꾸면 일회성 탭 메모리는 전부 비워지고, 각 계정의 초안·저장은 그대로 남는다", async () => {
    const mods = await setupTwoAccounts();
    const { session, drafts } = mods;
    const adeDrawer = await import("@/features/ade/adeDrawerStore");
    const typing = await import("@/features/chat/typingStore");
    const workLog = await import("@/features/agents/workLogStore");
    const wakeCooldown = await import("@/features/agents/wakeCooldownStore");
    const dmLeave = await import("@/features/sidebar/dmLeaveStore");
    const sessionNotice = await import("@/lib/sessionNotice");
    const firstRunGate = await import("@/features/welcome/firstRunGate");
    const remoteWork = await import("@/features/settings/remoteWorkStore");
    const now = Date.now();

    session.switchAccount(1);
    drafts.writeDraft(WS1, CH, "계정1 유지 초안");

    // 일회성 메모리 채우기
    adeDrawer.openAdeDrawer();
    typing.recordTyping(
      { type: "ephemeral.typing", v: 1, ts: now, payload: { workspace_id: WS1, channel_id: CH, member_id: M1, expires_at: now + 10_000 } },
      now
    );
    workLog.openWorkPanel({ channelId: CH, runId: "run-1", memberId: AGENT, origin: "activity" });
    wakeCooldown.setWakeCooldown("conn-1", now + 60_000);
    dmLeave.requestDmLeave({
      workspaceId: WS1,
      channelId: CH,
      name: "상대",
      via: "row",
      opener: null,
      observedSeq: 1,
      rootIds: [],
    });
    sessionNotice.markSessionExpiredNotice();
    firstRunGate.holdKickoffForFreshSignup();
    const holdChannel = drafts.holdOpenDraftChannel(WS1, CH, 1);

    // 원격 작업 진행 중에 전환되면 로그인 약속을 닫고 새 칸에 AI 기본값을 쓰지 않는다
    let settleRemoteLogin!: (ok: boolean) => void;
    const pendingRemote = remoteWork.chooseRemoteWorkAccount(
      { kind: "profile", harness: "claude", label: "work" },
      {
        set: async () => ({ ok: true, reset: false }),
        prepare: async () => ({ ok: true }),
        status: async () => ({ id: "claude", installed: true, auth: "needs_login" }),
        signIn: () =>
          new Promise<boolean>((resolve) => {
            settleRemoteLogin = resolve;
          }),
      }
    );
    await vi.waitFor(() => expect(settleRemoteLogin).toBeDefined());

    expect(adeDrawer.adeDrawerSnapshot()).toBe(true);
    expect(typing.typingSnapshot()).not.toEqual([]);
    expect(workLog.workPanelSnapshot()).not.toBeNull();
    expect(wakeCooldown.wakeCooldownUntil("conn-1")).toBeDefined();
    expect(dmLeave.isDmLeaveListHeld()).toBe(true);
    expect(sessionNotice.getSessionExpiredNotice()).toBe(true);
    expect(drafts.openDraftChannelId(WS1, 1)).toBe(CH);

    // 계정 2로 전환!
    expect(session.switchAccount(2)).toBe(true);
    settleRemoteLogin(true);
    await pendingRemote;

    // 음성 대조: 모든 일회성 메모리가 비워지고, 원격 작업 결과가 계정 2의 AI 기본값에 쓰이지 않음
    expect(adeDrawer.adeDrawerSnapshot()).toBe(false);
    expect(typing.typingSnapshot()).toEqual([]);
    expect(workLog.workPanelSnapshot()).toBeNull();
    expect(wakeCooldown.wakeCooldownUntil("conn-1")).toBeUndefined();
    expect(dmLeave.isDmLeaveListHeld()).toBe(false);
    expect(sessionNotice.getSessionExpiredNotice()).toBe(false);
    expect(drafts.openDraftChannelId(WS1, 1)).toBeNull();
    expect(firstRunGate.peekKickoffSettled()).toBe(true);
    expect(localStorage.getItem("oort.aiDefaults.v1.slot2")).toBeNull();
    holdChannel();

    // 양성 대조: 계정 1로 돌아가면 계정 1의 초안은 유지됨
    expect(session.switchAccount(1)).toBe(true);
    expect(drafts.readDraft(WS1, CH)).toBe("계정1 유지 초안");
  });
});

describe("보안 경계 — 음성 대조(차단)와 양성 대조(허용) (#6368)", { timeout: 20_000 }, () => {
  it("진행 중인 첨부 미리보기·링크 이미지·아바타·스레드 추적 요청이 계정 삭제 뒤에 도착해도 캐시를 채우지 않는다", async () => {
    const mods = await setupTwoAccounts();
    const { session, caches } = mods;
    const content = await import("@/features/attachments/content");
    const unfurl = await import("@/features/timeline/useUnfurlImage");
    const avatarStore = await import("@/features/sidebar/avatarImageStore");
    const settled = await import("@/features/timeline/settledApprovals");
    const threadFollow = await import("@/features/notifications/threadFollowStore");

    // 1) settledApprovals: 계정별 격리 + 삭제 시 해당 칸만 0 + 계정 열쇠 인자 필수(#6422)
    expect(session.getCurrentSlot()).toBe(2);
    settled.rememberSettledApproval("appr-shared", { status: "approved" }, caches.currentAccountKey());
    expect(settled.settledApprovalFor("appr-shared")?.status).toBe("approved");
    session.switchAccount(1);
    expect(settled.settledApprovalFor("appr-shared")).toBeNull(); // 음성 대조
    settled.rememberSettledApproval("appr-shared", { status: "rejected" }, caches.currentAccountKey());
    expect(settled.settledApprovalFor("appr-shared")?.status).toBe("rejected");
    const missingKeyTypeCheck = () => {
      // @ts-expect-error 계정 열쇠 인자를 빠뜨리면 타입 검사에서 막혀야 한다 (#6422).
      settled.rememberSettledApproval("appr-missing-key", { status: "approved" });
    };
    expect(typeof missingKeyTypeCheck).toBe("function");
    await session.forgetAccount(2);
    expect(settled.settledApprovalFor("appr-shared")?.status).toBe("rejected"); // 양성 대조

    // 2) threadFollowStore + attachment preview + unfurl image: 삭제 뒤 늦은 응답 차단
    stubAuthFetch(WS2, M2);
    const addedAgain = await session.addAccount({ email: "beta@example.test", password: "pw", workspace: "team-b" });
    expect(addedAgain).toEqual({ kind: "added", slot: 2 });
    let releaseReplies: ((res: Response) => void) | null = null;
    let releaseAttach: ((res: Response) => void) | null = null;
    let releaseUnfurl: ((res: Response) => void) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/v1/auth/refresh")) {
          return Promise.resolve(
            new Response(JSON.stringify({ accessToken: "at-1", refreshToken: "rt-1" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        if (url.includes("/replies")) return new Promise<Response>((r) => (releaseReplies = r));
        if (url.includes("/attachments/att-late/content")) return new Promise<Response>((r) => (releaseAttach = r));
        if (url.includes("/unfurls/u-late/image")) return new Promise<Response>((r) => (releaseUnfurl = r));
        if (url.includes("/attachments/att-ok/content")) {
          return Promise.resolve(new Response(new Blob(["ok-img"], { type: "image/png" }), { status: 200 }));
        }
        return Promise.resolve(new Response("{}", { status: 200 }));
      })
    );

    const pendingFollow = threadFollow.resolveFollowing(WS2, CH, ROOT);
    const host = document.createElement("div");
    document.body.append(host);
    const root: Root = createRoot(host);
    const observedAttach: string[] = [];
    const observedUnfurl: string[] = [];
    function LatePreviewProbe({ attId, unfurlUrl }: { attId: string; unfurlUrl: string }) {
      const a = content.useAttachmentPreview(WS2, CH, attId, true);
      const u = unfurl.useUnfurlImage(unfurlUrl);
      observedAttach.push(a.status);
      observedUnfurl.push(u.kind);
      return null;
    }
    const unfurlPath = `/v1/workspaces/${WS2}/unfurls/u-late/image`;
    await act(async () => {
      root.render(createElement(LatePreviewProbe, { attId: "att-late", unfurlUrl: unfurlPath }));
    });
    expect(releaseAttach).not.toBeNull();
    expect(releaseUnfurl).not.toBeNull();

    // 요청이 날아가는 도중에 계정 1로 전환하고 계정 2 삭제!
    session.switchAccount(1);
    await session.forgetAccount(2);
    releaseReplies!(new Response(JSON.stringify({ messages: [], following: true }), { status: 200 }));
    releaseAttach!(new Response(new Blob(["late-secret"], { type: "image/png" }), { status: 200 }));
    releaseUnfurl!(new Response(new Blob(["late-unfurl"], { type: "image/png" }), { status: 200 }));
    await pendingFollow;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    // 음성 대조: 삭제된 계정 2의 늦은 응답이 스레드 추적·미리보기 캐시에 남지 않음
    expect(threadFollow.followingKnown(WS2, ROOT)).toBeUndefined();
    expect(observedAttach.includes("ready")).toBe(false);
    expect(observedUnfurl.includes("ready")).toBe(false);

    // 양성 대조: 계정 1에서는 스레드 추적과 첨부 미리보기가 정상 캐시됨
    threadFollow.noteFollowing(WS1, ROOT, true);
    expect(threadFollow.followingKnown(WS1, ROOT)).toBe(true);
    await act(async () => {
      root.render(createElement(LatePreviewProbe, { attId: "att-ok", unfurlUrl: unfurlPath }));
    });
    await vi.waitFor(() => expect(observedAttach.at(-1)).toBe("ready"));

    // 3) avatarImageStore: 같은 avatarUrl이라도 계정별 격리 + 삭제 뒤 늦은 응답 차단
    stubAuthFetch(WS2, M2);
    await session.addAccount({ email: "beta@example.test", password: "pw", workspace: "team-b" });
    let resolveAvatar2: ((blob: Blob) => void) | null = null;
    const avatarHook = avatarStore.createAvatarImageHook(
      () =>
        new Promise<Blob>((resolve) => {
          resolveAvatar2 = resolve;
        })
    );
    const pngBlob = new Blob(["avatar-bytes"], { type: "image/png" });
    await avatarHook.prime("/avatars/same.png", pngBlob);
    const observedAvatar: Array<string | null> = [];
    function AvatarProbe({ url }: { url: string }) {
      observedAvatar.push(avatarHook.useAvatar(url));
      return null;
    }
    await act(async () => {
      root.render(createElement(AvatarProbe, { url: "/avatars/same.png" }));
    });
    expect(observedAvatar.at(-1)).toMatch(/^data:/); // 양성 대조

    session.switchAccount(1);
    await act(async () => {
      root.render(createElement(AvatarProbe, { url: "/avatars/same.png" }));
    });
    expect(observedAvatar.at(-1)).toBeNull(); // 음성 대조

    session.switchAccount(2);
    await act(async () => {
      root.render(createElement(AvatarProbe, { url: "/avatars/late.png" }));
    });
    expect(resolveAvatar2).not.toBeNull();
    session.switchAccount(1);
    await session.forgetAccount(2);
    await act(async () => {
      resolveAvatar2!(pngBlob);
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      root.unmount();
    });
    host.remove();

    // UnfurlImageCache.deleteWhere 바이트 카운트 일관성
    const cache = new unfurl.UnfurlImageCache(10, 1024);
    cache.remember("1:g1|https://a", "data:image/png;base64,AAAA");
    cache.remember("2:g2|https://b", "data:image/png;base64,BBBBBB");
    const bytesBefore = cache.bytes;
    cache.deleteWhere((key) => key.startsWith("2:"));
    expect(cache.size).toBe(1);
    expect(cache.bytes).toBe(bytesBefore - "data:image/png;base64,BBBBBB".length);
    expect(cache.peek("1:g1|https://a")).toBe("data:image/png;base64,AAAA");
    expect(cache.peek("2:g2|https://b")).toBeUndefined();
  });

  it("한 칸만 로그아웃으로 쓰기 문을 닫아도 다른 칸의 초안 쓰기는 막히지 않는다", async () => {
    const mods = await setupTwoAccounts();
    const { session, drafts } = mods;
    const now = Date.now();

    expect(session.getCurrentSlot()).toBe(2);
    drafts.writeDraft(WS2, CH, "계정2 원래 글");
    session.switchAccount(1);
    drafts.writeDraft(WS1, CH, "계정1 원래 글");

    // 칸 1만 로그아웃 쓰기 문 닫기
    drafts.closeDraftsForSignOut(1);
    drafts.writeDraft(WS1, CH, "닫힌 칸1의 늦은 저장", now, 1);
    drafts.rememberFailedSend(WS1, pendingRow("late-1", CH, M1, "닫힌 칸1 실패", now), "offline", now, 1);
    // 음성 대조: 닫힌 칸 1에는 아무것도 남지 않는다
    expect(drafts.readDraft(WS1, CH, now, 1)).toBe("");
    expect(drafts.readFailedSends(WS1, CH, M1, now, 1)).toEqual([]);

    // 양성 대조: 칸 2는 그대로 열려 있어 읽기·쓰기가 정상 동작한다
    session.switchAccount(2);
    expect(drafts.readDraft(WS2, CH)).toBe("계정2 원래 글");
    drafts.writeDraft(WS2, CH, "계정2 이어 쓰기");
    expect(drafts.readDraft(WS2, CH)).toBe("계정2 이어 쓰기");

    // 다시 칸 1로 로그인하면 칸 1 쓰기 문이 다시 열린다
    drafts.openDraftsForSignIn(M1, 1);
    drafts.writeDraft(WS1, CH, "칸1 다시 쓴 글", now, 1);
    expect(drafts.readDraft(WS1, CH, now, 1)).toBe("칸1 다시 쓴 글");
  });

  it("다른 계정이 기기에 남아 있을 때 현재 칸만 로그아웃하면 배경 사진 폐기 대신 그 칸의 표현 캐시만 비우고, 마지막 계정이 나갈 때 배경을 폐기한다", async () => {
    const forgetWallpaper = vi.fn();
    vi.resetModules();
    vi.doMock("@/design/wallpaper/signOut", () => ({ forgetWallpaperOnSignOut: forgetWallpaper }));
    try {
      seedDeviceSettings();
      seedFirstSlotSession(WS1, M1);
      stubAuthFetch(WS2, M2);
      const session = await import("@/lib/session");
      await import("@/lib/coreHost");
      await import("./accountData");
      await session.initSessionStore();
      await session.addAccount({ email: "beta@example.test", password: "pw", workspace: "team-b" });
      expect(session.getCurrentSlot()).toBe(2);

      // 계정 1이 남아 있는 상태에서 계정 2가 현재 칸으로 로그아웃 → 배경 사진 유지(호출 0회)
      session.clearSession("signed-out");
      expect(forgetWallpaper).toHaveBeenCalledTimes(0);

      // 남은 마지막 계정(계정 1)으로 옮겨 로그아웃 → 배경 사진 폐기(호출 1회)
      expect(session.switchAccount(1)).toBe(true);
      session.clearSession("signed-out");
      expect(forgetWallpaper).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("@/design/wallpaper/signOut");
    }
  });

  it("지우기 구독(forgetAccount)으로 칸이 비워진 뒤 늦게 쓰는 초안과 못 보낸 글은 그 칸 저장소에 0건이다", async () => {
    const mods = await setupTwoAccounts();
    const { session, drafts } = mods;
    const now = Date.now();

    expect(session.getCurrentSlot()).toBe(2);
    drafts.writeDraft(WS2, CH, "계정2 원래 초안", now, 2);
    drafts.writeThreadDraft(WS2, ROOT, "계정2 원래 스레드 초안", now, CH, 2);
    expect(session.switchAccount(1)).toBe(true);
    drafts.writeDraft(WS1, CH, "계정1 유지 초안", now, 1);

    // signOut이 아닌 계정 제거 길(forgetAccount)로 칸 2를 지운다.
    await session.forgetAccount(2);

    // 지워진 뒤 늦게 내려가는 입력창·실패 전송이 작성자 없이 다시 쓰기를 시도한다.
    drafts.writeDraft(WS2, CH, "지움 뒤 늦은 초안", now, 2);
    drafts.writeThreadDraft(WS2, ROOT, "지움 뒤 늦은 스레드 초안", now, CH, 2);
    drafts.rememberFailedSend(WS2, pendingRow("late-erased-2", CH, M2, "지움 뒤 늦은 실패", now), "offline", now, 2);

    // 음성 대조: 칸 2의 초안·답글 초안·못 보낸 글 키가 저장소에 0건이다.
    const slot2DraftStorageKeys = Object.keys(localStorage).filter(
      (key) =>
        key.startsWith("momo.draft.v1.slot2:") ||
        key.startsWith("momo.thread-draft.v1.slot2:") ||
        key.startsWith("momo.failed-send.v1.slot2:")
    );
    expect(slot2DraftStorageKeys).toEqual([]);
    // 양성 대조: 칸 1의 초안은 그대로 유지되고 계속 쓸 수 있다.
    expect(drafts.readDraft(WS1, CH, now, 1)).toBe("계정1 유지 초안");
    drafts.writeDraft(WS1, CH, "계정1 이어 쓰기", now, 1);
    expect(drafts.readDraft(WS1, CH, now, 1)).toBe("계정1 이어 쓰기");
  });

  it("지워진 칸에 계정 추가 길로 새 계정이 다시 앉으면 새로고침 없이 초안 쓰기가 다시 열리고, 실패한 추가는 문을 열지 않는다 (#6422)", async () => {
    const mods = await setupTwoAccounts();
    const { session, drafts } = mods;
    const now = Date.now();
    const WS3 = "00000000-0000-7000-8000-0000000000a3";
    const M3 = "00000000-0000-7000-8000-000000000103";

    expect(session.getCurrentSlot()).toBe(2);
    drafts.writeDraft(WS2, CH, "계정2 원래 초안", now, 2);
    expect(session.switchAccount(1)).toBe(true);
    drafts.writeDraft(WS1, CH, "계정1 유지 초안", now, 1);

    // 1) 칸 2를 지운 뒤 늦은 쓰기 시도 → 음성 대조: 0건.
    await session.forgetAccount(2);
    drafts.writeDraft(WS2, CH, "지움 뒤 늦은 초안", now, 2);
    drafts.writeThreadDraft(WS2, ROOT, "지움 뒤 늦은 답글", now, CH, 2);
    drafts.rememberFailedSend(WS2, pendingRow("late-before-readd", CH, M2, "지움 뒤 늦은 실패", now), "offline", now, 2);
    const erasedKeys = Object.keys(localStorage).filter(
      (key) =>
        key.startsWith("momo.draft.v1.slot2:") ||
        key.startsWith("momo.thread-draft.v1.slot2:") ||
        key.startsWith("momo.failed-send.v1.slot2:")
    );
    expect(erasedKeys).toEqual([]);

    // 2) 실패한 계정 추가(401)는 칸 2의 닫힌 문을 열지 않는다(ADR-0227 I-8 음성 대조).
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } }))
    );
    await expect(session.addAccount({ email: "gamma@example.test", password: "wrong", workspace: "team-c" })).rejects.toThrow();
    drafts.writeDraft(WS3, CH, "실패 추가 뒤 초안", now, 2);
    expect(drafts.readDraft(WS3, CH, now, 2)).toBe("");

    // 3) 같은 칸(slot 2)에 새 계정(M3 · WS3)이 addAccount로 앉으면 새로고침·수동 호출 없이 쓰기가 다시 열린다(양성 대조).
    stubAuthFetch(WS3, M3);
    const readded = await session.addAccount({ email: "gamma@example.test", password: "pw", workspace: "team-c" });
    expect(readded).toEqual({ kind: "added", slot: 2 });
    expect(session.getCurrentSlot()).toBe(2);

    drafts.writeDraft(WS3, CH, "새 계정 채널 초안", now);
    drafts.writeThreadDraft(WS3, ROOT, "새 계정 스레드 초안", now, CH);
    drafts.rememberFailedSend(WS3, pendingRow("m3-failed", CH, M3, "새 계정 못 보낸 글", now), "offline", now);
    // 앞 사람(M2)의 늦은 실패 전송은 새 작성자(M3)가 앉은 칸에 남지 않는다(음성 대조).
    drafts.rememberFailedSend(WS3, pendingRow("m2-stale", CH, M2, "앞 사람 늦은 실패", now), "offline", now);

    expect(drafts.readDraft(WS3, CH, now)).toBe("새 계정 채널 초안");
    expect(drafts.readThreadDraft(WS3, ROOT, now)).toBe("새 계정 스레드 초안");
    expect(drafts.readFailedSends(WS3, CH, M3, now).map((item) => item.row.body)).toEqual(["새 계정 못 보낸 글"]);
    expect(drafts.readFailedSends(WS3, CH, M2, now)).toEqual([]);
    // 칸 1의 초안은 그대로 유지된다.
    expect(drafts.readDraft(WS1, CH, now, 1)).toBe("계정1 유지 초안");
  });

  it("정상 로그인 1칸과 만료(reauth) 1칸에서 마지막 정상 계정이 로그아웃하면 배경 사진도 지운다", async () => {
    const forgetWallpaper = vi.fn();
    vi.resetModules();
    vi.doMock("@/design/wallpaper/signOut", () => ({ forgetWallpaperOnSignOut: forgetWallpaper }));
    try {
      seedDeviceSettings();
      seedFirstSlotSession(WS1, M1);
      stubAuthFetch(WS2, M2);
      const session = await import("@/lib/session");
      await import("@/lib/coreHost");
      await import("./accountData");
      await session.initSessionStore();
      await session.addAccount({ email: "beta@example.test", password: "pw", workspace: "team-b" });
      expect(session.getCurrentSlot()).toBe(2);

      // 칸 1을 만료(reauth) 상태로 만든다(칸 2가 정상이므로 배경 사진은 아직 유지된다).
      expect(session.switchAccount(1)).toBe(true);
      session.markAuthExpired();
      session.clearSession();
      expect(forgetWallpaper).toHaveBeenCalledTimes(0);
      expect(session.hasAnyPersistedSession()).toBe(true);

      // 이제 남은 유일한 정상 계정(칸 2)이 로그아웃하면, 만료 칸만 남으므로 배경 사진도 지워진다.
      expect(session.switchAccount(2)).toBe(true);
      session.clearSession("signed-out");
      expect(forgetWallpaper).toHaveBeenCalledTimes(1);
      expect(session.hasAnyPersistedSession()).toBe(false);
    } finally {
      vi.doUnmock("@/design/wallpaper/signOut");
    }
  });

  it("받은 파일 스토어를 지운 뒤 진행 중이던 다운로드가 끝나도 그 칸의 저장 열쇠가 되살아나지 않는다", async () => {
    vi.resetModules();
    let releaseSave!: (result: { fileName: string }) => void;
    const saveGate = new Promise<{ fileName: string }>((resolve) => {
      releaseSave = resolve;
    });
    vi.doMock("@/lib/env", () => ({ IS_TAURI: true }));
    vi.doMock("@momo/core/lib/api", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
      return {
        ...actual,
        fetchAttachmentContent: vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])])),
      };
    });
    vi.doMock("@/lib/tauri", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/lib/tauri")>();
      return {
        ...actual,
        desktopDownloads: {
          ...actual.desktopDownloads,
          save: vi.fn(() => saveGate),
          probe: vi.fn(async () => []),
          reveal: vi.fn(async () => undefined),
          open: vi.fn(async () => undefined),
          openFolder: vi.fn(async () => undefined),
        },
        desktopKeychain: {
          ...actual.desktopKeychain,
          available: vi.fn(async () => false),
          load: vi.fn(async () => null),
          store: vi.fn(async () => undefined),
          clear: vi.fn(async () => undefined),
          slotStates: vi.fn(async () => new Map()),
        },
      };
    });
    try {
      seedDeviceSettings();
      seedFirstSlotSession(WS1, M1);
      stubAuthFetch(WS2, M2);
      const session = await import("@/lib/session");
      await import("@/lib/coreHost");
      await import("./accountData");
      const downloadsMod = await import("@/features/downloads/downloadsStore");
      await session.initSessionStore();
      await session.addAccount({ email: "beta@example.test", password: "pw", workspace: "team-b" });
      expect(session.getCurrentSlot()).toBe(2);

      const inFlight = downloadsMod.downloads.start({
        workspaceId: WS2,
        channelId: CH,
        attachment: { id: "att-late", name: "report.pdf", mime: "application/pdf", sizeBytes: 3 },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      // 진행 중인 상태에서 칸 2의 받은 파일 스토어를 지운다.
      downloadsMod.forgetDownloadsForSlot(2);
      expect(localStorage.getItem(downloadsMod.downloadStorageKey(2))).toBeNull();

      // 옛 스토어의 저장 콜백이 뒤늦게 끝난다.
      releaseSave({ fileName: "report.pdf" });
      await inFlight;

      // 지워진 칸의 열쇠와 목록이 되살아나지 않아야 한다.
      expect(localStorage.getItem(downloadsMod.downloadStorageKey(2))).toBeNull();
      expect(downloadsMod.downloads.getItems()).toEqual([]);
    } finally {
      vi.doUnmock("@/lib/env");
      vi.doUnmock("@momo/core/lib/api");
      vi.doUnmock("@/lib/tauri");
    }
  });
});
