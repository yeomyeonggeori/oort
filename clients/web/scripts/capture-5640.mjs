#!/usr/bin/env node
// =============================================================================
// 「작업 · 내 작업」의 「응답 필요」 구간 캡처·실측 (#5640, ADR-0202 D1·D5·증보 2026-11-11, ADR-0188 D5).
//
//   npm run build && OUT_DIR=<dir> CAPTURE_PORT=<port> node scripts/capture-5640.mjs
//   (`CAPTURE_ONLY=fix5712`: 마우스 뒤 손가락 · 줄 높이가 같은 세 줄 차례로 · 둘째 줄 누른 자리 다시 — 두 엔진. `CAPTURE_DIST=<폴더>`: 그 빌드를 띄움)
//   (`CAPTURE_ONLY=fix5738` 또는 `fix5738:n1,rows,slow,still,move0,shots`: 칸이 자리를 지킴 — #5732 검수 N1·N2b·N2c·N7, 남이 일으킨 변화, 이동 0, 캡처)
//   (`CAPTURE_ONLY=fix5738r2` 또는 `fix5738r2:below,band,conn,scroll,hold,wheelmix,clamp,nearend,touchrev,four,shots,look`: 밖에서 온 변화 — 새 요청은 머리의 수,
//    표는 줄지 않음, 목록 상자가 바뀌면 잠깐 막힘, 결정은 누름이 시작된 단추에서만, #5744 검수 H1·H2·M1 · r4 H1·M1)
//
// 백엔드가 없다. `/v1/**`는 이 파일의 고정 응답이고, 보드는 #5639 계약을 흉내 낸다: `include=jobs`로 읽는 사람이 세션 주인일
// 때만, 대기 요청이 있는 실행 중 맥 세션의 상태가 `waiting`이다. 승인 원장은 인박스 배지가 읽는 그 경로다. 사람·컴퓨터 이름은
// 가상 인물이다. **라이브 서버·데스크탑 앱·실기기 왕복은 runtime-unverified**다.
//
// 재는 것:
//   - 구간 순서(응답 필요 → 지금 → 끝난 일), 「팀 전체」에는 구간 없음, 가로 넘침 0, 결과 칸 글 잘림 0
//   - 수리 1회차: 열 이름, 결과 칸 꼬리표(승인 요청 · 권한 요청 · 에이전트 보고), 결정자 줄의 승인·거부(결과 열 안),
//     결정자가 아닌 줄의 대기 줄 + 카드 링크, 줄 사이 머리카락 선, 결정 중(「보내는 중」)·결정 실패(단추 자리의 한 줄),
//     데스크탑 셸 흉내(`__TAURI_INTERNALS__`)에서 권한 요청 줄의 「열어서 답하기」
//   - 1280·900·390 × 밝게·어둡게, 200% 확대(1280 창 = CSS 640), 키보드 초점 링
//   - 줄이 구간을 옮길 때(지금 → 응답 필요) 스크롤한 목록의 보던 줄 이동 px와 캐럿 유지. 브라우저의 스크롤 고정을 끄고
//     (`overflow-anchor: none`, 데스크탑 셸 WebKit에는 이 기능이 없다) 화면 코드의 고정만으로 잰다.
//   - 브라우저에서 내 맥 세션 줄 Enter → 세션 화면(작업 콘솔)
//   - 수리 2회차: 줄의 띠(가리킴·눌림·펼침 채움, 키보드 초점 링)가 구분선 사이를 끝에서 끝까지 채우는 각진 띠인지 — 찍힌 픽셀로
//     네 모서리와 컨트롤 층(승인·거부 옆)을 재고, 거부 알약을 가리키면 띠가 꺼져 알약이 남는지, 상태 칩이 「응답 필요」 하나인지
// =============================================================================
import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright";
import { startGuardedPreview } from "../gates/preview-guard.mjs";
import { advanceToAccount } from "../e2e/advanceOnboarding.mjs";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = process.env.OUT_DIR ? resolve(process.env.OUT_DIR) : resolve(homedir(), ".cache/momo-scratch/5640/captures");
const PORT = Number(process.env.CAPTURE_PORT || 5264);
const ONLY = process.env.CAPTURE_ONLY ?? "";
/** `CAPTURE_ENGINES=chromium` 또는 `webkit`: 두 엔진을 도는 묶음에서 한 엔진만(오래 쉰 WebKit의 첫 열기가 부하에서 시간 초과 나는 것을 나눠 돌리려고). */
const ENGINES = process.env.CAPTURE_ENGINES ?? "";

const workspaceId = "00000000-0000-7000-8000-000000000001";
const memberId = "00000000-0000-7000-8000-000000000101";
const otherId = "00000000-0000-7000-8000-000000000102";
const agentId = "00000000-0000-7000-8000-000000000301";
const hostId = "00000000-0000-7000-8000-000000000401";
const channels = [
  { id: "00000000-0000-7000-8000-000000000201", workspaceId, kind: "public", name: "workbench", muted: false },
  { id: "00000000-0000-7000-8000-000000000202", workspaceId, kind: "public", name: "agent-lab", muted: false },
];
const [bench, lab] = channels;
const me = { memberId, displayName: "김도현" };
const seoyeon = { memberId: otherId, displayName: "이서연" };
const grok = { memberId: agentId, displayName: "그록봇" };
const auth = {
  accessToken: "capture-only-not-a-credential",
  refreshToken: "capture-only-not-a-credential",
  member: { id: memberId, workspaceId, kind: "human", displayName: me.displayName, handle: "dohyun" },
  realtimeWebSocketUrl: "ws://work-5640-capture.invalid/connection/websocket",
};
const roster = [
  { id: agentId, workspaceId, kind: "agent", status: "active", displayName: grok.displayName, handle: "grok-bot", channelCount: 2, channelIds: channels.map((c) => c.id), capabilities: [], ownerHumanId: memberId, createdAtMs: 0, updatedAtMs: 0 },
  { id: memberId, workspaceId, kind: "human", status: "active", role: "owner", displayName: me.displayName, handle: "dohyun", channelCount: 2, channelIds: channels.map((c) => c.id), capabilities: [], createdAtMs: 0, updatedAtMs: 0 },
  { id: otherId, workspaceId, kind: "human", status: "active", role: "member", displayName: seoyeon.displayName, handle: "seoyeon", channelCount: 2, channelIds: channels.map((c) => c.id), capabilities: [], createdAtMs: 0, updatedAtMs: 0 },
];

const NOW = Date.now();
const sec = Math.floor(NOW / 1000);
const none = { added: null, deleted: null, files: null, ahead: null, behind: null, uncommitted: null };
const id = (n) => `00000000-0000-7000-8000-0000000009${String(n).padStart(2, "0")}`;
const macBase = { source: "session", origin: "host", folderLabel: null, owner: me, homeChannel: { id: lab.id, name: "agent-lab" }, sharedAtMs: NOW - 30 * 60_000, repo: "oort", branch: null, diff: none, stages: [], prUrl: null, status: "running", state: "running", endedAtMs: null };
const runBase = { source: "run", requestedBy: me, origin: "agent_run", folderLabel: null, owner: grok, homeChannel: { id: lab.id, name: "agent-lab" }, sharedAtMs: null, repo: null, harness: "hosted", diff: none, stages: [], branch: null, prUrl: null, endedAtMs: null };

// 내 맥 세션 셋: 하나는 권한 요청을 기다리고(서버가 `waiting`), 하나는 조용하고, 하나는 실측 장면에서 요청이 생긴다.
const macWaiting = { ...macBase, sessionId: id(1), label: "결제 웹훅 재시도 고치기", harness: "claude", startedAtMs: NOW - 18 * 60_000, lastActivityAt: sec - 40 };
const macQuiet = { ...macBase, sessionId: id(2), label: "릴리스 노트 초안 쓰기", harness: "codex", startedAtMs: NOW - 9 * 60_000, lastActivityAt: sec - 120 };
const runApproval = { ...runBase, runId: id(3), label: "#launch 채널에 v0.1.46 공지 올리기", status: "running", state: "running", phase: "awaiting_approval", trigger: "mention", startedAtMs: NOW - 4 * 60_000, stepCount: 1, lastActivityAt: sec - 60 };
// 결정이 내 몫이 아닌 승인 대기 run(원장의 내 결정 목록에 없다): 「지금」 맨 위, 단추 없이 대기 줄과 카드 링크.
const runNonDecider = { ...runBase, runId: id(6), label: "#general 공지 고정하기", status: "running", state: "running", phase: "awaiting_approval", trigger: "work", startedAtMs: NOW - 7 * 60_000, stepCount: 1, lastActivityAt: sec - 70 };
const runWorking = { ...runBase, runId: id(4), label: "온보딩 문구 해요체로 다듬기", status: "running", state: "running", phase: "running", trigger: "work", startedAtMs: NOW - 12 * 60_000, stepCount: 2, stages: ["코드 읽기", "문구 고치기"], branch: "feat/onboarding-copy", lastActivityAt: sec - 90 };
const doneRows = Array.from({ length: 12 }, (_, i) => ({
  ...runBase,
  runId: id(10 + i),
  label: [`푸시 알림이 두 번 오는 문제 고치기`, `의존성 라이선스 점검`, `검색 색인 다시 만들기`, `설정 화면 문구 정리`][i % 4] + ` ${i + 1}`,
  status: "done",
  state: "done",
  phase: "succeeded",
  trigger: "work",
  startedAtMs: NOW - (40 + i * 10) * 60_000,
  endedAtMs: NOW - (30 + i * 10) * 60_000,
  stepCount: 3,
  lastActivityAt: sec - (1800 + i * 600),
  ...(i === 0
    ? { prUrl: "https://github.com/example/oort/pull/3521", pr: { url: "https://github.com/example/oort/pull/3521", number: 3521 }, agentReported: { resultKind: "pr_opened", tests: { passed: 128, failed: 0, notRun: 3 }, nextAction: "merge_ok", commitSha: "9f3c2a1b7e", toolCounts: { run: 14, edit: 6, read: 41 } } }
    : {}),
}));
// 남(이서연)의 로컬 공유 터미널: 그 기기의 입력 대기라 누구에게나 `waiting`이다. 「팀 전체」에만 보인다.
const othersTerminal = { source: "session", sessionId: id(5), origin: "local_pty", label: "검색 색인 다시 만들기", folderLabel: "oort", status: "running", owner: seoyeon, homeChannel: { id: bench.id, name: "workbench" }, startedAtMs: NOW - 47 * 60_000, endedAtMs: null, sharedAtMs: NOW - 40 * 60_000, repo: "oort", branch: "fix/index", harness: "claude", state: "waiting", stages: [], diff: { ...none, added: 12, deleted: 3, files: 2 }, prUrl: null, lastActivityAt: sec - 200 };

// 수리 3회차 장면용 두 번째 결정자 줄(`state.twoDeciders`일 때만): 「응답 필요」에 승인·거부가 선 줄이 둘.
const runApproval2 = { ...runBase, runId: id(7), label: "결제 재시도 정책 문서를 #billing-ops에 올리기", status: "running", state: "running", phase: "awaiting_approval", trigger: "mention", startedAtMs: NOW - 5 * 60_000, stepCount: 1, lastActivityAt: sec - 65 };

// 인박스 배지가 읽는 승인 원장: run 하나에 내 결정을 기다리는 승인(두 번째 결정자 장면이면 둘).
const approvals = [
  { id: id(50), workspaceId, runId: runApproval.runId, channelId: lab.id, requestedBy: agentId, actionType: "tool_call", toolName: "message.send", status: "pending", expiresAtMs: NOW + 30 * 60_000 },
];
const approval2 = { id: id(51), workspaceId, runId: runApproval2.runId, channelId: lab.id, requestedBy: agentId, actionType: "tool_call", toolName: "message.send", status: "pending", expiresAtMs: NOW + 30 * 60_000 };
// 수리 5회차 장면용 세 번째 결정자 줄(`state.threeDeciders`)과 같은 run(A)의 다음 승인(`state.reaskSameRun`, 검수 3회차 E6).
const runApproval3 = { ...runBase, runId: id(8), label: "주간 보고서를 #reports에 올리기", status: "running", state: "running", phase: "awaiting_approval", trigger: "mention", startedAtMs: NOW - 6 * 60_000, stepCount: 1, lastActivityAt: sec - 66 };
const approval3 = { ...approval2, id: id(53), runId: runApproval3.runId };
const reaskA = { ...approvals[0], id: id(52) };
// #5738 수리 1회차: 「지금」의 run(`runWorking`)이 승인을 묻게 되어 「응답 필요」 맨 아래 새 칸이 되는 장면의 승인.
const approvalW = { ...approval2, id: id(60), runId: runWorking.runId };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const host = { id: hostId, workspaceId, scope: "member", ownerMemberId: memberId, type: "app", displayName: "도현 맥북", capabilities: { terminal: true }, lastSeenAtMs: NOW, createdAtMs: NOW - 86_400_000, online: true };
const ledgerSession = (row) => ({ id: row.sessionId, workspaceId, channelId: lab.id, memberId, hostId, rootMessageId: row.sessionId.replace(/9(\d\d)$/, "8$1"), tool: row.harness, label: row.label, status: "running", observation: "open", observerGrantCount: 0, remoteAttachAvailable: false, remoteDisplayAvailable: false, startedAtMs: row.startedAtMs });

const failures = [];
function check(name, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push(name);
}
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** 서버 흉내(#5639): 주인이 `include=jobs`로 읽을 때만 대기 요청이 있는 실행 중 맥 세션이 `waiting`. */
function boardView(state) {
  // 결정이 닿은 run은 실제 서버처럼(수리 4회차, 검수 2회차 `realRun`): 거부하면 바로 끝나고(`reject_run` → 보드 `stopped`), 승인하면
  // 줄을 선다(`queued`). `finishOnApprove`면 승인한 run이 곧바로 끝난다.
  const decided = (row) => {
    const approve = state.decidedRuns.get(row.runId);
    if (approve === false) return { ...row, status: "cancelled", state: "stopped", phase: "cancelled", endedAtMs: Date.now() };
    if (state.finishOnApprove) return { ...row, status: "done", state: "done", phase: "succeeded", endedAtMs: Date.now() };
    // 같은 run의 다음 승인을 기다리는 장면: run은 다시 승인 대기다.
    if (state.reaskSameRun && row.runId === runApproval.runId) return { ...row, phase: "awaiting_approval" };
    // 실제 서버: 승인한 run은 줄을 서고(`queued`) 보드 상태는 `waiting`이다(클라이언트는 실행 줄의 `waiting`을 `idle` → 칩 「시작 전」으로 읽는다).
    return { ...row, status: "queued", state: "waiting", phase: "queued" };
  };
  // #5738 수리 1회차: 줄 하나를 바꿔 준다(`state.patch`: runId → 고칠 칸).
  const patched = (row) => (state.patch?.has(row.runId ?? row.sessionId) ? { ...row, ...state.patch.get(row.runId ?? row.sessionId) } : row);
  const view0 = (row) =>
    row.origin === "host" && row.owner.memberId === memberId && state.waiting.has(row.sessionId)
      ? { ...row, state: "waiting" }
      : row.runId && state.decidedRuns.has(row.runId)
        ? decided(row)
        : row;
  const view = (row) => view0(patched(row));
  const second = [...(state.twoDeciders ? [runApproval2] : []), ...(state.threeDeciders ? [runApproval3] : [])];
  // 실제 서버 순서(`ORDER BY activity_us DESC`, 수리 5회차 검수 3회차): 결정이 닿은 run은 `updated_at`이 올라 목록 맨 앞으로 온다.
  const bump = (rows) => [...state.decidedRunOrder.map((rid) => rows.find((r) => r.runId === rid)).filter(Boolean), ...rows.filter((r) => !(r.runId && state.decidedRuns.has(r.runId)))];
  const mineRows = bump([macWaiting, runApproval, ...second, runNonDecider, macQuiet, runWorking, ...doneRows]);
  // #5738 (다): 서버가 순서를 바꿔 준다.
  const shown = (row) => !state.hidden?.has(row.runId ?? row.sessionId); // #5738 수리 3회차: 서버 목록에서 줄이 빠진다(`state.hidden`).
  const mine = (state.reverse ? [...mineRows].reverse() : mineRows).filter(shown).map(view);
  const team = bump([macWaiting, runApproval, ...second, runNonDecider, othersTerminal, macQuiet, runWorking, ...doneRows]).filter(shown).map(view);
  return { mine, team };
}

/** 서버가 쓴 카드 문장과 `canDecide`(run 진행). 늦은 거절 장면(`state.progress`)에서만 답한다. */
function progressRows(state) {
  const row = (run, approvalId, intent, canDecide) => ({ id: run.runId, channelId: lab.id, agentMemberId: agentId, status: "running", phase: "awaiting_approval", leaseState: "live", stepCount: 1, ahead: [], createdAtMs: NOW - 300_000, updatedAtMs: NOW - 60_000, bundle: { approvalId, status: "pending", decisionMode: "inline", canDecide, actionType: "tool_call", intent } });
  return [
    row(runApproval, id(50), "#launch 채널에 v0.1.46 공지를 올려도 될까요?", state.progress.aCanDecide !== false),
    // B는 문장 없이(원장 행의 문장 그대로): 거절이 닿을 때 B의 줄 높이가 바뀌지 않아 B가 A의 자리로 그대로 올라온다.
    row(runApproval2, id(51), undefined, true),
  ];
}

async function installRoutes(context, state) {
  await context.route("**/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/v1/auth/login") return json(route, auth);
    if (path === "/v1/auth/refresh") return json(route, { accessToken: auth.accessToken, refreshToken: auth.refreshToken });
    if (path === "/v1/auth/realtime-token") return json(route, { token: "capture", tokenType: "Bearer", expiresAtMs: Date.now() + 600_000, ttlSeconds: 60, workspaceId, memberId });
    if (path.endsWith("/channels")) return json(route, { channels });
    if (path.endsWith("/roster")) return json(route, { members: roster });
    if (path.endsWith("/read-state")) return json(route, { read_states: [] });
    if (path.endsWith("/decision")) {
      state.decisions += 1;
      const approvalId = path.split("/").at(-2);
      state.decidedOrder.push(approvalId);
      if (state.decision === "hold") return; // 답을 붙잡아 「보내는 중」을 잰다(컨텍스트를 닫으면 끝난다).
      if (state.decision === "fail") return json(route, {}, 500);
      // #5738: 그 승인의 첫 결정만 실패(500 또는 409 — 결정은 기록되지 않는다). 다시 누르면 그 승인이 다시 나간다.
      if (state.failOnce?.has(approvalId)) {
        const status = state.failOnce.get(approvalId);
        state.failOnce.delete(approvalId);
        if (state.decisionDelayMs) await sleep(state.decisionDelayMs);
        return status === 409 ? json(route, { status: "pending" }, 409) : json(route, {}, 500);
      }
      // 서버 왕복(수리 3회차): 결정은 바로 기록되고 답은 `decisionDelayMs` 뒤에 온다.
      state.decidedIds.add(approvalId);
      let approve = true;
      try {
        approve = JSON.parse(route.request().postData() ?? "{}").approve !== false;
      } catch {
        approve = true; // 본문이 없으면 승인으로 본다(이 하네스의 모든 결정은 본문을 싣는다)
      }
      state.decidedHow.push(approve);
      const decidedRun = [...approvals, approval2, approval3, reaskA, approvalW].find((a) => a.id === approvalId)?.runId;
      if (decidedRun) {
        state.decidedRuns.set(decidedRun, approve);
        state.decidedRunOrder = [decidedRun, ...state.decidedRunOrder.filter((rid) => rid !== decidedRun)];
      }
      if (state.decisionDelayMs) await sleep(state.decisionDelayMs);
      return json(route, { status: approve ? "approved" : "rejected", decided_by: memberId, decided_at_ms: Date.now() });
    }
    if (path.endsWith("/approvals")) {
      state.ledgerReads += 1;
      if (state.ledgerDelayMs && state.ledgerReads === 1) await sleep(state.ledgerDelayMs);
      if (state.roundTripMs) await sleep(state.roundTripMs);
      const reask = state.reaskSameRun && state.decidedIds.has(approvals[0].id) ? [reaskA] : [];
      const pending = [...approvals, ...(state.twoDeciders ? [approval2] : []), ...(state.threeDeciders ? [approval3] : []), ...(state.extraApprovals ?? []), ...reask].filter((a) => !state.decidedIds.has(a.id) && !state.dropApprovals?.has(a.id));
      return json(route, { approvals: url.searchParams.get("status") === "pending" ? pending : [] });
    }
    if (state.progress && path.endsWith("/agent-runs/progress")) {
      if (state.progressDelayMs) await sleep(state.progressDelayMs);
      return json(route, { runs: path.includes(lab.id) ? progressRows(state) : [] });
    }
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-hosts")) return json(route, { workHosts: [host] });
    if (path.endsWith("/work-sessions/shared")) {
      const who = url.searchParams.get("who") === "team" ? "team" : "mine";
      state.boardReads += 1;
      // #5738 수리 1회차: 목록 다시 읽기 실패(「작업」의 다시 읽기 실패 띠가 목록 위에 선다).
      if (state.listFail) return json(route, { error: { message: "capture list failure" } }, 500);
      if (state.roundTripMs && state.boardReads > 1) await sleep(state.roundTripMs);
      return json(route, { sessions: boardView(state)[who], nextCursor: null, who });
    }
    if (/\/work-sessions\/[^/]+\/shared$/.test(path)) return json(route, { error: { message: "shared work session not found" } }, 404);
    if (path.endsWith("/work-sessions")) return json(route, { workSessions: [ledgerSession(macWaiting), ledgerSession(macQuiet)] });
    if (path.endsWith(`/workspaces/${workspaceId}`)) return json(route, { workspace: { id: workspaceId, name: "새벽 작업실" } });
    if (path.includes("/messages")) return json(route, { messages: [] });
    return json(route, {});
  });
}

async function installRealtime(page) {
  await page.addInitScript(() => {
    // 앱의 쿼리 기본 신선 시간(30초)을 기다리지 않고 「창에 돌아온 사람」을 흉내 내려고 시계를 앞당길 수 있게 한다.
    const actualNow = Date.now.bind(Date);
    let offsetMs = 0;
    Date.now = () => actualNow() + offsetMs;
    window.__capture5640Advance = (byMs) => {
      offsetMs += byMs;
    };
    class CaptureSocket {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      constructor(url) { (window.__sockets ??= []).push(this); this.url = String(url); this.readyState = 0; queueMicrotask(() => { this.readyState = 1; this.onopen?.(new Event("open")); }); }
      send(data) {
        const replies = String(data).trim().split("\n").map((line) => {
          const c = JSON.parse(line);
          if (c.connect) return { id: c.id, connect: { client: "work-5640-capture", version: "6" } };
          if (c.subscribe) return { id: c.id, subscribe: { recoverable: true, positioned: true, recovered: false, epoch: "cap", offset: 0 } };
          return { id: c.id };
        });
        queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: replies.map((r) => JSON.stringify(r)).join("\n") })));
      }
      close() { this.readyState = 3; this.onclose?.(new CloseEvent("close", { code: 1000 })); }
    }
    window.WebSocket = CaptureSocket;
  });
}

async function signIn(page, origin) {
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await advanceToAccount(page);
  await page.getByTestId("login-email").fill("capture@example.test");
  await page.getByTestId("login-password").fill("not-a-secret");
  await page.getByTestId("login-submit").click();
  await page.getByTestId("nav-work").waitFor({ timeout: 20_000 });
}

const overflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
/** 결과 칸 글·제목이 한 글자라도 잘리면 그 글. 숨은 요소는 세지 않는다. */
const clippedText = (page) =>
  page.evaluate(() => {
    const nodes = document.querySelectorAll('[data-testid="work-job-approval-summary"], [data-testid="work-job-approval-waiting"], [data-testid="work-job-permission-in-app"], [data-testid="work-job-approval-link"] > span, [data-testid="work-job-row"] [data-col="task"] > span:first-child');
    const out = [];
    for (const el of nodes) {
      if (el.getClientRects().length === 0) continue;
      if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) out.push((el.textContent ?? "").trim());
    }
    return out;
  });
const sectionOrder = (page) => page.$$eval('[data-testid="work-jobs-section"]', (els) => els.map((e) => e.getAttribute("data-section")));
const rowIdsIn = (page, key) =>
  page.$$eval(`[data-testid="work-jobs-section"][data-section="${key}"] [data-testid="work-job-row"]`, (els) => els.map((e) => e.getAttribute("data-job-id")));
const shots = [];
const shot = async (page, name, opts = {}) => {
  await page.screenshot({ path: resolve(OUT_DIR, `${name}.png`), ...opts });
  shots.push(`${name}.png`);
};

// ---- 줄의 띠 (수리 2회차) ------------------------------------------------------------------------------------------------

const rgb = (css) => (css.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** 목록 안에서 읽은 띠 토큰(셸·테마가 토큰을 바꿀 수 있어 그 자리에서 잰다). */
const bandTokens = (page) =>
  page.evaluate(() => {
    const probe = document.createElement("div");
    document.querySelector('[data-testid="work-jobs-table"]').append(probe);
    const read = (name) => {
      probe.style.backgroundColor = `var(${name})`;
      return getComputedStyle(probe).backgroundColor;
    };
    const out = { hover: read("--surface-hover"), pressed: read("--surface-pressed") };
    probe.remove();
    return out;
  });
/** 줄(`li`) 상자·계산 스타일. 줄 단추·컨트롤 층·상태 칩도 함께. */
const jobBox = (page, rowId) =>
  page.evaluate((id) => {
    const btn = document.querySelector(`[data-testid="work-job-row"][data-job-id="${id}"]`);
    const li = btn.closest('[data-testid="work-job"]');
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    };
    const cs = (el) => getComputedStyle(el);
    const extras = li.querySelector('[data-testid="work-job-extras"]');
    const chip = li.querySelector('[data-testid="team-board-state"]');
    const tag = [...li.querySelectorAll('[data-testid$="-tag"]')].find((el) => el.getClientRects().length > 0) ?? null;
    return {
      li: box(li),
      extras: extras ? box(extras) : null,
      liBg: cs(li).backgroundColor,
      liRadius: cs(li).borderRadius,
      liOutline: { style: cs(li).outlineStyle, width: cs(li).outlineWidth },
      btnBg: cs(btn).backgroundColor,
      btnRadius: cs(btn).borderRadius,
      btnOutline: cs(btn).outlineStyle,
      chipText: chip?.textContent?.trim() ?? null,
      chipBg: chip ? cs(chip).backgroundColor : null,
      tagBg: tag ? cs(tag).backgroundColor : null,
      title: box(btn.querySelector('[data-col="task"] > span:first-child')),
    };
  }, rowId);
/** 줄 상자 안의 찍힌 픽셀(CSS px 좌표, 줄 왼쪽 위 기준). 해독은 CSP 없는 빈 쪽의 캔버스로(새 의존 없음). */
async function bandPixels(page, decoder, li, points) {
  const clip = { x: Math.round(li.x), y: Math.round(li.y), width: Math.floor(li.width), height: Math.floor(li.height) };
  const png = await page.screenshot({ clip });
  return decoder.evaluate(
    async ({ b64, pts, w }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${b64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const g = canvas.getContext("2d");
      g.drawImage(image, 0, 0);
      const scale = image.width / w;
      const out = {};
      for (const [name, x, y] of pts) {
        const d = g.getImageData(Math.floor(x * scale), Math.floor(y * scale), 1, 1).data;
        out[name] = [d[0], d[1], d[2]];
      }
      return out;
    },
    { b64: png.toString("base64"), pts: points, w: clip.width }
  );
}
/** 띠의 네 모서리(구분선 바로 위까지) + 컨트롤 층의 왼쪽 여백. 둥근 띠·단추에만 칠한 띠면 모서리·컨트롤 층이 바탕색이다. */
const bandPoints = (m) => {
  const w = Math.floor(m.li.width);
  const h = Math.floor(m.li.height);
  const pts = [["tl", 1, 1], ["tr", w - 2, 1], ["bl", 1, h - 3], ["br", w - 2, h - 3]];
  if (m.extras) pts.push(["extras", 2, Math.round(m.extras.y - m.li.y + m.extras.height / 2)]);
  return pts;
};
const allNear = (px, color) => Object.values(px).every((p) => dist(p, color) <= 3);
/**
 * 띠가 그 점까지 칠했는가: 모든 점이 쉬는 때와 달라졌고(채움이 닿았다), 오른쪽 두 모서리는 토큰 색 그대로다. 왼쪽 점은 토큰과 같다고
 * 묻지 않는다 — 폰 폭에서는 닫힌 사이드바 서랍(`.sidebar-drawer`, 화면 밖 -280..0)의 `shadow-lg`가 본문 왼쪽 10px 안팎에 비쳐
 * 쉬는 때든 칠한 때든 그 점이 조금 어둡다(이 PR 밖의 기존 그림자, 인계 「후속」).
 */
const bandLit = (rest, lit, color) =>
  Object.keys(rest).every((k) => dist(rest[k], lit[k]) > 3) && dist(lit.tr, color) <= 3 && dist(lit.br, color) <= 3;

/**
 * 결정자 승인 줄의 띠: 가리킴 → 눌림 → 거부 알약 가리킴 → 키보드 초점 링 → Tab 승인. 캡처 `5640-hover-*`·`5640-focus-ring-*`.
 * 모든 폭·스킴(그리고 200%)에서 같은 단언이다.
 */
async function bandChecks(page, tag) {
  const decoder = await page.context().newPage();
  try {
    const tokens = await bandTokens(page);
    const hover = rgb(tokens.hover);
    const pressed = rgb(tokens.pressed);
    const id = runApproval.runId;
    // 줄 전체(컨트롤 층까지)가 화면 안이어야 찍힌 픽셀을 잴 수 있다(200%에서는 줄이 화면 아래로 걸친다).
    await page.evaluate((rid) => document.querySelector(`[data-testid="work-job-row"][data-job-id="${rid}"]`).closest('[data-testid="work-job"]').scrollIntoView({ block: "center" }), id);
    await page.mouse.move(0, 0);
    const rest = await jobBox(page, id);
    const vh = page.viewportSize().height;
    check(`${tag} 띠를 재는 줄이 화면 안`, rest.li.y >= 0 && rest.li.y + rest.li.height <= vh, { li: rest.li, vh });
    const restPx = await bandPixels(page, decoder, rest.li, bandPoints(rest));
    check(`${tag} 띠: 쉬는 줄은 채움 없음(재는 색과 바탕이 다르다)`, Object.values(restPx).every((p) => dist(p, hover) > 3), { restPx, hover });
    check(`${tag} 상태 칩 「응답 필요」(승인 요청 줄)`, rest.chipText === "응답 필요", rest.chipText);
    // 가리킴: 줄 단추(제목) 위.
    await page.mouse.move(rest.title.x + Math.min(20, rest.title.width / 2), rest.title.y + rest.title.height / 2);
    await page.waitForTimeout(50);
    const hov = await jobBox(page, id);
    const hovPx = await bandPixels(page, decoder, hov.li, bandPoints(hov));
    check(`${tag} 띠: 가리킴 채움이 네 모서리·컨트롤 층까지(각진 띠)`, bandLit(restPx, hovPx, hover) && hov.extras !== null, { restPx, hovPx, hover });
    check(`${tag} 띠: 줄·줄 단추 반경 0, 단추 채움 = 띠 색(이음매 없음)`, hov.liRadius === "0px" && hov.btnRadius === "0px" && dist(rgb(hov.btnBg), hover) <= 3 && dist(rgb(hov.liBg), hover) <= 3, { li: hov.liRadius, btn: hov.btnRadius, btnBg: hov.btnBg, liBg: hov.liBg });
    check(`${tag} 띠: 가리켜도 줄 높이 그대로`, Math.abs(hov.li.height - rest.li.height) < 0.5, { rest: rest.li.height, hover: hov.li.height });
    check(`${tag} 칩 그릇이 띠 위에 남는다(상태 칩·꼬리표)`, dist(rgb(hov.chipBg), hover) > 3 && dist(rgb(hov.tagBg), hover) > 3, { chip: hov.chipBg, tag: hov.tagBg, band: tokens.hover });
    await shot(page, `5640-hover-${tag}`);
    // 눌림: 줄 단추를 누르는 동안. 뗄 때는 거부 위로 옮겨 떼어 서랍을 열지 않는다(누른 곳과 뗀 곳이 달라 단추의 click이 없다).
    await page.mouse.down();
    await page.waitForTimeout(50);
    const prsPx = await bandPixels(page, decoder, hov.li, bandPoints(hov));
    check(`${tag} 띠: 눌림 채움이 네 모서리·컨트롤 층까지`, bandLit(restPx, prsPx, pressed) && dist(prsPx.tr, hover) > 3, { prsPx, pressed });
    const reject = page.locator(`[data-testid="work-job"]`, { has: page.locator(`[data-job-id="${id}"]`) }).getByTestId("work-job-approval-reject");
    const rb = await reject.boundingBox();
    await page.mouse.move(rb.x + rb.width / 2, rb.y + rb.height / 2);
    await page.mouse.up();
    await page.waitForTimeout(50);
    // 거부 알약 가리킴: 띠는 꺼지고 알약의 가리킴 채움이 바탕과 갈린다. 알약은 오른쪽 안쪽 끝을 잰다(폰 폭의 왼쪽 그림자 밖, 글자 밖).
    const onPill = await jobBox(page, id);
    const pillBg = await reject.evaluate((el) => getComputedStyle(el).backgroundColor);
    const pillPx = await bandPixels(page, decoder, onPill.li, [["pad", 2, 1], ["pill", Math.round(rb.x - onPill.li.x + rb.width - 6), Math.round(rb.y - onPill.li.y + rb.height / 2)]]);
    check(`${tag} 거부를 가리키면 띠는 꺼지고 알약(가리킴 채움)이 남는다`, /rgba\(0, 0, 0, 0\)|transparent/.test(onPill.liBg) && dist(rgb(pillBg), hover) <= 3 && dist(pillPx.pill, hover) <= 3 && dist(pillPx.pill, pillPx.pad) > 3, { liBg: onPill.liBg, pillBg, pillPx });
    console.log(`MEASURE band-${tag}: hover=${tokens.hover} pressed=${tokens.pressed} pill(on hover)=${pillBg} pillPx=${pillPx.pill} padPx=${pillPx.pad}`);
    // 키보드 초점 링: 띠 둘레(줄 단추 자신의 링 없음).
    await page.mouse.move(0, 0);
    await page.locator(`[data-testid="work-job-row"][data-job-id="${id}"]`).focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    const ring = await jobBox(page, id);
    const active = await page.evaluate(() => document.activeElement?.getAttribute("data-job-id") ?? null);
    check(`${tag} 키보드 초점 링: 띠(li) 둘레 2px, 줄 단추 자신은 링 없음`, active === id && ring.liOutline.style === "solid" && ring.liOutline.width === "2px" && ring.btnOutline === "none" && ring.liRadius === "0px", { active, ring: ring.liOutline, btn: ring.btnOutline });
    await shot(page, `5640-focus-ring-${tag}`);
    await page.keyboard.press("Tab");
    const inner = await jobBox(page, id);
    const innerActive = await page.evaluate(() => ({ id: document.activeElement?.getAttribute("data-testid"), outline: getComputedStyle(document.activeElement).outlineStyle }));
    check(`${tag} Tab 승인: 띠 링은 접히고 승인 자신의 링만`, innerActive.id === "work-job-approval-approve" && innerActive.outline === "solid" && inner.liOutline.style === "none", { innerActive, li: inner.liOutline });
  } finally {
    await decoder.close();
  }
}

/** 데스크탑 셸 흉내(명령은 빈 답). 「작업」 화면이 `isDesktop()`으로 가르는 것만 본다 — 실제 WKWebView·A 칸은 runtime-unverified. */
async function installDesktop(page, origin) {
  await page.addInitScript((serverOrigin) => {
    const callbacks = new Map();
    let next = 1;
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() { /* 구독 해제 흉내 */ } };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
      transformCallback(cb) { const id = next++; callbacks.set(id, cb); return id; },
      unregisterCallback(id) { callbacks.delete(id); },
      convertFileSrc: (p) => p,
      async invoke(cmd) {
        if (cmd === "keychain_available") return true;
        if (cmd === "keychain_store_refresh_token") { window.__kc = true; return null; }
        if (cmd === "keychain_refresh_token_handle") return window.__kc ? "shell:00000000000000000000000000000001" : null;
        if (cmd === "keychain_clear_refresh_token") { window.__kc = false; return null; }
        if (cmd === "deep_link_take_pending") return [];
        if (cmd.startsWith("plugin:event|")) return 1;
        return null;
      },
    };
    try { localStorage.setItem("momo.web.server.v1", serverOrigin); } catch { /* 저장소 없는 캡처 */ }
  }, origin);
}

async function openContext(browser, origin, { scheme, viewport, deviceScaleFactor = 1, waiting = [macWaiting.sessionId], noNativeAnchor = false, desktop = false, decision = "ok", server = {}, touch = false }) {
  const state = { waiting: new Set(waiting), boardReads: 0, ledgerReads: 0, decision, decisions: 0, decidedIds: new Set(), decidedRuns: new Map(), decidedRunOrder: [], decidedOrder: [], decidedHow: [], ...server };
  const context = await browser.newContext({ viewport, deviceScaleFactor, colorScheme: scheme, reducedMotion: "reduce", serviceWorkers: "block", locale: "ko-KR", ...(touch ? { hasTouch: true } : {}) });
  await installRoutes(context, state);
  const page = await context.newPage();
  await installRealtime(page);
  if (desktop) await installDesktop(page, origin);
  if (noNativeAnchor) {
    await page.addInitScript(() => {
      const style = document.createElement("style");
      style.textContent = "*, *::before, *::after { overflow-anchor: none !important; }";
      document.addEventListener("DOMContentLoaded", () => document.head.append(style));
    });
  }
  await signIn(page, origin);
  await page.goto(`${origin}/#/work`);
  await page.getByTestId("work-jobs-route").waitFor();
  await page.getByTestId("work-job-row").first().waitFor();
  await page.waitForFunction(() => document.querySelector('[data-section="needsMe"]') !== null || document.querySelectorAll('[data-testid="work-job-row"]').length > 0);
  return { context, page, state };
}

async function scene(browser, origin, scheme, viewport, tag) {
  const { context, page } = await openContext(browser, origin, { scheme, viewport });
  await page.locator('[data-section="needsMe"]').waitFor();
  // 승인 원장(run 줄 재료)이 닿을 때까지.
  await page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-row"]').length === 2);
  check(`${tag} 구간 순서 응답 필요 → 지금 → 끝난 일`, JSON.stringify(await sectionOrder(page)) === JSON.stringify(["needsMe", "now", "done"]), await sectionOrder(page));
  const needs = await rowIdsIn(page, "needsMe");
  check(`${tag} 응답 필요: 서버가 준 맥 세션 + 원장의 run`, JSON.stringify(needs) === JSON.stringify([macWaiting.sessionId, runApproval.runId]), needs);
  const header = (await page.locator('[data-section="needsMe"] h2').innerText()).replace(/\s+/g, " ").trim();
  check(`${tag} 머리글 「응답 필요 2」`, header === "응답 필요 2", header);
  const text = (loc) => loc.innerText().then((t) => t.replace(/\s+/g, " ").trim());
  const job = (rowId) => page.locator('[data-testid="work-job"]', { has: page.locator(`[data-testid="work-job-row"][data-job-id="${rowId}"]`) });
  // 결과 칸 꼬리표: 맥 세션 → 권한 요청(브라우저: 허락할 곳 안내), run → 승인 요청 + 승인·거부.
  const permJob = job(macWaiting.sessionId);
  check(`${tag} 권한 요청 꼬리표`, (await text(permJob.getByTestId("work-job-permission-tag").locator("visible=true").first())) === "권한 요청");
  check(`${tag} 권한 요청 안내(브라우저)`, (await text(permJob.getByTestId("work-job-permission-in-app").locator("visible=true").first())) === "허락은 폰이나 데스크탑 앱에서 보내 주세요");
  check(`${tag} 권한 요청: 브라우저에는 단추 없음`, (await permJob.getByTestId("work-job-permission-open").count()) === 0);
  const runJob = job(runApproval.runId);
  check(`${tag} 승인 요청 꼬리표`, (await text(runJob.getByTestId("work-job-approval-tag").locator("visible=true").first())) === "승인 요청");
  await runJob.getByTestId("work-job-approval-approve").waitFor();
  check(`${tag} 결정자: 승인·거부가 보인다`, (await runJob.getByTestId("work-job-approval-approve").isVisible()) && (await runJob.getByTestId("work-job-approval-reject").isVisible()));
  const nonJob = job(runNonDecider.runId);
  check(`${tag} 비결정자: 단추 없음`, (await nonJob.getByTestId("work-job-approval-approve").count()) === 0);
  check(`${tag} 비결정자: 대기 줄`, (await text(nonJob.getByTestId("work-job-approval-waiting").locator("visible=true").first())) === "관리자의 승인을 기다려요");
  check(`${tag} 비결정자: 카드 링크`, await nonJob.getByTestId("work-job-approval-link").isVisible());
  check(`${tag} 비결정자: 「지금」 맨 위`, (await rowIdsIn(page, "now"))[0] === runNonDecider.runId, await rowIdsIn(page, "now"));
  // 한 작업 = 한 덩어리: 줄 사이 머리카락 선 1px, 컨트롤은 결과 글과 같은 열(왼쪽 끝이 같다).
  const sep = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="work-job"]')).borderBottomWidth);
  check(`${tag} 줄 사이 선 1px`, sep === "1px", sep);
  const align = await runJob.evaluate((li) => {
    const cell = [...li.querySelectorAll('[data-testid="work-job-approval-tag"]')].find((el) => el.getClientRects().length > 0);
    const btn = li.querySelector('[data-testid="work-job-approval-reject"]');
    return Math.round(btn.getBoundingClientRect().left - cell.getBoundingClientRect().left);
  });
  check(`${tag} 승인·거부가 결과 글과 같은 열(왼쪽 끝 차 0px)`, align === 0, align);
  if (viewport.width >= 1280) {
    const heads = await page.evaluate(() => [...document.querySelectorAll('[data-testid="work-jobs-table"] > div[aria-hidden] > span')].map((e) => e.textContent));
    check(`${tag} 열 이름`, JSON.stringify(heads) === JSON.stringify(["작업", "결과", "상태", "작업 시간", "요청 채널"]), heads);
  }
  check(`${tag} 가로 넘침 0`, (await overflowX(page)) === 0, await overflowX(page));
  check(`${tag} 안내·제목 잘림 0`, (await clippedText(page)).length === 0, await clippedText(page));
  await shot(page, `5640-mine-${tag}`);
  // 권한 요청 줄의 상태 칩도 같은 낱말(두 종류 모두 「응답 필요」, 종류는 꼬리표가).
  check(`${tag} 상태 칩 「응답 필요」(권한 요청 줄)`, (await text(permJob.getByTestId("team-board-state"))) === "응답 필요");
  // 수리 3회차 H2: 「응답 필요」는 그 구간의 줄만. 머리글 수 = 「응답 필요」 칩 수(화면 전체), 구간 밖 승인 대기 줄은 「승인 대기」.
  const chipWords = await page.$$eval('[data-testid="team-board-state"]', (els) => els.filter((e) => e.getClientRects().length > 0).map((e) => e.textContent.trim()));
  check(`${tag} 머리글 수 = 「응답 필요」 칩 수`, chipWords.filter((w) => w === "응답 필요").length === 2, chipWords);
  check(`${tag} 비결정자 줄 칩 「승인 대기」`, (await text(nonJob.getByTestId("team-board-state"))) === "승인 대기");
  await bandChecks(page, tag);

  if (viewport.width >= 1280) {
    await page.getByTestId("work-jobs-filter-team").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="work-job-row"]').length === 18);
    check(`${tag} 팀 전체: 구간 없음`, JSON.stringify(await sectionOrder(page)) === JSON.stringify(["now", "done"]), await sectionOrder(page));
    check(`${tag} 팀 전체: 권한 요청 꼬리표 없음`, (await page.getByTestId("work-job-permission-tag").count()) === 0);
    check(`${tag} 팀 전체: 결정 단추 0`, (await page.getByTestId("work-job-approval-approve").count()) + (await page.getByTestId("work-job-approval-reject").count()) === 0);
    const teamApprovalChips = await page.$$eval('[data-testid="work-job-row"][data-approval]', (els) => els.map((e) => e.querySelector('[data-testid="team-board-state"]').textContent.trim()));
    check(`${tag} 팀 전체: 승인 대기 줄의 칩은 「승인 대기」(수리 3회차 H2)`, teamApprovalChips.length === 2 && teamApprovalChips.every((w) => w === "승인 대기"), teamApprovalChips);
    await shot(page, `5640-team-${tag}`);
  }
  await context.close();
}

/** 200% 확대: 1280 창을 200%로 키우면 CSS 폭 640이다. */
async function zoomScene(browser, origin) {
  const { context, page } = await openContext(browser, origin, { scheme: "light", viewport: { width: 640, height: 450 }, deviceScaleFactor: 2 });
  await page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-row"]').length === 2);
  check("zoom200 가로 넘침 0", (await overflowX(page)) === 0, await overflowX(page));
  check("zoom200 안내·제목 잘림 0", (await clippedText(page)).length === 0, await clippedText(page));
  await shot(page, "5640-zoom200-light");
  await bandChecks(page, "zoom200-light");
  await context.close();
}

/**
 * 펼친 줄(서랍이 열림)의 띠와 그 줄의 거부 알약 — 단언 없이 잰 값만 남긴다(planner가 정할 것: 펼침 채움과 보조 알약의 가리킴 채움이
 * 같은 토큰). 캡처 `5640-selected-reject-hover-*`(1440: 목록과 서랍이 함께 선다).
 */
async function selectedScene(browser, origin, scheme) {
  // 1400보다 좁으면 서랍이 목록 자리를 차지한다(`team-board-layout`): 목록과 서랍이 함께 서는 폭에서 잰다.
  const { context, page } = await openContext(browser, origin, { scheme, viewport: { width: 1440, height: 900 } });
  await page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-row"]').length === 2);
  const id = runApproval.runId;
  const decoder = await context.newPage();
  const tokens = await bandTokens(page);
  await page.locator(`[data-testid="work-job-row"][data-job-id="${id}"]`).click();
  await page.waitForFunction((rid) => document.querySelector(`[data-testid="work-job-row"][data-job-id="${rid}"]`)?.getAttribute("aria-expanded") === "true", id);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(100);
  const sel = await jobBox(page, id);
  const selPx = await bandPixels(page, decoder, sel.li, bandPoints(sel));
  check(`selected-${scheme} 펼친 줄: 펼침 채움이 네 모서리·컨트롤 층까지`, allNear(selPx, rgb(tokens.hover)), { selPx, hover: tokens.hover });
  const reject = page.locator(`[data-testid="work-job"]`, { has: page.locator(`[data-job-id="${id}"]`) }).getByTestId("work-job-approval-reject");
  const rb = await reject.boundingBox();
  const pillPoint = (li) => [["pad", 2, 1], ["pill", Math.round(rb.x - li.x + rb.width - 6), Math.round(rb.y - li.y + rb.height / 2)]];
  const restPx = await bandPixels(page, decoder, sel.li, pillPoint(sel.li));
  await page.mouse.move(rb.x + rb.width / 2, rb.y + rb.height / 2);
  await page.waitForTimeout(50);
  const pillBg = await reject.evaluate((el) => getComputedStyle(el).backgroundColor);
  const after = await jobBox(page, id);
  const px = await bandPixels(page, decoder, after.li, pillPoint(after.li));
  console.log(`MEASURE selected-${scheme}: band=${after.liBg} pill(rest)=${restPx.pill} pill(hover)=${pillBg} pillPx=${px.pill} padPx=${px.pad} dist(pill,band)=${dist(px.pill, px.pad).toFixed(2)} dist(hover,rest)=${dist(px.pill, restPx.pill).toFixed(2)}`);
  // 수리 3회차 질문 ② (a): 펼친 줄의 거부 알약을 가리켜도 그릇이 띠와 갈린다(가리킴 채움 = `--surface-pressed`).
  check(`selected-${scheme} 펼친 줄: 가리킨 거부 알약이 띠에 녹지 않는다`, dist(rgb(pillBg), rgb(tokens.pressed)) <= 3 && dist(px.pill, px.pad) > 3, { pillBg, pressed: tokens.pressed, pill: px.pill, band: px.pad });
  await shot(page, `5640-selected-reject-hover-${scheme}`);
  await decoder.close();
  await context.close();
}

/** 줄이 구간을 옮길 때: 보던 줄 이동 px, 캐럿 유지. 브라우저의 스크롤 고정은 끈다(WebKit 흉내). */
async function jumpScene(browser, origin, scheme) {
  const { context, page, state } = await openContext(browser, origin, { scheme, viewport: { width: 900, height: 700 }, noNativeAnchor: true });
  await page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-row"]').length === 2);
  const anchorOff = await page.evaluate(() => getComputedStyle(document.querySelector(".work-jobs-list")).overflowAnchor);
  check(`jump-${scheme} 브라우저 스크롤 고정 꺼짐`, anchorOff === "none", anchorOff);
  // 끝난 일 중간쯤까지 내려 읽는 중. 「지금」의 조용한 맥 세션 줄에 캐럿이 있다(키보드 사용자).
  await page.evaluate(() => {
    const list = document.querySelector(".work-jobs-list");
    list.scrollTop = 0;
  });
  await page.locator(`[data-testid="work-job-row"][data-job-id="${macQuiet.sessionId}"]`).focus();
  // 「끝난 일」까지 내려 읽는 중: 바뀌는 줄(지금 → 응답 필요)은 모두 화면 위에 있다. 보던 줄 = 화면 맨 위에 온전히 보이는 첫 줄.
  const watched = await page.evaluate((target) => {
    const list = document.querySelector(".work-jobs-list");
    const row = document.querySelector(`[data-testid="work-job-row"][data-job-id="${target}"]`);
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    list.dispatchEvent(new Event("scroll"));
    return target;
  }, doneRows[2].runId);
  await page.waitForTimeout(100);
  const before = await page.evaluate((rowId) => {
    const list = document.querySelector(".work-jobs-list");
    const row = document.querySelector(`[data-testid="work-job-row"][data-job-id="${rowId}"]`);
    return { top: row.getBoundingClientRect().top - list.getBoundingClientRect().top, scrollTop: list.scrollTop };
  }, watched);
  check(`jump-${scheme} 바뀌는 줄은 화면 위에 있다`, before.scrollTop > 0 && Math.abs(before.top) < 1, before);
  await shot(page, `5640-jump-before-${scheme}`);
  // 서버: 조용하던 맥 세션에 권한 요청이 생겼다. 31초 뒤 창에 돌아온 사람(가시성 변화)이 다시 읽게 한다
  // (실시간 신호 `approval.requested`의 다시 읽기는 jsdom 시험이 잰다 — 같은 다시 그리기 길이다).
  const reads = state.boardReads;
  state.waiting.add(macQuiet.sessionId);
  await page.evaluate(() => {
    window.__capture5640Advance(31_000);
    window.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForFunction((rowId) => document.querySelector(`[data-section="needsMe"] [data-job-id="${rowId}"]`) !== null, macQuiet.sessionId);
  check(`jump-${scheme} 다시 읽음`, state.boardReads > reads, { reads, now: state.boardReads });
  await page.waitForTimeout(100);
  const after = await page.evaluate((rowId) => {
    const list = document.querySelector(".work-jobs-list");
    const row = document.querySelector(`[data-testid="work-job-row"][data-job-id="${rowId}"]`);
    const active = document.activeElement;
    return {
      top: row.getBoundingClientRect().top - list.getBoundingClientRect().top,
      scrollTop: list.scrollTop,
      activeId: active?.getAttribute("data-job-id") ?? active?.tagName ?? null,
    };
  }, watched);
  const moved = Math.round((after.top - before.top) * 100) / 100;
  check(`jump-${scheme} 보던 줄 이동 0px`, moved === 0, { before, after, moved });
  check(`jump-${scheme} 캐럿이 옮긴 줄을 따라감`, after.activeId === macQuiet.sessionId, after.activeId);
  await shot(page, `5640-jump-after-${scheme}`);
  console.log(`MEASURE jump-${scheme}: before.top=${before.top} after.top=${after.top} moved=${moved}px scrollTop ${before.scrollTop}→${after.scrollTop}`);
  await context.close();
}

/** 데스크탑 셸 흉내: 권한 요청 줄의 「열어서 답하기」(내용 없는 허락 단추는 없다). */
async function desktopScene(browser, origin, scheme) {
  const { context, page } = await openContext(browser, origin, { scheme, viewport: { width: 1280, height: 800 }, desktop: true });
  await page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-row"]').length === 2);
  const open = page.getByTestId("work-job-permission-open");
  check(`desktop-${scheme} 「열어서 답하기」 하나`, (await open.count()) === 1 && (await open.innerText()).trim() === "열어서 답하기");
  check(`desktop-${scheme} 권한 요청: 안내 줄 없음`, (await page.getByTestId("work-job-permission-in-app").locator("visible=true").count()) === 0);
  check(`desktop-${scheme} 가로 넘침 0`, (await overflowX(page)) === 0, await overflowX(page));
  await shot(page, `5640-desktop-${scheme}`);
  await open.click();
  // 격자가 `agent=`를 읽고 주소에서 걷을 수 있어 「터미널 보기로 갔다」를 잰다(같은 길의 jsdom 시험이 `agent=`까지 잰다).
  const landed = await page.waitForFunction(() => (window.location.href.includes("view=terminals") ? window.location.href : null)).then((h) => h.jsonValue()).catch(async () => page.evaluate(() => window.location.href));
  check(`desktop-${scheme} 「열어서 답하기」 → 그 세션의 A 칸(터미널 보기)`, String(landed).includes("view=terminals"), landed);
  await context.close();
}

/** 결정 중(답을 붙잡음) → 「보내는 중」, 결정 실패(500) → 단추 자리의 한 줄, 단추는 남는다. */
async function decideScene(browser, origin, scheme) {
  for (const mode of ["hold", "fail"]) {
    const { context, page, state } = await openContext(browser, origin, { scheme, viewport: { width: 1280, height: 800 }, decision: mode });
    await page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-row"]').length === 2);
    const approve = page.getByTestId("work-job-approval-approve");
    // 키보드만으로: 그 줄 단추에서 Tab 한 번 = 승인, 두 번 = 거부. 보이는 차례와 읽는 차례가 같다.
    await page.locator(`[data-testid="work-job-row"][data-job-id="${runApproval.runId}"]`).focus();
    const active = () => page.evaluate(() => ({ id: document.activeElement?.getAttribute("data-testid"), visible: document.activeElement?.matches(":focus-visible") ?? false }));
    await page.keyboard.press("Tab");
    const first = await active();
    await page.keyboard.press("Tab");
    const second = await active();
    check(`decide-${mode}-${scheme} 키보드: 줄 → Tab 승인 → Tab 거부(초점 링 보임)`, first.id === "work-job-approval-approve" && second.id === "work-job-approval-reject" && second.visible, { first, second });
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    if (mode === "hold") {
      await page.waitForFunction(() => document.querySelector('[data-testid="work-job-approval-approve"]')?.textContent === "보내는 중");
      check(`decide-hold-${scheme} 「보내는 중」·aria-disabled`, (await approve.getAttribute("aria-disabled")) === "true");
      await page.keyboard.press("Enter");
      check(`decide-hold-${scheme} 두 번 나가지 않는다`, state.decisions === 1, state.decisions);
      await shot(page, `5640-deciding-${scheme}`);
    } else {
      await page.getByTestId("work-job-approval-error").waitFor();
      check(`decide-fail-${scheme} 실패 줄은 alert`, (await page.getByTestId("work-job-approval-error").getAttribute("role")) === "alert");
      check(`decide-fail-${scheme} 단추는 남는다`, (await approve.innerText()).trim() === "승인");
      check(`decide-fail-${scheme} 가로 넘침 0`, (await overflowX(page)) === 0, await overflowX(page));
      await shot(page, `5640-decide-failed-${scheme}`);
    }
    await context.close();
  }
}

// ---- 같은 자리 두 번 누름 (수리 3회차 H1) -----------------------------------------------------------------------------------

/** 그 점 밑에 무엇이 있나: 결정 단추면 어느 줄의 무엇인지. */
const underPoint = (page, x, y) =>
  page.evaluate(([px, py]) => {
    const el = document.elementFromPoint(px, py);
    const decision = el?.closest("[data-decision]");
    const job = el?.closest('[data-testid="work-job"]')?.querySelector('[data-testid="work-job-row"]')?.getAttribute("data-job-id") ?? null;
    return { decision: decision?.getAttribute("data-decision") ?? null, job, testid: el?.closest("[data-testid]")?.getAttribute("data-testid") ?? null };
  }, [x, y]);
const approveCenter = async (page, rowId) => {
  const box = await page.locator('[data-testid="work-job"]', { has: page.locator(`[data-job-id="${rowId}"]`) }).getByTestId("work-job-approval-approve").boundingBox();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};
/** 수리 4회차: 구간이 선 뒤의 새 요청은 머리의 「새 요청 n · 보기」로만 선다. 그 단추가 섰는지 · 누르기. */
const revealShown = (page) => page.evaluate(() => document.querySelector('[data-testid="work-jobs-reveal-new"]')?.textContent ?? null);
const revealNew = async (page) => {
  const before = await page.evaluate(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job"]').length);
  const box = await page.getByTestId("work-jobs-reveal-new").boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForFunction((n) => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job"]').length > n, before, { timeout: 5000, polling: "raf" });
  await sleep(150);
};
const twoDecidersReady = (page) =>
  page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-approval-approve"]').length === 2, null, { timeout: 15_000 });

/**
 * 결정자 줄 둘(맨 위, scrollTop 0)에서 A의 「승인」을 누르고 포인터를 움직이지 않은 채 같은 자리를 한 번 더 누른다(검수 1회차 재현).
 * 서버 왕복(결정 POST·원장·목록 GET) 40·100·300ms × 두 번째 누름 +250·+600·+1600ms. 나간 결정은 1건이어야 한다.
 */
async function doublePressScene(browser, origin, viewport) {
  for (const roundTripMs of [40, 100, 300]) {
    for (const gapMs of [250, 600, 1600]) {
      const tag = `double-${viewport.width}-rt${roundTripMs}-gap${gapMs}`;
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, server: { twoDeciders: true, decisionDelayMs: roundTripMs, roundTripMs } });
      await twoDecidersReady(page);
      await sleep(300);
      const a = await approveCenter(page, runApproval.runId);
      await page.mouse.move(a.x, a.y);
      await page.mouse.down();
      await page.mouse.up();
      await sleep(gapMs);
      const under = await underPoint(page, a.x, a.y);
      await page.mouse.down();
      await page.mouse.up();
      await sleep(Math.max(900, roundTripMs * 3));
      check(`${tag} 같은 자리 두 번 누름 → 나간 결정 1건(A)`, state.decisions === 1 && state.decidedOrder[0] === approvals[0].id, { decisions: state.decisions, order: state.decidedOrder.map((x) => x.slice(-2)), under });
      if (roundTripMs === 100 && gapMs === 600) {
        const held = await page.evaluate((rid) => {
          const li = document.querySelector(`[data-testid="work-job-row"][data-job-id="${rid}"]`).closest('[data-testid="work-job"]');
          return { section: li.closest("[data-section]").getAttribute("data-section"), receipt: li.querySelector('[data-testid="work-job-approval-settled"]')?.textContent?.trim() ?? null };
        }, runApproval.runId);
        check(`${tag} 결정한 줄은 영수증을 보인 채 그 자리(포인터가 구간 안)`, held.section === "needsMe" && held.receipt === "승인을 기록했어요.", { ...held, under });
        await shot(page, `5640-decided-held-${viewport.width}-light`);
      }
      await context.close();
    }
  }
}

/** 결정 직후의 줄(영수증, 그 자리) 캡처: 어둡게 1280·390. 밝게는 `doublePressScene`이 찍는다. */
async function heldShot(browser, origin, viewport) {
  const { context, page, state } = await openContext(browser, origin, { scheme: "dark", viewport, server: { twoDeciders: true, decisionDelayMs: 100, roundTripMs: 100 } });
  await twoDecidersReady(page);
  const a = await approveCenter(page, runApproval.runId);
  await page.mouse.move(a.x, a.y);
  await page.mouse.click(a.x, a.y);
  await page.waitForFunction(() => document.querySelector('[data-testid="work-job-approval-settled"]') !== null);
  await sleep(400);
  const held = await page.evaluate((rid) => document.querySelector(`[data-section="needsMe"] [data-job-id="${rid}"]`) !== null, runApproval.runId);
  check(`held-${viewport.width}-dark 결정한 줄이 영수증과 함께 그 자리`, held && state.decisions === 1, { held, decisions: state.decisions });
  await shot(page, `5640-decided-held-${viewport.width}-dark`);
  await context.close();
}

/** Enter 연타: A의 「승인」에 초점을 두고 Enter를 거듭 친다. 나간 결정 1건, 초점은 다음 줄의 단추가 아니다. */
async function enterRepeatScene(browser, origin) {
  for (const roundTripMs of [40, 100, 300]) {
    const tag = `enter-repeat-rt${roundTripMs}`;
    const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: 800 }, server: { twoDeciders: true, decisionDelayMs: roundTripMs, roundTripMs } });
    await twoDecidersReady(page);
    await page.mouse.move(0, 0);
    await page.locator('[data-testid="work-job"]', { has: page.locator(`[data-job-id="${runApproval.runId}"]`) }).getByTestId("work-job-approval-approve").focus();
    const t0 = Date.now();
    for (const at of [0, 120, 320, 700, 1500]) {
      await sleep(Math.max(0, at - (Date.now() - t0)));
      await page.keyboard.press("Enter");
    }
    await sleep(900);
    const focus = await page.evaluate(() => ({ testid: document.activeElement?.getAttribute("data-testid") ?? null, job: document.activeElement?.closest('[data-testid="work-job"]')?.querySelector('[data-testid="work-job-row"]')?.getAttribute("data-job-id") ?? null }));
    check(`${tag} Enter 연타 → 나간 결정 1건, 초점은 결정 단추가 아니다`, state.decisions === 1 && focus.testid !== "work-job-approval-approve" && focus.testid !== "work-job-approval-reject", { decisions: state.decisions, focus });
    await context.close();
  }
}

/**
 * 결정 없이 줄이 포인터 밑에서 움직일 때: (a) 원장이 늦게 와서 「지금」의 줄이 「응답 필요」로 올라오고 카드 링크 자리에 「승인」이 선다,
 * (b) 서버의 「못 한다」가 늦게 와서 A가 빠지고 A의 「승인」 자리에 B의 「승인」이 선다. 포인터를 움직이지 않은 누름은 결정이 아니고,
 * 포인터를 움직인 뒤의 누름은 결정이다(보호가 모든 누름을 막지 않는다).
 */
async function shiftGuardScene(browser, origin) {
  // (a) 늦은 원장. 원장이 온 뒤 A의 「승인」이 설 점을 같은 픽스처의 다른 창에서 먼저 재고(배치는 같은 자료면 같다), 포인터를 그 점에
  // 둔 채 원장이 늦게 오게 한다.
  {
    const probe = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: 800 }, server: { twoDeciders: true } });
    await twoDecidersReady(probe.page);
    const { x, y } = await approveCenter(probe.page, runApproval.runId);
    await probe.context.close();
    const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: 800 }, server: { twoDeciders: true, ledgerDelayMs: 2500 } });
    await page.waitForFunction((rid) => document.querySelector(`[data-section="now"] [data-job-id="${rid}"]`) !== null, runApproval.runId);
    const before = await underPoint(page, x, y);
    await page.mouse.move(x, y);
    await twoDecidersReady(page);
    const under = await underPoint(page, x, y);
    await page.mouse.down();
    await page.mouse.up();
    await sleep(400);
    check("late-ledger 원장 전에는 결정 단추가 아닌 점에 결정 단추가 선다(재현 조건)", before.decision === null && under.decision === "approve" && under.job === runApproval.runId, { before, under });
    check("late-ledger 링크 자리에 선 결정 단추: 움직이지 않은 누름은 결정이 아니다", state.decisions === 0, { under, decisions: state.decisions });
    await page.mouse.move(x + 8, y);
    await page.mouse.move(x, y);
    const again = await underPoint(page, x, y);
    await page.mouse.down();
    await page.mouse.up();
    await sleep(400);
    check("late-ledger 포인터를 움직인 뒤의 누름은 결정이다", again.decision !== null && state.decisions === 1, { again, decisions: state.decisions });
    console.log(`MEASURE late-ledger: under=${JSON.stringify(under)} after-move=${JSON.stringify(again)} decisions=${state.decisions}`);
    await context.close();
  }
  // (b) 늦은 서버 거절
  {
    const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: 800 }, server: { twoDeciders: true, progress: { aCanDecide: false }, progressDelayMs: 1500 } });
    await twoDecidersReady(page);
    // 포인터를 A가 빠지면 B의 「승인」이 올 점에 둔다: B는 A의 줄 자리로 올라온다(그 위의 줄은 그대로).
    const tops = await page.evaluate((ids) => ids.map((rid) => document.querySelector(`[data-testid="work-job-row"][data-job-id="${rid}"]`).closest('[data-testid="work-job"]').getBoundingClientRect().top), [runApproval.runId, runApproval2.runId]);
    const b = await approveCenter(page, runApproval2.runId);
    const a = { x: b.x, y: tops[0] + (b.y - tops[1]) };
    await page.mouse.move(a.x, a.y);
    await page.waitForFunction((rid) => document.querySelector(`[data-section="needsMe"] [data-job-id="${rid}"]`) === null, runApproval.runId, { timeout: 10_000 });
    const under = await underPoint(page, a.x, a.y);
    await page.mouse.down();
    await page.mouse.up();
    await sleep(400);
    check("late-refusal A가 빠진 자리에 B의 「승인」이 선다(재현 조건)", under.decision === "approve" && under.job === runApproval2.runId, under);
    check("late-refusal A가 빠진 자리: 움직이지 않은 누름은 결정이 아니다", state.decisions === 0, { under, decisions: state.decisions });
    await page.mouse.move(a.x + 8, a.y);
    await page.mouse.move(a.x, a.y);
    const again = await underPoint(page, a.x, a.y);
    await page.mouse.down();
    await page.mouse.up();
    await sleep(400);
    check("late-refusal 포인터를 움직인 뒤의 누름은 결정이다", again.decision !== null && state.decisions === 1, { again, decisions: state.decisions });
    console.log(`MEASURE late-refusal: under=${JSON.stringify(under)} after-move=${JSON.stringify(again)} decisions=${state.decisions}`);
    await context.close();
  }
}

// ---- 결정 × 입력 × 손떨림 × 간격 (수리 4회차, 검수 2회차 H1의 표) ----------------------------------------------------------

const decisionCenter = async (page, rowId, which) => {
  const box = await page.locator('[data-testid="work-job"]', { has: page.locator(`[data-job-id="${rowId}"]`) }).getByTestId(`work-job-approval-${which}`).boundingBox();
  return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
};

/**
 * 결정자 줄 둘(맨 위, scrollTop 0)에서 A를 승인 또는 거부하고, 같은 점(손떨림 0·1px)을 간격 뒤 한 번 더 누른다. 마우스는 Playwright 마우스,
 * 터치는 CDP `Input.dispatchTouchEvent`(손떨림이면 `touchMove` 1px, Chromium만). 서버는 실제처럼(거부 → run 끝남). 나간 결정은 1건이어야 한다.
 */
async function matrixScene(browser, origin, engine) {
  // 수리 5회차: WebKit 터치(`touchscreen.tap`, 손떨림은 둘째 탭을 옮김)와 +600ms를 더해 검수 r3의 96장면 표와 같은 칸.
  const inputs = ["mouse", "touch"];
  const summary = [];
  for (const which of ["approve", "reject"]) {
    for (const input of inputs) {
      for (const jitter of [0, 1]) {
        for (const gapMs of [250, 600, 1100, 1600, 2500, 4000]) {
          const tag = `matrix-${engine}-${which}-${input}-jit${jitter}-gap${gapMs}`;
          const viewport = input === "touch" ? { width: 390, height: 844 } : { width: 1280, height: 800 };
          const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, touch: input === "touch", server: { twoDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
          await twoDecidersReady(page);
          // 원장이 와서 줄이 막 올라온 1초(막기)가 지나 자리가 가라앉은 뒤, 사람이 본 단추를 누른다.
          await settle(page);
          const a = await decisionCenter(page, runApproval.runId, which);
          const cdp = input === "touch" && engine === "chromium" ? await context.newCDPSession(page) : null;
          const press = async (dx) => {
            if (cdp) {
              await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: a.x, y: a.y, id: 1 }] });
              if (dx > 0) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: a.x + dx, y: a.y + dx, id: 1 }] });
              await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            } else if (input === "touch") {
              await page.touchscreen.tap(a.x + dx, a.y + dx);
            } else {
              if (dx > 0) await page.mouse.move(a.x + dx, a.y + dx);
              await page.mouse.down();
              await page.mouse.up();
            }
          };
          if (input === "mouse") await page.mouse.move(a.x, a.y);
          await press(0);
          await sleep(gapMs);
          const under = await underPoint(page, a.x + jitter, a.y + jitter);
          await press(jitter);
          await sleep(900);
          const ok = state.decisions === 1 && state.decidedHow[0] === (which === "approve");
          check(`${tag} 나간 결정 1건(A ${which})`, ok, { decisions: state.decisions, how: state.decidedHow, under });
          summary.push(`${which}/${input}/jit${jitter}/+${gapMs}=${state.decisions}`);
          await context.close();
        }
      }
    }
  }
  console.log(`MEASURE matrix-${engine}: ${summary.join(" ")}`);
}

/** 거부한 줄의 영수증(그 자리, 결정된 모습만) 캡처: 1280·390 × 밝게·어둡게. */
async function rejectReceiptScene(browser, origin, scheme, viewport) {
  const tag = `reject-held-${viewport.width}-${scheme}`;
  const { context, page, state } = await openContext(browser, origin, { scheme, viewport, server: { twoDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
  await twoDecidersReady(page);
  await sleep(1100);
  const a = await decisionCenter(page, runApproval.runId, "reject");
  await page.mouse.move(a.x, a.y);
  await page.mouse.click(a.x, a.y);
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="work-job-approval-settled"]')].some((e) => e.getClientRects().length > 0));
  await sleep(500);
  const held = await page.evaluate((rid) => {
    const li = document.querySelector(`[data-testid="work-job-row"][data-job-id="${rid}"]`).closest('[data-testid="work-job"]');
    const visible = (sel) => [...li.querySelectorAll(sel)].filter((e) => e.getClientRects().length > 0).map((e) => e.textContent.trim());
    return {
      section: li.closest("[data-section]").getAttribute("data-section"),
      receipt: visible('[data-testid="work-job-approval-settled"]')[0] ?? null,
      tags: visible('[data-testid="work-job-approval-tag"]').length,
      notes: visible('[data-testid="work-job-approval-note"]').length,
      buttons: li.querySelectorAll("[data-decision]").length,
      head: document.querySelector('[data-section="needsMe"] h2')?.innerText.replace(/\s+/g, " ").trim(),
    };
  }, runApproval.runId);
  check(`${tag} 거부한 줄은 끝났어도 「응답 필요」의 그 자리에 영수증만`, held.section === "needsMe" && held.receipt === "거부를 기록했어요." && held.tags === 0 && held.notes === 0 && held.buttons === 0 && state.decidedHow[0] === false, held);
  check(`${tag} 가로 넘침 0`, (await overflowX(page)) === 0, await overflowX(page));
  await shot(page, `5640-${tag}`);
  await context.close();
}

// ---- 수리 5회차 (검수 3회차 H1·M2·M3) -----------------------------------------------------------------------------------------

/** 터치 누름: Chromium은 CDP 터치(손떨림이면 `touchMove` 1px), WebKit은 `touchscreen.tap`. */
async function touchTapper(context, page, engine) {
  const cdp = engine === "chromium" ? await context.newCDPSession(page) : null;
  return async (x, y) => {
    x = Math.round(x);
    y = Math.round(y);
    if (cdp) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + 1, y: y + 1, id: 1 }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else await page.touchscreen.tap(x, y);
  };
}
/**
 * 줄 자리가 가라앉을 때까지 기다린다: A의 「승인」 자리가 1.2초 동안 그대로일 때까지(최대 8초). 원장이 와서 줄이 막 선 1초 안의 누름은
 * 막기가 삼키는 것이 맞다(단추가 선 때부터 1초) — 사람이 자리를 본 뒤의 누름을 재려고 기다린다. (#5700 앞에는 가짜 소켓이 연결되지 않아
 * 약 0.9초 뒤 목록 위에 「연결 중…」 띠가 서며 목록이 45px 내려갔다. #5700 뒤로는 띠가 서지 않는다 — #5712에서 30회 표본 0회.)
 */
async function settle(page, rowId = runApproval.runId) {
  const t0 = Date.now();
  let last = "";
  let since = Date.now();
  while (Date.now() - t0 < 8000) {
    const at = await page.evaluate((rid) => {
      const b = document.querySelector(`[data-job-id="${rid}"]`)?.closest('[data-testid="work-job"]')?.querySelector("[data-decision]");
      const r = b?.getBoundingClientRect();
      return r ? `${Math.round(r.left)},${Math.round(r.top)}` : "none";
    }, rowId);
    if (at !== last) {
      last = at;
      since = Date.now();
    } else if (Date.now() - since >= 1200) return;
    await sleep(100);
  }
}
const mousePress = async (page, x, y) => {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.up();
};

/**
 * 터치 탭 세 번 이상이 5~9px 흩어질 때(검수 3회차 H1의 12장면): 0.7초×3 · 0.5초×4 · 0.35초×6 × 승인·거부. 붙든 줄 상자 안의 탭은 「다른
 * 곳」이 아니라 A만 결정된다(나간 결정 1건).
 */
async function scatterScene(browser, origin, engine) {
  const summary = [];
  for (const which of ["approve", "reject"]) {
    for (const [name, offsets, every] of [["3x700", [0, 8, -8], 700], ["4x500", [0, 9, -8, 7], 500], ["6x350", [0, 8, -7, 5, 9, -6], 350]]) {
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 390, height: 844 }, touch: true, server: { twoDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
      await twoDecidersReady(page);
      await settle(page);
      const tap = await touchTapper(context, page, engine);
      const a = await decisionCenter(page, runApproval.runId, which);
      const t0 = Date.now();
      for (let i = 0; i < offsets.length; i++) {
        await sleep(Math.max(0, i * every - (Date.now() - t0)));
        await tap(a.x + offsets[i], a.y + (i % 2 ? 3 : -2));
      }
      await sleep(1200);
      check(`scatter-${engine}-${which}-${name} 흩어진 탭 → 나간 결정 1건(A)`, state.decisions === 1 && state.decidedOrder[0] === approvals[0].id, { decisions: state.decisions, order: state.decidedOrder.map((x) => x.slice(-2)) });
      summary.push(`${which}/${name}=${state.decisions}`);
      await context.close();
    }
  }
  console.log(`MEASURE scatter-${engine}: ${summary.join(" ")}`);
}

/** 터치로 서로 다른 세 줄을 차례로 결정(각 줄의 지금 「승인」 자리를 누름): 0.5·1.0·1.5초 간격 모두 3건 — 막기가 모든 탭을 삼키지 않는다. */
async function threeRowsScene(browser, origin, engine) {
  const summary = [];
  for (const gapMs of [500, 1000, 1500]) {
    const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 390, height: 1500 }, touch: true, server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    await page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-approval-approve"]').length === 3, null, { timeout: 15_000 });
    await settle(page);
    const tap = await touchTapper(context, page, engine);
    for (const rid of [runApproval.runId, runApproval2.runId, runApproval3.runId]) {
      const c = await decisionCenter(page, rid, "approve");
      await tap(c.x, c.y);
      await sleep(gapMs);
    }
    await sleep(600);
    check(`three-rows-${engine}-gap${gapMs} 세 줄 차례로 → 3건`, state.decisions === 3, { decisions: state.decisions, order: state.decidedOrder.map((x) => x.slice(-2)) });
    summary.push(`gap${gapMs}=${state.decisions}`);
    await context.close();
  }
  console.log(`MEASURE three-rows-${engine}: ${summary.join(" ")}`);
}

/**
 * #5712(검수 4회차 M2): 마우스로 A를 결정하고 마우스는 그대로 둔 채 손가락으로 그 점을 ±8px 흩어 네 번(+500·+1000·+1700·+2600ms).
 * 터치가 끝나며 오는 `pointerleave`가 마우스 자리를 지우면 A가 1.2초에 놓여 B가 그 점에 서고 다음 탭이 B를 결정했다. 나간 결정 1건.
 */
async function mixedScene(browser, origin, engine) {
  const summary = [];
  for (const which of ["approve", "reject"]) {
    const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: 800 }, touch: true, server: { twoDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    await twoDecidersReady(page);
    await settle(page);
    const tap = await touchTapper(context, page, engine);
    const a = await decisionCenter(page, runApproval.runId, which);
    await mousePress(page, a.x, a.y);
    const t0 = Date.now();
    const unders = [];
    for (const [dx, dy, at] of [[8, 3, 500], [-8, -2, 1000], [7, 3, 1700], [0, 0, 2600]]) {
      await sleep(Math.max(0, at - (Date.now() - t0)));
      const under = await underPoint(page, a.x + dx, a.y + dy);
      unders.push(`${(under.job ?? "-").slice(-2)}/${under.decision ?? under.testid}`);
      await tap(a.x + dx, a.y + dy);
    }
    await sleep(900);
    check(`mixed-${engine}-${which} 마우스 결정 → 손가락 ±8px 네 번 → 나간 결정 1건(A ${which})`, state.decisions === 1 && state.decidedHow[0] === (which === "approve"), { decisions: state.decisions, order: state.decidedOrder.map((x) => x.slice(-2)), unders });
    summary.push(`${which}=${state.decisions}(${unders.join(",")})`);
    await context.close();
  }
  // 마우스가 목록을 떠나 A가 놓이고 B가 그 점에 선 뒤 1초 안의 손가락 ±8px 두 번: 마우스 표지도 손가락 누름은 누른 단추의 상자로 잰다.
  for (const which of ["approve", "reject"]) {
    const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: 800 }, touch: true, server: { twoDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    await twoDecidersReady(page);
    await settle(page);
    const tap = await touchTapper(context, page, engine);
    const a = await decisionCenter(page, runApproval.runId, which);
    await mousePress(page, a.x, a.y);
    await sleep(300);
    await page.mouse.move(640, 30);
    // #5738: 줄은 빠지지 않는다 — 마우스가 떠나고 1.5초 뒤에도 그 점은 A의 결과 줄이다(앞 판은 여기서 B가 올라오길 기다렸다).
    await sleep(1500);
    const stayed = await underPoint(page, a.x, a.y);
    check(`mixed-left-${engine}-${which} 마우스가 떠나도 그 점은 A의 결과 줄`, stayed.job === runApproval.runId && stayed.decision === null, stayed);
    await tap(a.x + 8, a.y + 3);
    await sleep(350);
    await tap(a.x - 8, a.y - 2);
    await sleep(900);
    check(`mixed-left-${engine}-${which} 마우스 결정 → 목록 밖 → B가 선 지 1초 안 손가락 ±8px 두 번 → 나간 결정 1건(A ${which})`, state.decisions === 1 && state.decidedHow[0] === (which === "approve"), { decisions: state.decisions, order: state.decidedOrder.map((x) => x.slice(-2)) });
    summary.push(`left/${which}=${state.decisions}`);
    await context.close();
  }
  console.log(`MEASURE mixed-${engine}: ${summary.join(" ")}`);
}

/**
 * #5712(검수 4회차 M1): 터치로 세 줄을 차례로, **줄 높이가 같은** 1280과 390(셋째 단추의 가운데에서 10px 아래 = 둘째 상자와 겹친 쪽).
 * 앞 줄이 놓이면 셋째 줄이 둘째를 누른 자리로 올라와 「붙든 동안 같은 자리」에 끝없이 막혔다. 간격과 상관없이 3건.
 */
async function threeRowsEvenScene(browser, origin, engine) {
  const summary = [];
  for (const [name, viewport, dy] of [["1280", { width: 1280, height: 900 }, 0], ["390", { width: 390, height: 1500 }, 10]]) {
    for (const gapMs of [500, 1500, 2500]) {
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, touch: true, server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
      await page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-approval-approve"]').length === 3, null, { timeout: 15_000 });
      await settle(page);
      const tap = await touchTapper(context, page, engine);
      for (const [i, rid] of [runApproval.runId, runApproval2.runId, runApproval3.runId].entries()) {
        const c = await decisionCenter(page, rid, "approve");
        await tap(c.x, c.y + (i === 2 ? dy : 0));
        await sleep(gapMs);
      }
      await sleep(600);
      check(`three-even-${engine}-${name}-gap${gapMs} 터치로 세 줄 차례로(줄 높이 같음) → 3건`, state.decisions === 3, { decisions: state.decisions, order: state.decidedOrder.map((x) => x.slice(-2)) });
      summary.push(`${name}/gap${gapMs}=${state.decisions}`);
      await context.close();
    }
  }
  console.log(`MEASURE three-even-${engine}: ${summary.join(" ")}`);
}

/**
 * #5712(검수 4회차 M1의 ㉡): A를 결정하고 1.6초 뒤 B를 결정한 다음, B를 누른 자리(5px 옆)를 +250·+600·+1300·+2500·+4000ms에 다시.
 * 셋째 줄을 살리는 수리가 이 보호를 풀면 안 된다 — 나간 결정은 A·B 2건이고 그 점 밑은 늘 B의 영수증.
 */
async function repressSecondScene(browser, origin, engine) {
  const summary = [];
  for (const [name, viewport] of [["1280", { width: 1280, height: 900 }], ["390", { width: 390, height: 1500 }]]) {
    for (const which of ["approve", "reject"]) {
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, touch: true, server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
      await page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-approval-approve"]').length === 3, null, { timeout: 15_000 });
      await settle(page);
      const tap = await touchTapper(context, page, engine);
      const a = await decisionCenter(page, runApproval.runId, which);
      await tap(a.x, a.y);
      await sleep(1600);
      const b = await decisionCenter(page, runApproval2.runId, which);
      await tap(b.x, b.y);
      const t0 = Date.now();
      const unders = [];
      for (const at of [250, 600, 1300, 2500, 4000]) {
        await sleep(Math.max(0, at - (Date.now() - t0)));
        const under = await underPoint(page, b.x + 5, b.y + 3);
        unders.push(`${(under.job ?? "-").slice(-2)}/${under.decision ?? under.testid}`);
        await tap(b.x + 5, b.y + 3);
      }
      await sleep(900);
      const onReceipt = unders.every((u) => u === `${runApproval2.runId.slice(-2)}/work-job-approval-settled`);
      check(`repress-second-${engine}-${name}-${which} A → B → B 자리 다시 다섯 번 → 나간 결정 2건(A·B), 그 점 밑은 B의 영수증`, state.decisions === 2 && onReceipt, { decisions: state.decisions, order: state.decidedOrder.map((x) => x.slice(-2)), unders });
      summary.push(`${name}/${which}=${state.decisions}${onReceipt ? "" : `(${unders.join(",")})`}`);
      await context.close();
    }
  }
  console.log(`MEASURE repress-second-${engine}: ${summary.join(" ")}`);
}

/**
 * 실제 서버 순서(결정한 run이 맨 앞)에서 **아래 줄 B**를 결정하고 같은 점을 다시 누른다(검수 3회차 `k`): 붙든 동안 칸 순서가 그대로라
 * A의 단추가 B의 칸으로 내려오지 않는다 — 나간 결정 1건, 구간 순서 그대로.
 */
async function bottomRowScene(browser, origin) {
  const summary = [];
  for (const input of ["mouse", "touch"]) {
    for (const which of ["approve", "reject"]) {
      for (const gapMs of [600, 1600, 2500]) {
        const touch = input === "touch";
        const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: touch ? { width: 390, height: 1100 } : { width: 1280, height: 800 }, touch, server: { twoDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
        await twoDecidersReady(page);
        await settle(page);
        const before = await rowIdsIn(page, "needsMe");
        const b = await decisionCenter(page, runApproval2.runId, which);
        const tap = touch ? await touchTapper(context, page, "chromium") : null;
        if (tap) await tap(b.x, b.y);
        else await mousePress(page, b.x, b.y);
        await sleep(gapMs);
        const mid = await rowIdsIn(page, "needsMe");
        if (tap) await tap(b.x, b.y);
        else await mousePress(page, b.x, b.y);
        await sleep(900);
        const ok = state.decisions === 1 && state.decidedOrder[0] === approval2.id && JSON.stringify(mid) === JSON.stringify(before);
        check(`bottom-row-${input}-${which}-gap${gapMs} 아래 줄 결정 → 1건, 칸 순서 그대로`, ok, { decisions: state.decisions, before, mid });
        summary.push(`${input}/${which}/+${gapMs}=${state.decisions}`);
        await context.close();
      }
    }
  }
  console.log(`MEASURE bottom-row: ${summary.join(" ")}`);
}

/** 승인한 run이 곧바로 끝나는 서버(`finishOnApprove`): 같은 점 다시 누름 +600·+1600·+2500·+4000ms × 마우스·터치 → 1건, 영수증이 그 칸에. */
async function finishOnApproveScene(browser, origin) {
  const summary = [];
  for (const input of ["mouse", "touch"]) {
    for (const gapMs of [600, 1600, 2500, 4000]) {
      const touch = input === "touch";
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 800 }, touch, server: { twoDeciders: true, finishOnApprove: true, decisionDelayMs: 60, roundTripMs: 60 } });
      await twoDecidersReady(page);
      await settle(page);
      const a = await decisionCenter(page, runApproval.runId, "approve");
      const tap = touch ? await touchTapper(context, page, "chromium") : null;
      if (tap) await tap(a.x, a.y);
      else await mousePress(page, a.x, a.y);
      await sleep(Math.min(gapMs, 500));
      const held = await page.evaluate((rid) => document.querySelector(`[data-section="needsMe"] [data-job-id="${rid}"]`) !== null, runApproval.runId);
      await sleep(Math.max(0, gapMs - 500));
      if (tap) await tap(a.x, a.y);
      else await mousePress(page, a.x, a.y);
      await sleep(900);
      check(`finish-on-approve-${input}-gap${gapMs} 곧바로 끝나는 run → 1건, 붙든 줄이 그 칸에`, state.decisions === 1 && held, { decisions: state.decisions, held });
      summary.push(`${input}/+${gapMs}=${state.decisions}`);
      await context.close();
    }
  }
  console.log(`MEASURE finish-on-approve: ${summary.join(" ")}`);
}

/**
 * 같은 run(A)의 다음 승인이 바로 올 때(검수 3회차 M3): 누른 점 밑은 영수증이고 다음 승인은 그 아래 새 줄이다. 같은 점 다시 누름
 * +600·+1600·+2500·+4000ms × 마우스·터치 → 1건. 새 줄의 「승인」을 누르면 받는다. 캡처: 영수증 아래 다음 승인(밝게·어둡게 1280·390).
 */
async function nextAskScene(browser, origin) {
  const summary = [];
  for (const input of ["mouse", "touch"]) {
    for (const gapMs of [600, 1600, 2500, 4000]) {
      const touch = input === "touch";
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 800 }, touch, server: { twoDeciders: true, reaskSameRun: true, decisionDelayMs: 60, roundTripMs: 60 } });
      await twoDecidersReady(page);
      await settle(page);
      const a = await decisionCenter(page, runApproval.runId, "approve");
      const tap = touch ? await touchTapper(context, page, "chromium") : null;
      if (tap) await tap(a.x, a.y);
      else await mousePress(page, a.x, a.y);
      await page.waitForFunction(() => document.querySelector('[data-testid="work-job-next-ask"] [data-testid="work-job-approval-approve"]') !== null, null, { timeout: 10_000 });
      await sleep(Math.max(0, gapMs - 300));
      const under = await underPoint(page, a.x, a.y);
      if (tap) await tap(a.x, a.y);
      else await mousePress(page, a.x, a.y);
      await sleep(900);
      const ok = state.decisions === 1 && under.decision === null && under.testid === "work-job-approval-settled";
      check(`next-ask-${input}-gap${gapMs} 누른 점 밑은 영수증, 같은 점 다시 누름 → 1건`, ok, { decisions: state.decisions, under });
      summary.push(`${input}/+${gapMs}=${state.decisions}(${under.testid})`);
      if (gapMs === 4000) {
        const n = await decisionCenter(page, runApproval.runId, "approve");
        if (tap) await tap(n.x, n.y);
        else await mousePress(page, n.x, n.y);
        await sleep(900);
        check(`next-ask-${input} 새 줄의 「승인」은 받는다`, state.decisions === 2 && state.decidedOrder[1] === reaskA.id, { decisions: state.decisions, at: n, first: a });
      }
      await context.close();
    }
  }
  console.log(`MEASURE next-ask: ${summary.join(" ")}`);
  for (const scheme of ["light", "dark"]) {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      const { context, page } = await openContext(browser, origin, { scheme, viewport, server: { twoDeciders: true, reaskSameRun: true, decisionDelayMs: 60, roundTripMs: 60 } });
      await twoDecidersReady(page);
      await settle(page);
      const a = await decisionCenter(page, runApproval.runId, "approve");
      await mousePress(page, a.x, a.y);
      await page.waitForFunction(() => document.querySelector('[data-testid="work-job-next-ask"] [data-testid="work-job-approval-approve"]') !== null, null, { timeout: 10_000 });
      await sleep(400);
      check(`next-ask-shot-${viewport.width}-${scheme} 가로 넘침 0`, (await overflowX(page)) === 0, await overflowX(page));
      await shot(page, `5640-next-ask-under-receipt-${viewport.width}-${scheme}`);
      await context.close();
    }
  }
}

/**
 * 붙든 줄을 떠나 A가 빠지면 그 자리에 선 B의 단추(H1②③ 실측, 두 엔진 터치 390): A를 결정 → 구간 머리글(A의 줄 밖)을 탭 → A가 빠지고 B가
 * 올라온다 → B가 선 지 1초 안에 누른 단추 상자 안 8·12·20px 옆 탭은 결정이 아니다 → 1초 뒤의 탭은 결정이다. 누른 단추의 실제 상자를 적는다.
 */
async function boxScene(browser, origin, engine) {
  const summary = [];
  for (const which of ["approve", "reject"]) {
    const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 390, height: 844 }, touch: true, server: { twoDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    await twoDecidersReady(page);
    await settle(page);
    const tap = await touchTapper(context, page, engine);
    const box = await page.locator('[data-testid="work-job"]', { has: page.locator(`[data-job-id="${runApproval.runId}"]`) }).getByTestId(`work-job-approval-${which}`).boundingBox();
    const a = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
    await tap(a.x, a.y);
    await page.waitForFunction(() => document.querySelector('[data-testid="work-job-approval-settled"]') !== null, null, { timeout: 10_000 });
    const head = await page.locator('[data-section="needsMe"] h2').boundingBox();
    await tap(head.x + 20, head.y + head.height / 2);
    await page.waitForFunction((rid) => document.querySelector(`[data-section="needsMe"] [data-job-id="${rid}"]`) === null, runApproval.runId, { timeout: 10_000 });
    const t0 = Date.now();
    const offsets = [[8, 0], [0, 12], [20, 0]].map(([dx, dy]) => [Math.min(dx, Math.floor(box.width / 2) - 1), Math.min(dy, Math.floor(box.height / 2) - 1)]);
    const unders = [];
    for (const [dx, dy] of offsets) {
      unders.push(JSON.stringify(await underPoint(page, a.x + dx, a.y + dy)));
      await tap(a.x + dx, a.y + dy);
      await sleep(120);
    }
    const within = Date.now() - t0;
    const swallowed = state.decisions === 1;
    const look = await page.evaluate(() => document.querySelector(".work-jobs-list")?.hasAttribute("data-shift-guard") ?? false);
    await sleep(1300);
    await tap(a.x, a.y);
    await sleep(700);
    check(`box-${engine}-${which} B가 선 지 1초 안 상자 안 탭 3번 → 결정 아님(막힌 모양), 1초 뒤 → B 결정`, swallowed && look && state.decisions === 2 && state.decidedOrder[1] === approval2.id, { decisions: state.decisions, within, look, box, offsets, unders });
    summary.push(`${which}: box=${Math.round(box.width)}x${Math.round(box.height)} offsets=${offsets.map((o) => o.join(",")).join("/")} in ${within}ms → ${swallowed ? "삼킴" : "결정"}, 1초 뒤 → ${state.decisions}건`);
    await context.close();
  }
  console.log(`MEASURE box-${engine}: ${summary.join(" | ")}`);
}

/** 마우스: A를 승인하고 포인터를 그대로 둔 채 휠로 굴려 B의 「승인」을 그 점에 오게 한다(M1). 1초 안 누름 → 결정 아님(막힌 모양), 1초 뒤 → B 결정. */
async function wheelScene(browser, origin, engine) {
  const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: 600 }, server: { twoDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
  await twoDecidersReady(page);
  await settle(page);
  const a = await decisionCenter(page, runApproval.runId, "approve");
  const b = await decisionCenter(page, runApproval2.runId, "approve");
  await mousePress(page, a.x, a.y);
  await page.waitForFunction(() => document.querySelector('[data-testid="work-job-approval-settled"]') !== null, null, { timeout: 10_000 });
  await sleep(300);
  await page.mouse.wheel(0, b.y - a.y);
  await page.waitForFunction(([x, y]) => document.elementFromPoint(x, y)?.closest("[data-decision]") !== null, [a.x, a.y], { timeout: 5000 }).catch(() => {});
  await sleep(150);
  const under = await underPoint(page, a.x, a.y);
  await page.mouse.down();
  await page.mouse.up();
  await sleep(150);
  const first = state.decisions;
  const look = await page.evaluate(() => document.querySelector(".work-jobs-list")?.hasAttribute("data-shift-guard") ?? false);
  await sleep(1200);
  const later = await underPoint(page, a.x, a.y);
  await page.mouse.down();
  await page.mouse.up();
  await sleep(700);
  check(`wheel-${engine} 붙든 동안 굴려 B가 그 점에: 1초 안 누름 → 결정 아님(막힌 모양), 1초 뒤 → B 결정`, under.job === runApproval2.runId && under.decision === "approve" && first === 1 && look && state.decisions === 2 && state.decidedOrder[1] === approval2.id, { under, first, look, later, decisions: state.decisions });
  console.log(`MEASURE wheel-${engine}: under=${under.job?.slice(-2)}/${under.decision} first-click→${first}건 look=${look} after-1s→${state.decisions}건`);
  await context.close();
}

/** 삼킨 누름의 막힌 모양(검수 3회차 M1·L1): 줄이 막 올라온 1초 안의 터치 탭 → 결정 0건, 0.15초·0.45초 뒤에도 막힌 모양. 캡처 밝게·어둡게 1280·390. */
async function guardLookScene(browser, origin) {
  for (const scheme of ["light", "dark"]) {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      const { context, page, state } = await openContext(browser, origin, { scheme, viewport, touch: true, server: { twoDeciders: true } });
      await twoDecidersReady(page);
      const tap = await touchTapper(context, page, "chromium");
      const a = await decisionCenter(page, runApproval.runId, "approve");
      await tap(a.x, a.y);
      await sleep(150);
      const early = await page.evaluate(() => document.querySelector(".work-jobs-list")?.hasAttribute("data-shift-guard") ?? false);
      await shot(page, `5640-guard-look-${viewport.width}-${scheme}`);
      await sleep(300);
      const later = await page.evaluate(() => document.querySelector(".work-jobs-list")?.hasAttribute("data-shift-guard") ?? false);
      check(`guard-look-${viewport.width}-${scheme} 막 올라온 줄의 탭 → 0건, 막힌 모양이 0.45초 뒤에도`, state.decisions === 0 && early && later, { decisions: state.decisions, early, later });
      await context.close();
    }
  }
}

/** 승인한 run을 놓은 뒤 칩: 실제 서버의 보드 상태(`queued` → `waiting`)를 클라이언트가 「시작 전」으로 읽는다. */
async function queuedChipScene(browser, origin) {
  const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: 800 }, server: { twoDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
  await twoDecidersReady(page);
  await settle(page);
  const a = await decisionCenter(page, runApproval.runId, "approve");
  await mousePress(page, a.x, a.y);
  await page.mouse.move(5, 790);
  await page.waitForFunction((rid) => document.querySelector(`[data-section="needsMe"] [data-job-id="${rid}"]`) === null, runApproval.runId, { timeout: 10_000 });
  const chip = await page.evaluate((rid) => document.querySelector(`[data-job-id="${rid}"]`).closest('[data-testid="work-job"]').querySelector('[data-testid="team-board-state"]')?.textContent?.trim() ?? null, runApproval.runId);
  check("queued-chip 승인한 run은 놓인 뒤 「시작 전」", state.decisions === 1 && chip === "시작 전", { chip, decisions: state.decisions });
  await context.close();
}

/** 브라우저에서 내 맥 세션 줄 Enter → 세션 화면(작업 콘솔). */
async function enterScene(browser, origin) {
  const { context, page } = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: 800 } });
  const row = page.locator(`[data-section="needsMe"] [data-job-id="${macWaiting.sessionId}"]`);
  await row.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction((sid) => window.location.hash.includes(`session=${sid}`), macWaiting.sessionId);
  const landed = await page.evaluate(() => window.location.hash);
  check("enter 브라우저: 세션 화면 주소", landed.includes(`session=${macWaiting.sessionId}`) && !landed.includes("card="), landed);
  await page.getByTestId("work-console-route").waitFor({ timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(400);
  await shot(page, "5640-enter-session-light");
  await context.close();
}


// ---- #5738: 「응답 필요」의 칸은 화면에 떠 있는 동안 자리를 지킨다 -------------------------------------------------------------------
// 판정 = 서버에 나간 결정 수와 「누르는 순간 그 점 밑」, 그리고 줄 상자의 자리(px). 결정한 줄은 같은 상자의 결과 줄이 되고, 새 요청은 맨
// 아래에 붙고, 남이 일으킨 변화(다른 기기의 결정·새 요청·서버의 순서)는 칸을 옮기지 않는다.

/** 「응답 필요」 칸의 상자(줄 열쇠 → 위·높이). */
const slotBoxes = (page) =>
  page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job"]')].map((li) => {
        const r = li.getBoundingClientRect();
        return [li.querySelector('[data-testid="work-job-row"]').dataset.rowKey, { top: r.top, h: r.height }];
      })
    )
  );
/** 앞뒤 상자를 견줘 가장 큰 움직임(px, 위·높이). 앞에 있던 칸만 본다. */
const maxMove = (before, after) =>
  Math.max(0, ...Object.entries(before).map(([k, b]) => (after[k] ? Math.max(Math.abs(after[k].top - b.top), Math.abs(after[k].h - b.h)) : 999)));
/** 사람이 창으로 돌아온 것처럼 목록을 다시 읽게 한다(목록은 창에 돌아올 때 다시 읽는다). */
const reread = async (page, state) => {
  const reads = state.boardReads;
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  for (let i = 0; i < 40 && state.boardReads === reads; i++) await sleep(50);
  await sleep(250);
};
const threeReady = (page) =>
  page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-approval-approve"]').length === 3, null, { timeout: 15_000 });
const settledIn = (page, rowId) =>
  page.waitForFunction(
    (rid) => document.querySelector(`[data-section="needsMe"] [data-job-id="${rid}"]`)?.closest('[data-testid="work-job"]')?.querySelector('[data-testid="work-job-approval-settled"]') != null,
    rowId,
    { timeout: 8000 }
  );

/**
 * 검수 #5732 H1(`N1`): 터치로 A → 1.5초 → B → 1.5초 → A를 누른 점을 두 번(+0.25·+0.6초). 결정은 A·B 2건, 그 점 밑은 늘 A의 결과 줄.
 * 8초 뒤에도 같다(`N1L`).
 */
async function n1Scene(browser, origin, engine) {
  const summary = [];
  for (const [name, viewport] of [["1280", { width: 1280, height: 900 }], ["390", { width: 390, height: 1500 }]]) {
    for (const which of ["approve", "reject"]) {
      for (const late of [0, 8000]) {
        const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, touch: true, server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
        await threeReady(page);
        await settle(page);
        const tap = await touchTapper(context, page, engine);
        const a = await decisionCenter(page, runApproval.runId, which);
        await tap(a.x, a.y);
        await sleep(1500);
        const b = await decisionCenter(page, runApproval2.runId, which);
        await tap(b.x, b.y);
        await sleep(1500 + late);
        const unders = [];
        for (const gap of [250, 350]) {
          await sleep(gap);
          const u = await underPoint(page, a.x, a.y);
          unders.push(`${(u.job ?? "-").slice(-2)}/${u.decision ?? u.testid}`);
          await tap(a.x, a.y);
        }
        await sleep(900);
        const onA = unders.every((u) => u.startsWith(`${runApproval.runId.slice(-2)}/`) && !u.endsWith("approve") && !u.endsWith("reject"));
        check(`n1-${engine}-${name}-${which}${late ? "-8s" : ""} A → B → A 자리 두 번 → 결정 2건(A·B), 그 점 밑은 A의 결과 줄`, state.decisions === 2 && onA, { decisions: state.decisions, order: state.decidedOrder.map((x) => x.slice(-2)), unders });
        summary.push(`${name}/${which}${late ? "/8s" : ""}=${state.decisions}`);
        await context.close();
      }
    }
  }
  console.log(`MEASURE n1-${engine}: ${summary.join(" ")}`);
}

/** 터치로 세 줄을 차례로(통과 기준 4): 결정 왕복 60·300·600ms × 간격 0.3·1.5초 × 1280·390(+10px, 줄 높이 다름). 누른 만큼 3건. */
async function delayRowsScene(browser, origin, engine) {
  const summary = [];
  for (const [name, viewport, dy] of [["1280", { width: 1280, height: 900 }, 0], ["390", { width: 390, height: 1500 }, 10]]) {
    for (const delay of [60, 300, 600]) {
      for (const gap of [300, 1500]) {
        const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, touch: true, server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: delay, roundTripMs: 60 } });
        await threeReady(page);
        await settle(page);
        const tap = await touchTapper(context, page, engine);
        for (const [i, rid] of [runApproval.runId, runApproval2.runId, runApproval3.runId].entries()) {
          const c = await decisionCenter(page, rid, "approve");
          await tap(c.x, c.y + (i === 2 ? dy : 0));
          await sleep(gap);
        }
        await sleep(delay + 900);
        check(`rows-${engine}-${name}-d${delay}-gap${gap} 터치 세 줄 차례로 → 3건`, state.decisions === 3 && new Set(state.decidedOrder).size === 3, { decisions: state.decisions, order: state.decidedOrder.map((x) => x.slice(-2)) });
        summary.push(`${name}/d${delay}/g${gap}=${state.decisions}`);
        await context.close();
      }
    }
  }
  console.log(`MEASURE rows-${engine}: ${summary.join(" ")}`);
}

/**
 * 느린 답·실패(`N2c`·`N7`): B의 결정 답이 1.5초 걸리는 동안 B를 누른 점(5px 옆)을 +1.25·+1.4초에 다시 → 결정 A·B 2건(C 0).
 * B가 500·409로 실패한 뒤 1.5초에 B를 누른 점 → B가 다시 나감(C 0).
 */
async function slowFailScene(browser, origin, engine) {
  const summary = [];
  for (const [name, viewport] of [["1280", { width: 1280, height: 900 }], ["390", { width: 390, height: 1500 }]]) {
    {
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, touch: true, server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
      await threeReady(page);
      await settle(page);
      const tap = await touchTapper(context, page, engine);
      const a = await decisionCenter(page, runApproval.runId, "approve");
      await tap(a.x, a.y);
      await settledIn(page, runApproval.runId);
      state.decisionDelayMs = 1500;
      const b = await decisionCenter(page, runApproval2.runId, "approve");
      const t0 = Date.now();
      await tap(b.x, b.y);
      for (const at of [1250, 1400]) {
        await sleep(Math.max(0, at - (Date.now() - t0)));
        await tap(b.x + 5, b.y + 3);
      }
      await sleep(2200);
      const cDecided = state.decidedOrder.includes(approval3.id);
      check(`slow-${engine}-${name} B 답 1.5초 동안 B 자리 다시 두 번 → 결정 A·B(C 0)`, !cDecided && state.decidedIds.size === 2, { decisions: state.decisions, order: state.decidedOrder.map((x) => x.slice(-2)) });
      summary.push(`${name}/slow=${state.decidedIds.size}${cDecided ? "+C" : ""}`);
      await context.close();
    }
    for (const status of [500, 409]) {
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, touch: true, server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60, failOnce: new Map([[approval2.id, status]]) } });
      await threeReady(page);
      await settle(page);
      const tap = await touchTapper(context, page, engine);
      const a = await decisionCenter(page, runApproval.runId, "approve");
      await tap(a.x, a.y);
      await settledIn(page, runApproval.runId);
      const b = await decisionCenter(page, runApproval2.runId, "approve");
      await tap(b.x, b.y);
      await page.locator('[data-section="needsMe"] [data-testid="work-job-approval-error"]').first().waitFor({ timeout: 6000 });
      await sleep(1500);
      const under = await underPoint(page, b.x, b.y);
      await tap(b.x, b.y);
      await settledIn(page, runApproval2.runId);
      await sleep(600);
      const cDecided = state.decidedOrder.includes(approval3.id);
      const retriedB = state.decidedOrder.filter((x) => x === approval2.id).length === 2;
      check(`fail${status}-${engine}-${name} B 실패 뒤 B 자리 → B 다시 나감(C 0), 그 점 밑은 B의 「승인」`, !cDecided && retriedB && under.job === runApproval2.runId && under.decision === "approve", { order: state.decidedOrder.map((x) => x.slice(-2)), under });
      summary.push(`${name}/${status}=${state.decidedOrder.map((x) => x.slice(-2)).join(">")}`);
      await context.close();
    }
  }
  console.log(`MEASURE slow-fail-${engine}: ${summary.join(" ")}`);
}

/**
 * 내가 일으키지 않은 변화(통과 기준 3): 마우스를 B의 「승인」 위에 둔 채 (가) 다른 기기가 A를 거부 (나) 새 권한 요청이 옴(내 맥 세션)
 * (다) 서버가 순서를 뒤집음 → 매번 포인터 밑은 B의 「승인」, 칸 상자 움직임 0, 나간 결정 0.
 */
async function stillScene(browser, origin, engine) {
  const summary = [];
  for (const [name, viewport] of [["1280", { width: 1280, height: 900 }], ["390", { width: 390, height: 1500 }]]) {
    const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    await threeReady(page);
    await settle(page);
    const b = await decisionCenter(page, runApproval2.runId, "approve");
    await page.mouse.move(b.x, b.y);
    const before = await slotBoxes(page);
    const steps = [];
    const stepCheck = async (label) => {
      const u = await underPoint(page, b.x, b.y);
      const after = await slotBoxes(page);
      const move = maxMove(before, after);
      steps.push(`${label}:${(u.job ?? "-").slice(-2)}/${u.decision ?? u.testid}/${move.toFixed(1)}px/${Object.keys(after).length}`);
      return u.job === runApproval2.runId && u.decision === "approve" && move === 0;
    };
    // (가) 다른 기기가 A를 거부: 서버는 run을 끝낸다.
    state.decidedIds.add(approvals[0].id);
    state.decidedRuns.set(runApproval.runId, false);
    await reread(page, state);
    const ga = await stepCheck("가");
    // (나) 새 요청: 내 맥 세션이 권한을 묻는다.
    state.waiting.add(macQuiet.sessionId);
    await reread(page, state);
    const na = await stepCheck("나");
    // 수리 4회차: 새 요청은 칸을 세우지 않고 머리의 수로만 선다(그 줄은 「응답 필요」에 없다).
    const appendedLast = await page.evaluate((sid) => {
      const inSlots = [...document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-row"]')].some((r) => r.dataset.jobId === sid);
      return !inSlots && document.querySelector('[data-testid="work-jobs-reveal-new"]') !== null;
    }, macQuiet.sessionId);
    // (다) 서버가 순서를 뒤집는다.
    state.reverse = true;
    await reread(page, state);
    const da = await stepCheck("다");
    check(`still-${engine}-${name} 포인터가 B의 「승인」 위 — 남의 결정·새 요청·순서 바꿈에도 그 밑은 B, 움직임 0, 결정 0, 새 요청은 머리의 「새 요청 n · 보기」`, ga && na && da && appendedLast && state.decisions === 0, { steps, appendedLast, decisions: state.decisions });
    summary.push(`${name}=${steps.join(" ")}`);
    await context.close();
  }
  console.log(`MEASURE still-${engine}: ${summary.join(" | ")}`);
}

/**
 * 이동 0(통과 기준 6): 결정해 결과 줄로 바뀔 때 · 실패해 단추가 돌아올 때 · 새 요청이 맨 아래 붙을 때, 앞에 있던 칸의 위·높이 변화.
 * 1280·900·390 × 글자 100%·150%. 실패 문장은 단추 옆 한 줄이다.
 */
async function moveZeroScene(browser, origin, engine) {
  const summary = [];
  for (const viewport of [{ width: 1280, height: 900 }, { width: 900, height: 900 }, { width: 390, height: 1500 }]) {
    // 수리 1회차(검수 M2): 글자 200%까지 — 단추 높이(28 고정)와 결과·실패 한 줄의 줄높이(200%에서 36)가 어긋나던 곳.
    for (const big of [null, "150%", "200%"]) {
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: big === "200%" ? { ...viewport, height: 2400 } : viewport, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60, failOnce: new Map([[approval2.id, 500]]) } });
      if (big) await page.addStyleTag({ content: `html { font-size: ${big} !important; }` });
      await threeReady(page);
      await settle(page);
      const s0 = await slotBoxes(page);
      const a = await decisionCenter(page, runApproval.runId, "approve");
      await mousePress(page, a.x, a.y);
      await settledIn(page, runApproval.runId);
      await sleep(400);
      const s1 = await slotBoxes(page);
      const b = await decisionCenter(page, runApproval2.runId, "reject");
      await mousePress(page, b.x, b.y);
      // 실패 문장이 서지 않으면(예: 위 칸의 결과 줄이 높이를 바꿔 B가 옮겨져 둘째 겹이 누름을 삼킴) 멈추지 않고 그 사실을 단언에 싣는다.
      const errorShown = await page.locator('[data-section="needsMe"] [data-testid="work-job-approval-error"]').first().waitFor({ timeout: 6000 }).then(() => true, () => false);
      await sleep(300);
      const s2 = await slotBoxes(page);
      state.waiting.add(macQuiet.sessionId);
      await reread(page, state);
      const s3 = await slotBoxes(page);
      // 수리 4회차: 새 요청은 머리의 「새 요청 n · 보기」(칸 수 그대로) → 누르면 맨 아래 칸(앞 칸 0px).
      const held = Object.keys(s3).length === Object.keys(s2).length && (await revealShown(page)) !== null;
      // 「보기」 뒤 새 칸이 화면 밖이면 목록이 그 칸을 보이게 굴린다(검수 r5 L3, 사람이 누른 결과): 굴린 양만큼 되돌려 내용 안 자리로 잰다.
      const st = () => page.evaluate(() => document.querySelector("[data-team-board-list]").scrollTop);
      const st3 = await st();
      await revealNew(page);
      const dScroll = (await st()) - st3;
      const s4 = Object.fromEntries(Object.entries(await slotBoxes(page)).map(([k, v]) => [k, { ...v, top: v.top + dScroll }]));
      const m = [maxMove(s0, s1), maxMove(s1, s2), maxMove(s2, s3), maxMove(s3, s4)];
      const appended = held && Object.keys(s4).length === Object.keys(s3).length + 1;
      const tag = `${viewport.width}${big ? `-${big.replace("%", "")}` : ""}`;
      check(`move0-${engine}-${tag} 결과 줄 · 실패 · 새 요청(머리의 수) · 「보기」로 맨 아래 칸 → 앞 칸 움직임 0px`, m.every((v) => v === 0) && appended && errorShown, { moves: m, held, appended, errorShown });
      summary.push(`${tag}=${m.map((v) => v.toFixed(1)).join("/")}`);
      await context.close();
    }
  }
  console.log(`MEASURE move0-${engine}: ${summary.join(" ")}`);
}

/** owner에게 보일 캡처: 1280·390 × 밝게·어둡게 — 결정 전 · 한 줄 결정 뒤 · 두 줄 결정 뒤 · 실패 뒤 · 새 요청이 맨 아래 붙은 뒤. */
async function slotShots(browser, origin) {
  for (const scheme of ["light", "dark"]) {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 1100 }]) {
      const { context, page, state } = await openContext(browser, origin, { scheme, viewport, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60, failOnce: new Map([[approval3.id, 500]]) } });
      await threeReady(page);
      await settle(page);
      const tag = `${viewport.width}-${scheme}`;
      await shot(page, `5738-0-before-${tag}`);
      const a = await decisionCenter(page, runApproval.runId, "approve");
      await mousePress(page, a.x, a.y);
      await settledIn(page, runApproval.runId);
      await page.mouse.move(5, 5);
      await shot(page, `5738-1-one-decided-${tag}`);
      const b = await decisionCenter(page, runApproval2.runId, "reject");
      await mousePress(page, b.x, b.y);
      await settledIn(page, runApproval2.runId);
      await page.mouse.move(5, 5);
      await shot(page, `5738-2-two-decided-${tag}`);
      const c = await decisionCenter(page, runApproval3.runId, "approve");
      await mousePress(page, c.x, c.y);
      await page.locator('[data-section="needsMe"] [data-testid="work-job-approval-error"]').first().waitFor({ timeout: 6000 });
      await page.mouse.move(5, 5);
      await shot(page, `5738-3-failed-${tag}`);
      state.waiting.add(macQuiet.sessionId);
      await reread(page, state);
      await shot(page, `5738-4-new-request-header-${tag}`);
      await revealNew(page);
      await page.mouse.move(5, 5);
      await shot(page, `5738-5-new-request-revealed-${tag}`);
      check(`shots-${tag} 가로 넘침 0`, (await overflowX(page)) === 0, await overflowX(page));
      await context.close();
    }
  }
}

// ---- #5738 수리 1회차: 둘째 겹 — 밖에서 온 변화로 새로 서거나 옮겨진 결정 단추는 잠깐 포인터 누름을 받지 않는다 -----------------------
// 검수 r1 H1(`rv-below`)·H2(`rv-banner-appear`)·M1(띠가 걷힘)의 탐침을 하네스로 옮겼다. 판정 = 서버에 나간 결정 수: 밖의 변화가 단추를
// 손 밑에 세운 직후(+100ms)의 누름은 0건, 막힘이 풀린 뒤(+1.2초) 같은 자리의 누름은 그 자리의 줄을 결정한다(정상). 그리고 내가 굴린 뒤
// 곧바로 누름은 막히지 않는다.

const R2_VP = { "1280": { width: 1280, height: 900 }, "390": { width: 390, height: 1500 } };
/** 막힘(1초)이 풀린 뒤. */
const GUARD_OVER_MS = 1200;
const short = (u) => `${(u.job ?? "-").slice(-2)}/${u.decision ?? u.testid}`;
const guardLookOf = (page, rid) =>
  page.evaluate((r) => document.querySelector(`[data-section="needsMe"] [data-job-id="${r}"]`)?.closest('[data-testid="work-job"]')?.hasAttribute("data-arrival-guard") ?? null, rid);
const pressHere = async (page) => {
  await page.mouse.down();
  await page.mouse.up();
};

/** 점 격자(검수 r1 `sampleGrid`): 목록 표 안 결정 단추·제목·카드 링크의 가운데 x마다 2px 간격으로 그 점 밑(줄 id · 결정 단추). */
async function sampleGrid(page) {
  return page.evaluate(() => {
    const table = document.querySelector('[data-testid="work-jobs-table"]').getBoundingClientRect();
    const xs = new Set();
    for (const el of document.querySelectorAll('[data-testid="work-job-approval-approve"], [data-testid="work-job-approval-reject"], [data-testid="work-job-row"] [data-col="task"] > span:first-child, [data-testid="work-job-approval-link"]')) {
      const b = el.getBoundingClientRect();
      if (b.width > 0) xs.add(Math.round(b.left + b.width / 2));
    }
    const pts = [];
    for (const x of xs) {
      // 짝수 y만(두 격자의 점이 같은 자리끼리 맞도록 — 띠 높이가 홀수여도).
      for (let y = 2 * Math.ceil(Math.max(0, table.top) / 2); y < Math.min(window.innerHeight, table.bottom); y += 2) {
        const el = document.elementFromPoint(x, y);
        const d = el?.closest("[data-decision]");
        const job = el?.closest('[data-testid="work-job"]')?.querySelector('[data-testid="work-job-row"]')?.dataset.jobId ?? null;
        pts.push([x, y, job, d ? d.getAttribute("data-decision") : null]);
      }
    }
    return pts;
  });
}
const gridMap = (pts) => new Map(pts.map(([x, y, job, d]) => [`${x},${y}`, [job, d]]));

/**
 * H1(`rv-below`) — 수리 4회차 기대값: 포인터가 「응답 필요」 아래(「지금」 줄)에 있을 때 새 요청이 와도(「지금」의 run이 승인을 물음) 칸이
 * 서지 않고 머리의 「새 요청 n · 보기」로만 선다. 그래서 손 밑에 결정 단추가 오는 점이 0이고(격자), +100ms 누름은 결정 0건이며, 사람이
 * 「보기」를 눌러 선 맨 아래 칸의 「승인」은 1건이다. 1280·390 × 구간 있음·빈 구간.
 */
async function belowScene(browser, origin, engine) {
  const summary = [];
  for (const vp of ["1280", "390"]) {
    for (const empty of [false, true]) {
      const tag = `r2-below-${engine}-${vp}${empty ? "-empty" : ""}`;
      const server = { twoDeciders: !empty, decisionDelayMs: 60, roundTripMs: 60, ...(empty ? { dropApprovals: new Set([approvals[0].id]) } : {}) };
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: R2_VP[vp], waiting: [], server });
      if (!empty) await twoDecidersReady(page);
      await sleep(1500);
      await settle(page, runNonDecider.runId);
      const g0 = await sampleGrid(page);
      const p = await page.evaluate((rid) => {
        const r = document.querySelector(`[data-job-id="${rid}"]`).getBoundingClientRect();
        return { x: Math.round(r.left + 40), y: Math.round(r.top + r.height / 2) };
      }, runWorking.runId);
      await page.mouse.move(p.x, p.y);
      const u0 = await underPoint(page, p.x, p.y);
      state.patch = new Map([[runWorking.runId, { phase: "awaiting_approval" }]]);
      state.extraApprovals = [approvalW];
      await page.evaluate(() => {
        window.__capture5640Advance(31_000);
        window.dispatchEvent(new Event("visibilitychange"));
      });
      const shown = await page
        .waitForFunction(() => document.querySelector('[data-testid="work-jobs-reveal-new"]') !== null, null, { timeout: 8000, polling: "raf" })
        .then(() => true, () => false);
      await sleep(100);
      const g1 = gridMap(await sampleGrid(page));
      const arrived = g0.filter(([x, y, , d]) => {
        const a = g1.get(`${x},${y}`);
        return d === null && a && a[1] !== null;
      }).length;
      const u1 = await underPoint(page, p.x, p.y);
      await pressHere(page);
      await sleep(300);
      const during = state.decisions;
      const inSlots = await page.evaluate((rid) => !!document.querySelector(`[data-section="needsMe"] [data-job-id="${rid}"]`), runWorking.runId);
      // 줄을 눌러 열린 서랍을 닫고(목록 폭이 바뀌어 잠깐 막힘) 가라앉은 뒤, 사람이 「보기」를 눌러 맨 아래 칸으로 세우고 그 「승인」을 누른다.
      await page.keyboard.press("Escape");
      await sleep(GUARD_OVER_MS);
      let after = 0;
      if (shown) {
        await revealNew(page);
        await sleep(GUARD_OVER_MS);
        const c2 = await decisionCenter(page, runWorking.runId, "approve");
        await mousePress(page, c2.x, c2.y);
        await sleep(600);
        after = state.decisions;
      }
      const ok = shown && arrived === 0 && u1.decision === null && during === 0 && !inSlots && after === 1 && state.decidedOrder[0] === approvalW.id;
      check(`${tag} 「지금」 위 포인터 + 새 요청 → 칸이 서지 않고 머리의 「새 요청 n · 보기」: 손 밑에 온 결정 단추 점 0 · +100ms 누름 0건 · 「보기」 뒤 새 칸 「승인」 1건`, ok, { shown, arrived, u0: short(u0), u1: short(u1), during, inSlots, after, order: state.decidedOrder.map((x) => x.slice(-2)) });
      summary.push(`${vp}${empty ? "/빈" : ""}: 머리=${shown} 손 밑 결정 단추 점=${arrived} ${short(u0)}→${short(u1)} +100ms=${during} 보기 뒤=${after}`);
      await context.close();
    }
  }
  console.log(`MEASURE r2-below-${engine}: ${summary.join(" | ")}`);
}

/** 「작업」의 다시 읽기 실패 띠를 세우거나(`fail`) 걷는다 — 목록을 다시 읽게 하고 띠가 서고/걷힐 때까지(한 프레임 단위로) 기다린다. */
async function toggleBand(page, state, fail) {
  state.listFail = fail;
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await page.waitForFunction((want) => !!document.querySelector('[data-testid="work-jobs-stale-error"]') === want, fail, { timeout: 5000, polling: "raf" });
}

/**
 * H2(`rv-banner-appear`)·M1: 목록 위 다시 읽기 실패 띠가 서면(내려감) / 걷히면(올라옴) 결정 단추가 손 밑에 온다. 점은 앞 창에서 격자로 찾는다:
 * 섬 — 지금은 B의 글이고 띠가 서면 다른 줄(A)의 결정 단추인 점, 걷힘 — 띠가 선 동안은 글이고 걷히면 결정 단추인 점.
 */
async function bandScene(browser, origin, engine) {
  const summary = [];
  for (const vp of ["1280", "390"]) {
    for (const way of ["appear", "gone"]) {
      const tag = `r2-band-${way}-${engine}-${vp}`;
      const open = async () => {
        const ctx = await openContext(browser, origin, { scheme: "light", viewport: R2_VP[vp], waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
        await threeReady(ctx.page);
        await settle(ctx.page);
        if (way === "gone") {
          await toggleBand(ctx.page, ctx.state, true);
          await sleep(GUARD_OVER_MS);
        }
        return ctx;
      };
      let pick = null;
      {
        const { context, page, state } = await open();
        const g0 = await sampleGrid(page);
        await toggleBand(page, state, way === "appear");
        await sleep(200);
        const g1 = gridMap(await sampleGrid(page));
        pick =
          g0.find(([x, y, job, d]) => {
            const a = g1.get(`${x},${y}`);
            if (!(d === null && a && a[1] !== null)) return false;
            return way === "appear" ? job === runApproval2.runId && a[0] === runApproval.runId : true;
          }) ?? null;
        await context.close();
      }
      if (pick === null) {
        check(`${tag} 장면 성립: 띠가 ${way === "appear" ? "서면" : "걷히면"} 결정 단추가 손 밑에 오는 점`, false, {});
        continue;
      }
      const { context, page, state } = await open();
      await page.mouse.move(pick[0], pick[1]);
      const u0 = await underPoint(page, pick[0], pick[1]);
      await toggleBand(page, state, way === "appear");
      await sleep(100);
      const u1 = await underPoint(page, pick[0], pick[1]);
      const look = u1.job ? await guardLookOf(page, u1.job) : null;
      await pressHere(page);
      await sleep(300);
      const during = state.decisions;
      await sleep(GUARD_OVER_MS - 300);
      const u2 = await underPoint(page, pick[0], pick[1]);
      await pressHere(page);
      await sleep(600);
      const ok = u1.decision !== null && look === true && during === 0 && state.decisions === 1 && u2.job === u1.job;
      check(`${tag} 띠가 ${way === "appear" ? "서며 내려옴" : "걷히며 올라옴"} → 손 밑 결정 단추: +100ms 누름 0건(막힌 모양) · +1.2초 같은 자리 = 그 줄 1건`, ok, { u0: short(u0), u1: short(u1), u2: short(u2), look, during, order: state.decidedOrder.map((x) => x.slice(-2)) });
      summary.push(`${vp}/${way}: ${short(u0)}→${short(u1)} 막힌모양=${look} +100ms=${during} +1.2s=${state.decisions}(${short(u2)})`);
      await context.close();
    }
  }
  console.log(`MEASURE r2-band-${engine}: ${summary.join(" | ")}`);
}

/**
 * 셸의 연결 띠(이 화면이 다시 그리지 않는 띠, 390): 실시간이 끊기면 목록 위에 「연결 중…」이 서며 칸 묶음이 내려간다. 띠가 선 직후 A의
 * 「거부」(지금 자리)를 누르면 0건 — 판정은 띠의 종류가 아니라 단추의 좌표다.
 */
async function connScene(browser, origin, engine) {
  const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: R2_VP["390"], waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
  await threeReady(page);
  await settle(page);
  const before = await decisionCenter(page, runApproval.runId, "reject");
  await page.evaluate(() => (window.__sockets ?? []).forEach((s) => s.close()));
  await page.waitForFunction(() => !!document.querySelector('[data-testid="connection-banner"]'), null, { timeout: 5000, polling: "raf" });
  await sleep(100);
  const band = await page.evaluate(() => { const e = document.querySelector('[data-testid="connection-banner"]'); return `${Math.round(e.getBoundingClientRect().height)}:${(e.textContent ?? "").trim().slice(0, 10)}`; });
  const now = await decisionCenter(page, runApproval.runId, "reject");
  const look = await guardLookOf(page, runApproval.runId);
  await mousePress(page, now.x, now.y);
  await sleep(400);
  const ok = now.y !== before.y && look === true && state.decisions === 0;
  check(`r2-conn-${engine}-390 셸의 연결 띠가 서며 옮겨진 A의 「거부」 → +100ms 누름 0건(막힌 모양)`, ok, { band, moved: now.y - before.y, look, decisions: state.decisions });
  console.log(`MEASURE r2-conn-${engine}: 띠 ${band} · A 거부 ${before.y}→${now.y} · 막힌모양=${look} · +100ms 누름 결정 ${state.decisions}`);
  await context.close();
}

/** 내가 굴린 뒤 곧바로 누름은 막히지 않는다: 휠(두 엔진)·손가락 끌기(Chromium) × 1280·390 → C의 「승인」 1건. */
async function scrollScene(browser, origin, engine) {
  const summary = [];
  for (const vp of ["1280", "390"]) {
    for (const input of engine === "chromium" ? ["wheel", "touch"] : ["wheel"]) {
      const viewport = vp === "1280" ? { width: 1280, height: 700 } : { width: 390, height: 900 };
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, waiting: [], touch: input === "touch", server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
      await threeReady(page);
      await settle(page);
      const b = await decisionCenter(page, runApproval2.runId, "approve");
      const c0 = await decisionCenter(page, runApproval3.runId, "approve");
      if (input === "wheel") {
        await page.mouse.move(b.x, b.y - 30);
        await page.mouse.wheel(0, 60);
      } else {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Input.synthesizeScrollGesture", { x: Math.round(b.x), y: Math.round(b.y - 30), yDistance: -60, gestureSourceType: "touch", speed: 3000 });
      }
      await page.waitForFunction(() => (document.querySelector("[data-team-board-list]")?.scrollTop ?? 0) > 0, null, { timeout: 3000, polling: "raf" });
      const c = await decisionCenter(page, runApproval3.runId, "approve");
      const look = await guardLookOf(page, runApproval3.runId);
      if (input === "touch") {
        const tap = await touchTapper(context, page, engine);
        await tap(c.x, c.y);
      } else await mousePress(page, c.x, c.y);
      await sleep(500);
      const ok = c.y !== c0.y && look === false && state.decisions === 1 && state.decidedOrder[0] === approval3.id;
      check(`r2-scroll-${engine}-${vp}-${input} 내가 굴려 옮긴 C의 「승인」을 곧바로 누름 → 막히지 않고 1건`, ok, { moved: c.y - c0.y, look, order: state.decidedOrder.map((x) => x.slice(-2)) });
      summary.push(`${vp}/${input}: C ${c0.y}→${c.y} 막힌모양=${look} 결정 ${state.decisions}`);
      await context.close();
    }
  }
  console.log(`MEASURE r2-scroll-${engine}: ${summary.join(" | ")}`);
}

/** 검수 r2 탐침의 흉내 상자: 이 화면이 그리지 않는 높이 `h`의 상자를 목록 상자 바로 위에 세운다(다시 읽기 실패 띠가 서는 자리). */
const installFakeBox = (page) =>
  page.evaluate(() => {
    window.__fakeBox = (h) => {
      let b = document.getElementById("fake-box");
      if (!b) {
        b = document.createElement("div");
        b.id = "fake-box";
        b.style.flex = "none";
        document.querySelector('[data-testid="work-jobs-route"] .team-board-layout').before(b);
      }
      b.style.height = `${h}px`;
    };
  });
const listScrollTop = (page) => page.evaluate(() => document.querySelector("[data-team-board-list]")?.scrollTop ?? 0);

/**
 * 수리 2회차 High(검수 r2 H1, `e5`·`e8`·`e12` hold): 막힌 동안 누르기 시작해 1초 넘게 붙들었다가 풀린 뒤 떼면 손 밑에 온 다른 줄이 결정되던
 * 것 — 판정을 click(누름의 끝)에서만 해서였다. 누름의 시작에서도 본다. 마우스·손가락(Chromium) × 흉내 상자·진짜 다시 읽기 실패 띠:
 * 막힌 동안 시작 → 1.2초 붙듦 → 뗌 = 0건, 그 뒤 같은 자리 정상 누름 = 1건. 반대 순서(풀린 상태에서 시작 → 붙든 동안 밖의 변화 → 뗌)도 0건.
 */
async function holdScene(browser, origin, engine) {
  const summary = [];
  const open = async (vp, touch = false) => {
    const ctx = await openContext(browser, origin, { scheme: "light", viewport: vp, waiting: [], touch, server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    await threeReady(ctx.page);
    await settle(ctx.page);
    await sleep(1200);
    await installFakeBox(ctx.page);
    return ctx;
  };
  for (const input of engine === "chromium" ? ["mouse", "touch"] : ["mouse"]) {
    const { context, page, state } = await open(input === "touch" ? { width: 390, height: 1500 } : { width: 1280, height: 900 }, input === "touch");
    const H = input === "touch" ? 61 : 45;
    const p = await decisionCenter(page, runApproval.runId, "reject");
    const P = { x: p.x, y: p.y + H };
    await page.mouse.move(P.x, P.y);
    const u0 = await underPoint(page, P.x, P.y);
    await page.evaluate((h) => window.__fakeBox(h), H);
    await sleep(100);
    const u1 = await underPoint(page, P.x, P.y);
    const look = u1.job ? await guardLookOf(page, u1.job) : null;
    if (input === "touch") {
      const cdp = await context.newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: P.x, y: P.y, id: 1 }] });
      await sleep(1100);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await page.mouse.down();
      await sleep(GUARD_OVER_MS);
      await page.mouse.up();
    }
    await sleep(500);
    const held = state.decisions;
    await sleep(GUARD_OVER_MS);
    if (input === "touch") await (await touchTapper(context, page, engine))(P.x, P.y);
    else await mousePress(page, P.x, P.y);
    await sleep(600);
    const ok = u1.decision !== null && u1.job !== u0.job && look === true && held === 0 && state.decisions === 1;
    check(`r2-hold-${engine}-${input} 막힌 동안 누르기 시작 → 1.2초 붙듦 → 풀린 뒤 뗌 = 결정 0건 · 그 뒤 같은 자리 누름 = 1건`, ok, { u0: short(u0), u1: short(u1), look, held, after: state.decisions });
    summary.push(`${input}/흉내: ${short(u0)}→${short(u1)} 붙든 뒤 뗌=${held} · 정상=${state.decisions}`);
    await context.close();
  }
  {
    // 진짜 다시 읽기 실패 띠: 점은 앞 창에서 격자로(띠가 서면 B 글자 자리에 A 결정 단추가 오는 점).
    let pick = null;
    {
      const { context, page, state } = await open({ width: 1280, height: 900 });
      const g0 = await sampleGrid(page);
      await toggleBand(page, state, true);
      await sleep(200);
      const g1 = gridMap(await sampleGrid(page));
      pick = g0.find(([x, y, job, d]) => {
        const a = g1.get(`${x},${y}`);
        return d === null && a && a[1] !== null && job === runApproval2.runId && a[0] === runApproval.runId;
      }) ?? null;
      await context.close();
    }
    if (pick === null) check(`r2-hold-${engine}-band 장면 성립`, false, {});
    else {
      const { context, page, state } = await open({ width: 1280, height: 900 });
      await page.mouse.move(pick[0], pick[1]);
      await toggleBand(page, state, true);
      await sleep(100);
      const u1 = await underPoint(page, pick[0], pick[1]);
      await page.mouse.down();
      await sleep(GUARD_OVER_MS);
      await page.mouse.up();
      await sleep(600);
      check(`r2-hold-${engine}-band 진짜 다시 읽기 실패 띠 + 막힌 동안 누르기 시작 → 1.2초 뒤 뗌 = 0건`, u1.decision !== null && state.decisions === 0, { u1: short(u1), decisions: state.decisions });
      summary.push(`띠: ${short(u1)} 붙든 뒤 뗌=${state.decisions}`);
      await context.close();
    }
  }
  {
    // 반대 순서: 풀린 상태에서 누르기 시작 → 붙든 동안 밖의 변화로 옮겨짐 → 뗌.
    const { context, page, state } = await open({ width: 1280, height: 900 });
    const p = await decisionCenter(page, runApproval.runId, "reject");
    const P = { x: p.x, y: p.y + 45 };
    await page.mouse.move(P.x, P.y);
    await page.mouse.down();
    await page.evaluate(() => window.__fakeBox(45));
    await sleep(200);
    await page.mouse.up();
    await sleep(600);
    check(`r2-hold-${engine}-reverse 풀린 상태에서 누르기 시작 → 붙든 동안 옮겨짐 → 뗌 = 다른 줄 결정 0건`, state.decisions === 0, { decisions: state.decisions });
    summary.push(`반대 순서 뗌=${state.decisions}`);
    await context.close();
  }
  {
    // 상자가 선 직후(다음 프레임 전) 곧바로 누름 — 관찰자가 아직 못 본 사이를 누르는 순간의 재기가 막는지(검수 r2 `e3`, 사보타주 C가 구현자 장면에서 GREEN이던 길).
    const wrongs = [];
    for (let i = 0; i < 4; i++) {
      const { context, page, state } = await open({ width: 1280, height: 900 });
      const p = await decisionCenter(page, runApproval.runId, "reject");
      const P = { x: p.x, y: p.y + 45 };
      await page.mouse.move(P.x, P.y);
      await page.evaluate(() => window.__fakeBox(45));
      await page.mouse.down();
      await page.mouse.up();
      await sleep(500);
      wrongs.push(state.decisions);
      await context.close();
    }
    check(`r2-hold-${engine}-instant 상자가 선 직후(다음 프레임 전) 곧바로 누름 4번 = 결정 0건`, wrongs.every((n) => n === 0), { wrongs });
    summary.push(`선 직후 누름 ${wrongs.join("")}`);
  }
  console.log(`MEASURE r2-hold-${engine}: ${summary.join(" | ")}`);
}

/**
 * 수리 2회차 Medium(검수 r2 M1, `e10`): 휠로 굴리는 도중 밖의 변화(흉내 상자 100px)가 서면 그 옮김이 「굴린 것」으로 적혀 막히지 않던 것 —
 * 굴림 양을 빼고 남는 옮김으로 센다. 휠 10px × 5 중 첫째·셋째·다섯째 뒤에 상자를 세우고, 굴림이 멈춘 직후 손 밑 단추를 누름 → 0건.
 */
async function wheelMixScene(browser, origin, engine) {
  const summary = [];
  for (const at of [1, 3, 5]) {
    const ctx = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: 600 }, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    const { context, page, state } = ctx;
    await threeReady(page);
    await settle(page);
    await sleep(1200);
    await installFakeBox(page);
    const p = await decisionCenter(page, runApproval.runId, "reject");
    const P = { x: p.x, y: p.y + 50 };
    await page.mouse.move(P.x, P.y);
    const u0 = await underPoint(page, P.x, P.y);
    for (let i = 1; i <= 5; i++) {
      await page.mouse.wheel(0, 10);
      if (i === at) await page.evaluate(() => window.__fakeBox(100));
    }
    await page.waitForFunction(() => {
      const el = document.querySelector("[data-team-board-list]");
      window.__st = window.__st ?? [];
      window.__st.push(el.scrollTop);
      const n = window.__st.length;
      return n >= 3 && window.__st[n - 1] === window.__st[n - 2] && window.__st[n - 2] === window.__st[n - 3];
    }, null, { timeout: 2000, polling: "raf" }).catch(() => undefined);
    const u1 = await underPoint(page, P.x, P.y);
    const top = await listScrollTop(page);
    await pressHere(page);
    await sleep(500);
    check(`r2-wheelmix-${engine}-k${at} 휠로 굴리는 도중 밖의 변화(상자 100px)로 손 밑 단추가 바뀜 → 굴림이 멈춘 직후 누름 = 0건`, u1.decision !== null && u1.job !== u0.job && state.decisions === 0, { u0: short(u0), u1: short(u1), top, decisions: state.decisions });
    summary.push(`k${at}: ${short(u0)}→${short(u1)} scrollTop ${top} 결정=${state.decisions}`);
    await context.close();
  }
  console.log(`MEASURE r2-wheelmix-${engine}: ${summary.join(" | ")}`);
}

/** 목록을 서버에서 다시 읽게 하고(시계를 당겨 재읽기 창을 연다) 읽기가 끝날 때까지 기다린다. */
async function rereadBoard(page, state) {
  const r = state.ledgerReads;
  const b = state.boardReads;
  await page.evaluate(() => {
    window.__capture5640Advance(31_000);
    window.dispatchEvent(new Event("visibilitychange"));
  });
  for (let i = 0; i < 60 && (state.ledgerReads === r || state.boardReads === b); i++) await sleep(50);
  await sleep(400);
}

/**
 * 수리 3회차 High 1(검수 r3 `v2`): 목록을 끝까지 내린 채 아래쪽 줄이 서버 목록에서 빠지면 브라우저가 스스로 scrollTop을 줄인다. 그 줄어듦이
 * 「사람이 굴린 것」으로 빠지면 내려온 단추가 안 막혀 손 밑에 온 다른 줄이 결정된다 — 스스로 줄어든 굴림 양은 사람의 것에서 뺀다.
 * 창 높이를 키워 목록이 조금만 길게(끝에서도 「응답 필요」가 보이게) 둔다. +100ms 누름 = 결정 0건, 그리고 끝까지 내린 채 사람이 위로 굴린 직후
 * 누름 = 막히지 않고 1건(수리가 이것을 막으면 안 된다).
 */
async function clampScene(browser, origin, engine) {
  const summary = [];
  const LIST = "[data-team-board-list]";
  const open = async () => {
    const ctx = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: 1500 }, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    await threeReady(ctx.page);
    await settle(ctx.page);
    await sleep(1200);
    return ctx;
  };
  const tops = (page) =>
    page.evaluate((sel) => {
      const el = document.querySelector(sel);
      const r = el.getBoundingClientRect();
      return {
        st: el.scrollTop,
        max: el.scrollHeight - el.clientHeight,
        box: { l: r.left, t: r.top, b: r.bottom },
        btn: [...el.querySelectorAll('[data-decision="reject"]')].map((b) => {
          const q = b.getBoundingClientRect();
          return { x: Math.round(q.left + q.width / 2), y: Math.round(q.top + q.height / 2), job: b.closest('[data-testid="work-job"]').querySelector('[data-testid="work-job-row"]').dataset.jobId };
        }),
      };
    }, LIST);
  const toBottom = async (page, box) => {
    await page.mouse.move(Math.round(box.l + 30), Math.round(box.t + 60));
    await page.mouse.wheel(0, 3000);
    await sleep(1500);
  };
  for (const rep of [0, 1]) {
    const { context, page, state } = await open();
    const t00 = await tops(page);
    await toBottom(page, t00.box);
    const t0 = await tops(page);
    state.hidden = new Set([runWorking.runId]);
    await rereadBoard(page, state);
    await sleep(300);
    const t1 = await tops(page);
    const shift = t1.btn[0].y - t0.btn[0].y;
    state.hidden = new Set();
    await rereadBoard(page, state);
    await toBottom(page, t00.box);
    const t2 = await tops(page);
    const cand = t2.btn.find((b) => b.y + shift > t00.box.t + 12 && b.y + shift < t00.box.b - 12);
    // 수리 4회차: 표는 화면에 떠 있는 동안 줄지 않는다 → 아래 줄이 빠져도 scrollTop이 그대로이고 단추가 내려오지 않는다(0px).
    check(`r4-clamp-${engine}-#${rep} 끝까지 내린 목록에서 아래 줄이 빠져도 단추 0px · scrollTop 그대로`, shift === 0 && t1.st === t0.st, { shift, st: [t0.st, t1.st], max: [t0.max, t1.max] });
    summary.push(`#${rep}: 줄 빠짐 → 옮김 ${shift}px scrollTop ${t0.st}→${t1.st}`);
    if (!cand || shift === 0) {
      await context.close();
      continue;
    }
    const P = { x: cand.x, y: cand.y + shift };
    await page.mouse.move(P.x, P.y);
    const u0 = await underPoint(page, P.x, P.y);
    state.hidden = new Set([runWorking.runId]);
    await page.evaluate(() => {
      window.__capture5640Advance(31_000);
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForFunction(
      ([sel, job, y]) => {
        const b = [...document.querySelectorAll(`${sel} [data-decision="reject"]`)].find((e) => e.closest('[data-testid="work-job"]').querySelector('[data-testid="work-job-row"]').dataset.jobId === job);
        if (!b) return false;
        const r = b.getBoundingClientRect();
        return Math.abs(Math.round(r.top + r.height / 2) - y) > 2;
      },
      [LIST, cand.job, cand.y],
      { timeout: 5000, polling: "raf" }
    );
    await sleep(100);
    const u1 = await underPoint(page, P.x, P.y);
    await pressHere(page);
    await sleep(600);
    check(`r3-clamp-${engine}-#${rep} 끝까지 내린 목록에서 아래 줄이 빠져 단추가 내려옴 → +100ms 누름 = 다른 줄 결정 0건`, u1.decision !== null && u1.job !== u0.job && state.decisions === 0, { shift, u0: short(u0), u1: short(u1), decisions: state.decisions, order: state.decidedOrder.map((x) => x.slice(-2)) });
    summary.push(`#${rep}: 옮김 ${shift}px ${short(u0)}→${short(u1)} +100ms 결정=${state.decisions}`);
    await context.close();
  }
  {
    // 정당한 누름: 끝까지 내린 채 사람이 위로 굴린 직후 보이는 「승인」을 누름 = 막히지 않고 1건.
    const { context, page, state } = await open();
    const t00 = await tops(page);
    await toBottom(page, t00.box);
    await page.mouse.wheel(0, -60);
    await sleep(250);
    const rid = runApproval.runId;
    const c = await decisionCenter(page, rid, "approve");
    const look = await guardLookOf(page, rid);
    await mousePress(page, c.x, c.y);
    await sleep(500);
    check(`r3-clamp-${engine}-human 끝까지 내린 채 사람이 위로 굴린 직후 누름 = 막히지 않고 1건`, look === false && state.decisions === 1, { look, decisions: state.decisions });
    summary.push(`위로 굴린 직후 막힌모양=${look} 결정=${state.decisions}`);
    await context.close();
  }
  {
    // 스크롤 막대를 끈 것과 같은 굴림(입력 사건 없이 scroll 사건만): 끝까지 내린 뒤 scrollTop만 바꾼 직후 누름 = 막히지 않고 1건.
    const { context, page, state } = await open();
    const t00 = await tops(page);
    await toBottom(page, t00.box);
    await page.evaluate((sel) => {
      document.querySelector(sel).scrollTop = 80;
    }, LIST);
    await sleep(120);
    const c = await decisionCenter(page, runApproval.runId, "approve");
    const look = await guardLookOf(page, runApproval.runId);
    await mousePress(page, c.x, c.y);
    await sleep(500);
    check(`r3-clamp-${engine}-bar 끝까지 내린 뒤 scroll 사건만으로 위로 굴린(막대 끌기와 같은) 직후 누름 = 막히지 않고 1건`, look === false && state.decisions === 1, { look, decisions: state.decisions });
    summary.push(`막대형 굴림 직후 막힌모양=${look} 결정=${state.decisions}`);
    await context.close();
  }
  console.log(`MEASURE r3-clamp-${engine}: ${summary.join(" | ")}`);
}

/**
 * 수리 3회차 High 2(검수 r3 `v1` label, Chromium 터치 흉내): 손가락을 단추가 아닌 곳(다른 줄의 제목)에 대고 있는 동안 띠가 서서 손 밑으로 다른 줄의
 * 「거부」가 오고 1.3초 뒤 떼면 그 단추가 결정되던 것 — 터치의 click은 뗀 자리에 떨어진다. 누르는 동안 손 밑으로 온 단추는 누른 것이 아니다.
 */
/**
 * 수리 4회차(검수 r4 M1, WebKit): 목록 끝 가까이에서 결정하면 목록이 스스로 36px 굴러 다음 결정이 나가지 않던 것. 끝까지 내린 목록에서
 * 보이는 첫 칸을 승인 → 결과 줄 → 둘째 칸의 「승인」이 그 자리 그대로(scrollTop · 단추 y 0px)이고, 곧바로 누르면 나간다(2건).
 */
async function nearEndScene(browser, origin, engine) {
  const summary = [];
  for (const h of [1450, 1500, 1550, 1600]) {
    const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: h }, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    await threeReady(page);
    await settle(page);
    await sleep(1200);
    const box = await page.evaluate(() => {
      const r = document.querySelector("[data-team-board-list]").getBoundingClientRect();
      return { l: r.left, t: r.top, b: r.bottom };
    });
    await page.mouse.move(Math.round(box.l + 30), Math.round(box.t + 60));
    await page.mouse.wheel(0, 3000);
    await sleep(1500);
    const visible = await page.evaluate((b) =>
      [...document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-approval-approve"]')]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.top > b.t + 4 && r.bottom < b.b - 4;
        })
        .map((el) => el.closest('[data-testid="work-job"]').querySelector('[data-testid="work-job-row"]').dataset.jobId),
    box);
    const st = () => page.evaluate(() => document.querySelector("[data-team-board-list]").scrollTop);
    const st0 = await st();
    if (visible.length < 2 || st0 === 0) {
      summary.push(`${h}: 장면 안 섬(보이는 칸 ${visible.length}, scrollTop ${st0})`);
      await context.close();
      continue;
    }
    const b0 = await decisionCenter(page, visible[1], "approve");
    const a = await decisionCenter(page, visible[0], "approve");
    await mousePress(page, a.x, a.y);
    await settledIn(page, visible[0]);
    await sleep(500);
    const st1 = await st();
    const b1 = await decisionCenter(page, visible[1], "approve");
    await mousePress(page, b1.x, b1.y);
    await sleep(700);
    const ok = st1 === st0 && Math.abs(b1.y - b0.y) < 1 && state.decisions === 2;
    check(`r4-nearend-${engine}-${h} 끝까지 내린 목록에서 결정 → 목록 스스로 안 구름 · 다음 칸 단추 0px · 곧바로 누름 = 2건`, ok, { st: [st0, st1], by: [b0.y, b1.y], decisions: state.decisions });
    summary.push(`${h}: scrollTop ${st0}→${st1} 다음 단추 y ${b0.y}→${b1.y} 결정 ${state.decisions}`);
    await context.close();
  }
  console.log(`MEASURE r4-nearend-${engine}: ${summary.join(" | ")}`);
}

/**
 * 검수 r5 M2 · M3. (가) 굴려 내려가 있을 때 새 요청이 와도 목록 위에 붙은 열 머리의 「새 요청 n · 보기」가 보이고(붙은 머리 = 목록 상자 위,
 * 단추 가운데 점 밑은 그 단추 — 줄과 겹침 0), 그 단추가 서도 칸 자리 0px, 「보기」 뒤 새 칸이 목록 상자 안에 보인다. (나) 1440 창에서 서랍을
 * 열었다 닫으면 표 바닥이 다시 재여 빈 꼬리 0px.
 */
async function r5Scene(browser, origin, engine) {
  const summary = [];
  for (const vp of ["1280", "390"]) {
    const viewport = vp === "1280" ? { width: 1280, height: 700 } : { width: 390, height: 900 };
    const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    await threeReady(page);
    await settle(page);
    const LIST = "[data-team-board-list]";
    await page.evaluate((sel) => {
      document.querySelector(sel).scrollTop = 400;
    }, LIST);
    await sleep(300);
    const s0 = await slotBoxes(page);
    state.patch = new Map([[runWorking.runId, { phase: "awaiting_approval" }]]);
    state.extraApprovals = [approvalW];
    await page.evaluate(() => {
      window.__capture5640Advance(31_000);
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForFunction(() => document.querySelector('[data-testid="work-jobs-reveal-new"]') !== null, null, { timeout: 8000, polling: "raf" });
    await sleep(200);
    const s1 = await slotBoxes(page);
    const m = await page.evaluate((sel) => {
      const list = document.querySelector(sel).getBoundingClientRect();
      const head = document.querySelector('[data-testid="work-jobs-head"]')?.getBoundingClientRect() ?? { top: NaN };
      const b = document.querySelector('[data-testid="work-jobs-reveal-new"]').getBoundingClientRect();
      const cx = b.left + b.width / 2;
      const cy = b.top + b.height / 2;
      const under = document.elementFromPoint(cx, cy)?.closest('[data-testid="work-jobs-reveal-new"]') !== null;
      const status = document.querySelector('[data-testid="work-jobs-new-asks-status"]')?.textContent ?? "";
      const headBox = document.querySelector('[data-testid="work-jobs-head"]')?.getBoundingClientRect();
      const fits = headBox !== undefined && b.top >= headBox.top - 0.5 && b.bottom <= headBox.bottom + 0.5;
      return { fits, stuck: Math.abs(head.top - list.top) < 1, inList: b.top >= list.top - 8 && b.bottom <= list.bottom, under, status, scrollTop: document.querySelector(sel).scrollTop, h: b.height };
    }, LIST);
    const move = maxMove(s0, s1);
    // 「보기」가 화면 밖이면(붙지 않은 머리) 누를 수 없다 — 그 사실을 단언에 싣고 넘어간다.
    const pressed = m.inList ? await revealNew(page).then(() => true, () => false) : false;
    await sleep(300);
    const seen = pressed && await page.evaluate(([sel, rid]) => {
      const list = document.querySelector(sel).getBoundingClientRect();
      const r = document.querySelector(`[data-section="needsMe"] [data-job-id="${rid}"]`).closest('[data-testid="work-job"]').getBoundingClientRect();
      return r.top >= list.top && r.bottom <= list.bottom + 1;
    }, [LIST, runWorking.runId]);
    const ok = m.fits && m.stuck && m.inList && m.under && m.status !== "" && move === 0 && seen && state.decisions === 0;
    check(`r5-head-${engine}-${vp} 굴려 내려가 있어도 붙은 열 머리에 「새 요청 n · 보기」(낭독 「${m.status}」) · 줄과 겹침 0 · 칸 0px · 「보기」 뒤 새 칸이 보임`, ok, { ...m, move, seen });
    summary.push(`${vp}: 붙음=${m.stuck} 머리 안=${m.fits} 단추 ${m.h}px 밑=${m.under} 낭독=「${m.status}」 scrollTop=${m.scrollTop} 칸 ${move.toFixed(1)}px 보기 뒤 보임=${seen}`);
    await context.close();
  }
  {
    const { context, page } = await openContext(browser, origin, { scheme: "light", viewport: { width: 1440, height: 900 }, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    await threeReady(page);
    await settle(page);
    const tableOf = () => page.evaluate(() => {
      const t = document.querySelector('[data-testid="work-jobs-table"]');
      const rows = [...t.querySelectorAll('[data-testid="work-job"]')];
      const last = rows.at(-1).getBoundingClientRect().bottom;
      return { h: t.getBoundingClientRect().height, content: last - t.getBoundingClientRect().top, min: t.style.minHeight };
    });
    const t0 = await tableOf();
    const row = await page.getByTestId("work-job-row").nth(4).boundingBox();
    await page.mouse.click(row.x + 30, row.y + row.height / 2);
    await page.waitForFunction(() => document.querySelector("[data-team-board-drawer]") !== null, null, { timeout: 5000 });
    await sleep(500);
    const tOpen = await tableOf();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("[data-team-board-drawer]") === null, null, { timeout: 5000 });
    await sleep(500);
    const t1 = await tableOf();
    const tail = Math.round(t1.h - t0.h);
    check(`r5-tail-${engine}-1440 서랍을 열었다 닫으면 표 바닥이 다시 재여 빈 꼬리 0px`, Math.abs(tail) <= 1, { t0, tOpen, t1 });
    summary.push(`1440 서랍: 표 ${Math.round(t0.h)} → 열림 ${Math.round(tOpen.h)} → 닫힘 ${Math.round(t1.h)} (꼬리 ${tail}px)`);
    await context.close();
  }
  console.log(`MEASURE r5-${engine}: ${summary.join(" | ")}`);
}

/**
 * 검수 r6 H2: 같은 폭에서 목록이 한 번 늘어난 뒤(줄 18 → 19) 끝까지 내린 채 그 줄이 다시 빠지면, 표 바닥이 첫 그림 높이에 머물러
 * 브라우저가 굴림을 줄이고 결정 단추가 내려오던 것(39px, 손 밑이 윗줄 「거부」 → 1건). 고친 뒤: 바닥이 늘어난 높이를 따라가 단추 0px ·
 * scrollTop 그대로 · 손 밑 그대로(잘못 나간 결정 0). 1280 × 1400·1500.
 */
async function growScene(browser, origin, engine) {
  const LIST = "[data-team-board-list]";
  const summary = [];
  const tops = (page) =>
    page.evaluate((sel) => {
      const el = document.querySelector(sel);
      const r = el.getBoundingClientRect();
      const t = document.querySelector('[data-testid="work-jobs-table"]');
      return {
        st: el.scrollTop,
        tableH: Math.round(t.getBoundingClientRect().height),
        rows: el.querySelectorAll('[data-testid="work-job-row"]').length,
        box: { l: r.left, t: r.top, b: r.bottom },
        btn: [...el.querySelectorAll('[data-decision="reject"]')].map((b) => {
          const q = b.getBoundingClientRect();
          return { x: Math.round(q.left + q.width / 2), y: Math.round(q.top + q.height / 2) };
        }),
      };
    }, LIST);
  const toEnd = async (page, box) => {
    await page.mouse.move(Math.round(box.l + 30), Math.round(box.t + 60));
    await page.mouse.wheel(0, 3000);
    await sleep(1500);
  };
  for (const h of [1400, 1500]) {
    const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: { width: 1280, height: h }, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60, hidden: new Set([runWorking.runId]) } });
    await threeReady(page);
    await settle(page);
    await sleep(1200);
    const a = await tops(page);
    // 같은 폭에서 줄이 하나 는다(새 작업이 목록에 섬) → 끝까지 내린다.
    state.hidden = new Set();
    await rereadBoard(page, state);
    await sleep(300);
    const b = await tops(page);
    await toEnd(page, b.box);
    const c0 = await tops(page);
    // 손을 둘째 「거부」 아래(앞 빌드에서 단추가 내려오던 만큼)에 둔다 — 고친 빌드에서는 그 「거부」 자리.
    const target = c0.btn[1] ?? c0.btn[0];
    const P = { x: target.x, y: target.y + 39 };
    await page.mouse.move(P.x, P.y);
    const u0 = await underPoint(page, P.x, P.y);
    // 그 줄이 다시 빠진다.
    state.hidden = new Set([runWorking.runId]);
    await rereadBoard(page, state);
    await sleep(100);
    const d = await tops(page);
    const u1 = await underPoint(page, P.x, P.y);
    await mousePress(page, P.x, P.y);
    await sleep(600);
    const shift = (d.btn[0]?.y ?? 0) - (c0.btn[0]?.y ?? 0);
    const sameUnder = u0.job === u1.job && u0.decision === u1.decision;
    const wrong = sameUnder ? 0 : state.decisions;
    check(`r6-grow-${engine}-${h} 줄이 늘었다가(${a.rows}→${b.rows}) 끝까지 내린 채 빠짐 → 단추 0px · scrollTop 그대로 · 손 밑 그대로 · 잘못 나간 결정 0`, shift === 0 && d.st === c0.st && sameUnder && wrong === 0, { tableH: [a.tableH, b.tableH, d.tableH], st: [c0.st, d.st], shift, u0: short(u0), u1: short(u1), decisions: state.decisions });
    summary.push(`${h}: 줄 ${a.rows}→${b.rows}→${d.rows} 표 ${a.tableH}→${b.tableH}→${d.tableH} scrollTop ${c0.st}→${d.st} 단추 ${shift}px 손 밑 ${short(u0)}→${short(u1)} 잘못 나간 결정 ${wrong}`);
    await context.close();
  }
  console.log(`MEASURE r6-grow-${engine}: ${summary.join(" | ")}`);
}

/**
 * 검수 r7: 붙은 열 머리가 키보드 초점을 가리지 않는다. (가) 맨 아래 줄에서 k로 한 줄씩 올라갈 때 초점 줄이 머리 밑에 들어가는 px · 제목이
 * 가려진 걸음(두 엔진). (나) 첫 칸의 결정 단추를 머리 바로 밑에 굴려 두고 Shift+Tab → 그 단추가 가려진 px, 그 상태의 Enter가 가려진 채
 * 나갔는가(Chromium — WebKit은 Tab이 단추에 서지 않는다). 머리 높이와 목록의 scroll-padding-top이 같은가도 잰다.
 */
async function focusScene(browser, origin, engine) {
  const summary = [];
  for (const vp of ["1280", "390"]) {
    const viewport = vp === "1280" ? { width: 1280, height: 700 } : { width: 390, height: 900 };
    {
      const { context, page } = await openContext(browser, origin, { scheme: "light", viewport, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
      await threeReady(page);
      await settle(page);
      const pad = await page.evaluate(() => ({ pad: parseFloat(getComputedStyle(document.querySelector("[data-team-board-list]")).scrollPaddingTop), head: document.querySelector('[data-testid="work-jobs-head"]').getBoundingClientRect().height }));
      await page.getByTestId("work-job-row").first().focus();
      await page.keyboard.press("End");
      await sleep(300);
      const n = await page.getByTestId("work-job-row").count();
      const read = () =>
        page.evaluate(() => {
          const list = document.querySelector("[data-team-board-list]");
          const head = document.querySelector('[data-testid="work-jobs-head"]').getBoundingClientRect();
          const a = document.activeElement;
          const li = a?.closest('[data-testid="work-job"]');
          if (!li) return null;
          const r = li.getBoundingClientRect();
          const lr = list.getBoundingClientRect();
          const title = a.querySelector('[data-col="task"] span')?.getBoundingClientRect();
          return { st: list.scrollTop, rowH: r.height, covered: Math.max(0, Math.min(r.bottom, head.bottom) - r.top), titleHidden: title ? title.top < head.bottom - 0.5 : false, lt: lr.top };
        });
      const samples = [];
      for (let i = 0; i < n - 1; i++) {
        await page.keyboard.press("k");
        await sleep(120);
        const s = await read();
        if (s && s.st > 0) samples.push(s);
      }
      const worst = Math.round(Math.max(0, ...samples.map((s) => s.covered)));
      const titleHidden = samples.filter((s) => s.titleHidden).length;
      check(`r7-focus-${engine}-${vp} k로 올라갈 때 초점 줄이 붙은 머리 밑에 가려진 px ≤ 1 · 제목 가려진 걸음 0 · 굴림 위 여백 = 머리 높이`, worst <= 1 && titleHidden === 0 && Math.abs(pad.pad - pad.head) <= 0.5, { worst, titleHidden, pad, steps: samples.length });
      summary.push(`${vp} k: 가려짐 최대 ${worst}px · 제목 가려진 걸음 ${titleHidden}/${samples.length} · 여백 ${pad.pad} / 머리 ${pad.head}`);
      await context.close();
    }
    if (engine === "chromium") {
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
      await threeReady(page);
      await settle(page);
      await page.evaluate(() => {
        const list = document.querySelector("[data-team-board-list]");
        const slots = [...document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job"]')];
        const btn = slots[0].querySelector('[data-decision="approve"]');
        list.scrollTop += btn.getBoundingClientRect().top - list.getBoundingClientRect().top - 2;
      });
      await sleep(200);
      await page.evaluate(() => {
        const slots = [...document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job"]')];
        slots[1].querySelector('[data-testid="work-job-row"]').focus({ preventScroll: true });
      });
      let last = null;
      for (let i = 0; i < 2; i++) {
        await page.keyboard.press("Shift+Tab");
        await sleep(200);
        last = await page.evaluate(() => {
          const head = document.querySelector('[data-testid="work-jobs-head"]').getBoundingClientRect();
          const a = document.activeElement;
          const r = a.getBoundingClientRect();
          return { decision: a.dataset.decision ?? null, h: Math.round(r.height), covered: Math.max(0, Math.round(Math.min(r.bottom, head.bottom) - r.top)) };
        });
      }
      const before = state.decisions;
      await page.keyboard.press("Enter");
      await sleep(500);
      const sent = state.decisions - before;
      const hiddenSent = last.covered >= last.h ? sent : 0;
      check(`r7-tab-${engine}-${vp} 머리 밑에 굴려 둔 결정 단추로 Shift+Tab → 가려짐 0px · 가려진 채 나간 결정 0`, last.decision !== null && last.covered === 0 && hiddenSent === 0, { last, sent });
      summary.push(`${vp} Tab: 「${last.decision}」 가려짐 ${last.covered}/${last.h}px · Enter ${sent}건(가려진 채 ${hiddenSent})`);
      await context.close();
    }
  }
  console.log(`MEASURE r7-focus-${engine}: ${summary.join(" | ")}`);
}

async function touchRevScene(browser, origin, engine) {
  if (engine !== "chromium") return;
  const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: R2_VP["390"], waiting: [], touch: true, server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
  await threeReady(page);
  await settle(page);
  await sleep(1200);
  await installFakeBox(page);
  const cdp = await context.newCDPSession(page);
  const a = await decisionCenter(page, runApproval.runId, "reject");
  const F = { x: a.x, y: a.y + 61 };
  const u0 = await underPoint(page, F.x, F.y);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: F.x, y: F.y, id: 1 }] });
  await sleep(60);
  await page.evaluate(() => window.__fakeBox(61));
  await sleep(1300);
  const u1 = await underPoint(page, F.x, F.y);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(700);
  check(`r3-touchrev-${engine} 손가락을 단추 밖에 댄 채 띠가 서서 다른 줄 「거부」가 손 밑에 옴 → 1.3초 뒤 뗌 = 결정 0건`, u0.decision === null && u1.decision !== null && state.decisions === 0, { u0: short(u0), u1: short(u1), decisions: state.decisions });
  console.log(`MEASURE r3-touchrev-${engine}: 처음 ${short(u0)} → 뗄 때 ${short(u1)} 결정=${state.decisions}`);
  await context.close();
}

/**
 * 내 연속 결정은 막히지 않는다: 손가락으로 네 줄을 차례로(간격 0.3초, 답 60·300ms) — 내 결정은 줄을 옮기지 않으니 막힐 까닭이 없다.
 * 셋째 줄 승인 묻는 run(`runWorking` + `approvalW`)을 넷째 결정자로 둔다.
 */
async function fourRowsScene(browser, origin, engine) {
  const summary = [];
  for (const vp of ["1280", "390"]) {
    for (const delay of [60, 300]) {
      const { context, page, state } = await openContext(browser, origin, { scheme: "light", viewport: R2_VP[vp], waiting: [], touch: true, server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: delay, roundTripMs: 60, patch: new Map([[runWorking.runId, { phase: "awaiting_approval" }]]), extraApprovals: [approvalW] } });
      await page.waitForFunction(() => document.querySelectorAll('[data-section="needsMe"] [data-testid="work-job-approval-approve"]').length === 4, null, { timeout: 15_000 });
      await settle(page);
      const tap = await touchTapper(context, page, engine);
      const looks = [];
      for (const [i, rid] of [runApproval.runId, runApproval2.runId, runApproval3.runId, runWorking.runId].entries()) {
        const c = await decisionCenter(page, rid, i % 2 ? "reject" : "approve");
        looks.push(await guardLookOf(page, rid));
        await tap(c.x, c.y);
        await sleep(300);
      }
      await sleep(delay + 900);
      const ok = state.decisions === 4 && new Set(state.decidedOrder).size === 4 && looks.every((l) => l === false);
      check(`r2-four-${engine}-${vp}-d${delay} 손가락 네 줄 차례로(0.3초) → 4건, 누를 때 막힌 줄 0`, ok, { order: state.decidedOrder.map((x) => x.slice(-2)), looks });
      summary.push(`${vp}/d${delay}=${state.decisions}`);
      await context.close();
    }
  }
  console.log(`MEASURE r2-four-${engine}: ${summary.join(" ")}`);
}

/** owner에게 보일 캡처(수리 1회차): 1280·390 × 밝게·어둡게 — 두 줄 결정 뒤(흐린 결과 요약), 막힌 모양(맨 아래 새 요청이 선 직후). */
async function r2Shots(browser, origin) {
  for (const scheme of ["light", "dark"]) {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 1100 }]) {
      const { context, page, state } = await openContext(browser, origin, { scheme, viewport, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
      await threeReady(page);
      await settle(page);
      const tag = `${viewport.width}-${scheme}`;
      const a = await decisionCenter(page, runApproval.runId, "approve");
      await mousePress(page, a.x, a.y);
      await settledIn(page, runApproval.runId);
      const b = await decisionCenter(page, runApproval2.runId, "reject");
      await mousePress(page, b.x, b.y);
      await settledIn(page, runApproval2.runId);
      await page.mouse.move(5, 5);
      await sleep(300);
      await shot(page, `5738r2-1-two-decided-${tag}`);
      state.patch = new Map([[runWorking.runId, { phase: "awaiting_approval" }]]);
      state.extraApprovals = [approvalW];
      await page.evaluate(() => {
        window.__capture5640Advance(31_000);
        window.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForFunction(() => document.querySelector('[data-testid="work-jobs-reveal-new"]') !== null, null, { timeout: 8000, polling: "raf" });
      await shot(page, `5738r2-2-new-request-header-${tag}`);
      check(`r2-shots-${tag} 가로 넘침 0`, (await overflowX(page)) === 0, await overflowX(page));
      await context.close();
    }
  }
}

/**
 * 수리 3회차 L1: 막힌 동안 결정 단추는 알약 모양(채움)을 그대로 두고 흐리게만 선다. 밝게 1280 · 어둡게 390의 보통 / 막힘 한 쌍 + 자리·크기 0px 변화 · 채움 그대로 · 투명도 0.5.
 */
async function guardLookShots(browser, origin) {
  const summary = [];
  for (const [scheme, viewport] of [["light", { width: 1280, height: 900 }], ["dark", { width: 390, height: 1500 }]]) {
    const { context, page } = await openContext(browser, origin, { scheme, viewport, waiting: [], server: { twoDeciders: true, threeDeciders: true, decisionDelayMs: 60, roundTripMs: 60 } });
    await threeReady(page);
    await settle(page);
    await sleep(1200);
    await installFakeBox(page);
    const look = () =>
      page.evaluate((rid) => {
        const li = document.querySelector(`[data-section="needsMe"] [data-job-id="${rid}"]`).closest('[data-testid="work-job"]');
        const of = (w) => {
          const el = li.querySelector(`[data-decision="${w}"]`);
          const r = el.getBoundingClientRect();
          const c = getComputedStyle(el);
          return { w: r.width, h: r.height, bg: c.backgroundColor, color: c.color, op: c.opacity, cursor: c.cursor, li: li.getBoundingClientRect().top };
        };
        return { approve: of("approve"), reject: of("reject"), guarded: li.hasAttribute("data-arrival-guard") };
      }, runApproval.runId);
    await page.mouse.move(5, 5);
    const n = await look();
    await shot(page, `5738r3-look-normal-${viewport.width}-${scheme}`);
    // 띠(흉내 상자)가 서서 줄이 밀리면 막힌다(줄 위치가 아니라 단추의 막힌 모양만 잰다).
    await page.evaluate(() => window.__fakeBox(45));
    await sleep(100);
    const g = await look();
    await shot(page, `5738r3-look-guarded-${viewport.width}-${scheme}`);
    const same = (k) => n[k].w === g[k].w && n[k].h === g[k].h && n[k].bg === g[k].bg;
    check(`r3-look-${scheme}-${viewport.width} 막힌 단추: 크기 0px 변화 · 채움 그대로 · 투명도 0.5 · not-allowed`, g.guarded === true && same("approve") && same("reject") && g.approve.op === "0.5" && g.reject.op === "0.5" && n.approve.op === "1" && g.approve.cursor === "not-allowed", { n, g });
    summary.push(`${scheme}-${viewport.width}: 승인 ${g.approve.w}x${g.approve.h} 채움 ${g.approve.bg} 투명도 ${g.approve.op}`);
    await context.close();
  }
  console.log(`MEASURE r3-look: ${summary.join(" | ")}`);
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  // `CAPTURE_DIST`: 다른 빌드 폴더를 띄운다(수리 전 빌드로 같은 장면의 RED를 재려고, #5712).
  const extraArgs = process.env.CAPTURE_DIST ? ["--outDir", resolve(process.env.CAPTURE_DIST)] : [];
  const preview = await startGuardedPreview({ webRoot: WEB_ROOT, port: PORT, portEnvVar: "CAPTURE_PORT", extraArgs });
  const browser = await chromium.launch();
  try {
    if (ONLY === "" || ONLY === "scenes") {
      for (const scheme of ["light", "dark"]) {
        for (const viewport of [{ width: 1280, height: 800 }, { width: 900, height: 800 }, { width: 390, height: 844 }]) {
          await scene(browser, preview.origin, scheme, viewport, `${viewport.width}-${scheme}`);
        }
      }
    }
    if (ONLY === "" || ONLY === "zoom") await zoomScene(browser, preview.origin);
    if (ONLY === "" || ONLY === "selected") {
      await selectedScene(browser, preview.origin, "light");
      await selectedScene(browser, preview.origin, "dark");
    }
    if (ONLY === "" || ONLY === "jump") {
      await jumpScene(browser, preview.origin, "light");
      await jumpScene(browser, preview.origin, "dark");
    }
    if (ONLY === "" || ONLY === "enter") await enterScene(browser, preview.origin);
    if (ONLY === "" || ONLY === "desktop") {
      await desktopScene(browser, preview.origin, "light");
      await desktopScene(browser, preview.origin, "dark");
    }
    if (ONLY === "" || ONLY === "decide") {
      await decideScene(browser, preview.origin, "light");
      await decideScene(browser, preview.origin, "dark");
    }
    if (ONLY === "" || ONLY === "h1" || ONLY === "double") {
      await doublePressScene(browser, preview.origin, { width: 1280, height: 800 });
      await doublePressScene(browser, preview.origin, { width: 390, height: 844 });
      await heldShot(browser, preview.origin, { width: 1280, height: 800 });
      await heldShot(browser, preview.origin, { width: 390, height: 844 });
    }
    if (ONLY === "" || ONLY === "h1") await enterRepeatScene(browser, preview.origin);
    if (ONLY === "" || ONLY === "h1" || ONLY === "receipts") {
      for (const scheme of ["light", "dark"]) {
        for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) await rejectReceiptScene(browser, preview.origin, scheme, viewport);
      }
    }
    if (ONLY === "" || ONLY === "matrix") {
      await matrixScene(browser, preview.origin, "chromium");
      const wk = await webkit.launch();
      try {
        await matrixScene(wk, preview.origin, "webkit");
      } finally {
        await wk.close();
      }
    }
    if (ONLY === "" || ONLY === "h1" || ONLY === "shift") await shiftGuardScene(browser, preview.origin);
    if (ONLY === "" || ONLY === "fix5") {
      await scatterScene(browser, preview.origin, "chromium");
      await threeRowsScene(browser, preview.origin, "chromium");
      const wk = await webkit.launch();
      try {
        await scatterScene(wk, preview.origin, "webkit");
        await threeRowsScene(wk, preview.origin, "webkit");
      } finally {
        await wk.close();
      }
      await bottomRowScene(browser, preview.origin);
      await finishOnApproveScene(browser, preview.origin);
      await nextAskScene(browser, preview.origin);
      await guardLookScene(browser, preview.origin);
      await queuedChipScene(browser, preview.origin);
    }
    if (ONLY === "" || ONLY === "fix5738" || ONLY.startsWith("fix5738:")) {
      const parts = ONLY.startsWith("fix5738:") ? ONLY.slice(8).split(",") : ["n1", "rows", "slow", "still", "move0", "shots"];
      const wk = await webkit.launch();
      try {
        for (const [engine, b] of [["chromium", browser], ["webkit", wk]].filter(([e]) => ENGINES === "" || ENGINES.split(",").includes(e))) {
          if (parts.includes("n1")) await n1Scene(b, preview.origin, engine);
          if (parts.includes("rows")) await delayRowsScene(b, preview.origin, engine);
          if (parts.includes("slow")) await slowFailScene(b, preview.origin, engine);
          if (parts.includes("still")) await stillScene(b, preview.origin, engine);
          if (parts.includes("move0")) await moveZeroScene(b, preview.origin, engine);
        }
        if (parts.includes("shots")) await slotShots(browser, preview.origin);
      } finally {
        await wk.close();
      }
    }
    if (ONLY === "" || ONLY === "fix5738r2" || ONLY.startsWith("fix5738r2:")) {
      const parts = ONLY.startsWith("fix5738r2:") ? ONLY.slice(10).split(",") : ["below", "band", "conn", "scroll", "hold", "wheelmix", "clamp", "nearend", "r5", "grow", "focus", "touchrev", "four", "shots", "look"];
      const wk = await webkit.launch();
      try {
        for (const [engine, b] of [["chromium", browser], ["webkit", wk]].filter(([e]) => ENGINES === "" || ENGINES.split(",").includes(e))) {
          if (parts.includes("below")) await belowScene(b, preview.origin, engine);
          if (parts.includes("band")) await bandScene(b, preview.origin, engine);
          if (parts.includes("conn")) await connScene(b, preview.origin, engine);
          if (parts.includes("scroll")) await scrollScene(b, preview.origin, engine);
          if (parts.includes("hold")) await holdScene(b, preview.origin, engine);
          if (parts.includes("wheelmix")) await wheelMixScene(b, preview.origin, engine);
          if (parts.includes("clamp")) await clampScene(b, preview.origin, engine);
          if (parts.includes("nearend")) await nearEndScene(b, preview.origin, engine);
          if (parts.includes("r5")) await r5Scene(b, preview.origin, engine);
          if (parts.includes("grow")) await growScene(b, preview.origin, engine);
          if (parts.includes("focus")) await focusScene(b, preview.origin, engine);
          if (parts.includes("touchrev")) await touchRevScene(b, preview.origin, engine);
          if (parts.includes("four")) await fourRowsScene(b, preview.origin, engine);
        }
        if (parts.includes("shots")) await r2Shots(browser, preview.origin);
        if (parts.includes("look")) await guardLookShots(browser, preview.origin);
      } finally {
        await wk.close();
      }
    }
    if (ONLY === "" || ONLY === "fix5712") {
      const wk = await webkit.launch();
      try {
        for (const [engine, b] of [["chromium", browser], ["webkit", wk]].filter(([e]) => ENGINES === "" || ENGINES.split(",").includes(e))) {
          await mixedScene(b, preview.origin, engine);
          await threeRowsEvenScene(b, preview.origin, engine);
          await repressSecondScene(b, preview.origin, engine);
        }
      } finally {
        await wk.close();
      }
    }
    if (ONLY === "" || ONLY === "fix5" || ONLY === "box") {
      await boxScene(browser, preview.origin, "chromium");
      await wheelScene(browser, preview.origin, "chromium");
      const wk = await webkit.launch();
      try {
        await boxScene(wk, preview.origin, "webkit");
        await wheelScene(wk, preview.origin, "webkit");
      } finally {
        await wk.close();
      }
    }
  } finally {
    await browser.close();
    await preview.stop?.();
  }
  console.log(`\n${shots.length} captures in ${OUT_DIR}`);
  if (failures.length > 0) {
    console.error(`\n${failures.length}개 단언 실패`);
    process.exit(1);
  }
}
main().then(() => process.exit(0)).catch((e) => {
  console.error(e);
  process.exit(1);
});
