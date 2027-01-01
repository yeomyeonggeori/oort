#!/usr/bin/env node
// GATE: U4-6W — 컴포저의 완성·문장의 격·경계의 색·묘비의 접힘
// (정본: research/2026-08-05-chat-ui-audit.md §4 U4-f(H-10·M-7)·H-11 /
//  research/2026-08-05-u44-design-review.md M-3·D-2·C-1 /
//  research/2026-08-06-u45-design-review.md M-1 / 이슈 1100 이탈 1)
//
// 이 게이트가 지키는 것은 「기능이 있는가」가 아니라 **그것이 사람에게 참인가**다.
//
//   1. 쓰던 글은         채널을 옮겨도, 창을 다시 열어도 남는다. 보내면 사라진다 —
//      사라지지 않는다   화면에 없는 글이 저장소에 남으면 다음 방문에 유령이 온다.
//   2. 못 보낼 때는      연결이 끊기면 전송이 막히고 **왜**가 화면에 있다. 입력창은
//      막고 말한다       잠기지 않는다: 쓰는 것까지 막을 이유가 없고, 그동안 쓴
//                        글은 1번이 지킨다.
//   3. 상자는 접힌 줄도  줄바꿈 없는 한 문단이 창 폭에서 세 줄로 접히면 상자도
//      따라 자란다       세 줄이 된다. 앞 판은 `\n`만 세어 이 경우를 못 봤다.
//   4. 글쇠를 적지        입력칸 아래에 「Enter로 보내기 …」 줄이 없다(owner 2026-12-26). 그 자리는 1:1 안내와
//      않는다           링크 안내만 쓰고, 할 말이 없으면 폭만 남긴다.
//   5. 카드의 세 문장이  영수증 > 오프라인 > 안내. 격이 다르면 옷도 다르다 —
//      같은 옷을 입지 않는다  앞 판은 셋 다 `text-meta text-ink-muted` 한 벌이었다.
//   6. 경계의 색이       안읽음 구분선의 라벨과 rule이 같은 색이고, 그 색은 조용한
//      계약이다          표지와도 에이전트 정체와도 위험과도 다르다.
//   7. 복구 표지가       화면에 seq가 없고, 낭독은 「이 줄 위까지」로 그 자리를
//      내부 어휘를 안 쓴다  말로 되돌려 받는다. 진단 값(`data-seq`)은 남는다.
//      남의 새 줄에만 선다  그리고 표지는 복구가 **남의 새 줄**을 들였을 때만 선다:
//      (#4328)            되쏠 것이 없는 재구독과 내 줄만 되쏜 재연결에는 서지 않는다.
//   8. 지워진 것들이     연속 묘비는 한 줄로 접히고 그 줄이 몇 개를 대신하는지
//      자리를 덜 먹는다  말한다. 그리고 접힌 원본을 겨눈 인용은 **그것을 대신해
//                        서 있는 행**에 착지한다 (이슈 1105가 고친 거짓 지시).
//   9. 손가락이 닿는다   hover 없는 기기에서 접기 토글의 타깃이 24px 이상이다
//                        (WCAG 2.5.8).
//  10. 아바타가 얼굴이다 32px, 사람과 에이전트가 모양으로도 갈리고, 명부에 없는
//                        작성자는 uuid 첫 글자를 이니셜인 척 그리지 않는다.
//  11. 빈 채널의 첫 문이  메시지 0인 채널에서 맨 앞에 서는 액션이 「첫 메시지
//      이 컴포저다        쓰기」이고, 누르면 캐럿이 이 컴포저에 온다. 멤버 추가는
//      (#1536)            지워지지 않고 뒤에 서며, 위계는 채움 순서로 잰다.
//  12. 이모지 삽입은      선택 영역을 바꾸고 surrogate pair 바로 뒤에 캐럿을 둔다.
//      캐럿을 지킨다       고른 뒤에는 입력창으로 돌아와 이어 쓸 수 있다.
//  13. 두 컴포저가        스레드도 멘션 목록·Esc 한 층·첨부 진입점을 채널과 같이
//      같은 내용을 받는다 쓴다. 설정인 모델/강도만 의도적으로 남긴다.
//
// 이름 붙은 red proof (전부 CSS/DOM/저장소만 건드린다 — 제품 소스는 그대로다):
//   COMPOSER_GATE_PROVE_RED_DRAFT=1     "a half-written message did not survive"
//   COMPOSER_GATE_PROVE_RED_OFFLINE=1   "the composer never says why it will not send"
//   COMPOSER_GATE_PROVE_RED_GROW=1      "a wrapped paragraph does not grow the box"
//   COMPOSER_GATE_PROVE_RED_TOMBSTONE=1 "the fold hides a count it refuses to state"
//   COMPOSER_GATE_PROVE_RED_STANDIN=1   "a quote into a folded tombstone lands nowhere"
//   COMPOSER_GATE_PROVE_RED_TAP=1       "a finger cannot reliably hit the fold toggle"
//   COMPOSER_GATE_PROVE_RED_SPACING=1   "composer action slot geometry drifted"
//   COMPOSER_GATE_PROVE_RED_FIRST_ACTION=1
//     "an empty channel offers no door to the first message" — 실측 F5 당시의
//     화면 그대로다: 첫 행동 버튼을 DOM에서 걷어내면 멤버 추가 하나만 남는다.
//
// 값의 정본은 소스를 읽는다(`--touch-target`, `AVATAR_SIZE`). 여기 베껴 적으면
// 두 벌이 조용히 갈라지고, 이 레포는 U4-4R W-2에서 그 값을 이미 치렀다.
//
// 꼴 (#6999): 타임라인 갈래(5 ~ 8 · 10 · 13)는 줄 보기 장면(개인 설정 `bubble.layout = "row"`)에서 먼저, 기본 꼴인 말풍선
// 장면에서 다시 돈다. 말풍선에서 8번의 「접힌 줄의 저자」는 말풍선이 서는 쪽(내 글 = 내 쪽)이고, 10번의 얼굴은 모양 묶음 끝
// 말풍선 옆 사진(코어 `bubbleLayout`의 지름)이다.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as playwright from "playwright";
import { startGuardedPreview } from "./preview-guard.mjs";
import { landingClass } from "./landing-class.mjs";
import { advanceToAccount } from "../e2e/advanceOnboarding.mjs";
import { assertLayout, openLayout } from "./message-layout.mjs";
import { readSharedTokensCss } from "../scripts/lib/cssSource.mjs";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 24px 최소 타깃의 정본은 `tokens.css` 공용 정의다. */
function touchTargetPx() {
  const css = readSharedTokensCss();
  const match = css.match(/--touch-target:\s*(\d+)px/);
  if (match === null) {
    throw new Error("tokens.css의 --touch-target을 읽지 못했다");
  }
  return Number(match[1]);
}

/** 말풍선 꼴의 상대 사진 지름의 정본은 코어 `bubbleLayout`이다(ADR-0189 증보 8 D-2, #6999). */
function bubbleAvatarSizePx() {
  const source = readFileSync(
    resolve(webRoot, "../../packages/momo-core/src/features/timeline/bubbleLayout.ts"),
    "utf8"
  );
  const match = source.match(/BUBBLE_AVATAR_SIZE = \{ desktop: (\d+), phone: \d+ \}/);
  if (match === null) throw new Error("코어 bubbleLayout의 사진 지름을 읽지 못했다");
  return Number(match[1]);
}

/** 아바타 지름의 정본은 코어다. */
function avatarSizePx() {
  const source = readFileSync(
    resolve(webRoot, "../../packages/momo-core/src/features/workspace/avatar.ts"),
    "utf8"
  );
  const match = source.match(/export const AVATAR_SIZE = (\d+);/);
  if (match === null) {
    throw new Error("코어의 AVATAR_SIZE를 읽지 못했다");
  }
  return Number(match[1]);
}

/**
 * 오프라인 문장의 정본은 사전이다 (U4-6 리뷰 H-1, #5239).
 *
 * 이 게이트는 문장 조각("쓰던 글은 그대로 남습니다")을 손으로 적고 있었고, 그 조각은 **웹만 쓰던 판**의
 * 것이었다. 값이 코어로 올라간 뒤에는 코어 상수를 읽었고, 이제 입력창의 막힘 줄은 막은 **원인**에 따라 연결
 * 상태 모델이 고른 사전 문장이다. 이 게이트가 거는 것은 기기 오프라인(`context.setOffline(true)`)이라
 * `connection.composer.offline`이고, 한국어 컨텍스트에서 읽는다. 손으로 적으면 이 게이트는 화면을 지키는 것이
 * 아니라 화면의 문장이 고쳐지는 것을 막는 쪽이 된다. 아바타 지름과 같은 방법으로 읽는다.
 */
function composerOfflineCopy() {
  const source = readFileSync(
    resolve(
      webRoot,
      "../../packages/momo-core/src/i18n/catalogs/ko-KR/connection.json"
    ),
    "utf8"
  );
  const text = JSON.parse(source)["connection.composer.offline"];
  if (typeof text !== "string" || text === "") {
    throw new Error("한국어 사전의 connection.composer.offline을 읽지 못했다");
  }
  return text;
}

/**
 * 빈 대화가 내놓는 두 액션의 라벨. 정본은 코어다 (#1536) — 오프라인 문장과 같은
 * 이유로, 그리고 같은 방법으로 읽는다. 여기 손으로 적으면 이 게이트는 화면을
 * 지키는 것이 아니라 화면의 문장이 고쳐지는 것을 막는 쪽이 된다.
 */
function emptyActionLabels() {
  const catalog = JSON.parse(
    readFileSync(
      resolve(
        webRoot,
        "../../packages/momo-core/src/i18n/catalogs/ko-KR/timeline.json"
      ),
      "utf8"
    )
  );
  const read = (key) => {
    const text = catalog[key];
    if (typeof text !== "string" || text === "") {
      throw new Error(`한국어 사전의 ${key}를 읽지 못했다`);
    }
    return text;
  };
  return {
    write: read("timeline.emptyChannel.writeAction"),
    addMember: read("timeline.emptyChannel.addMemberAction"),
  };
}

const TOUCH_TARGET = touchTargetPx();
const AVATAR_SIZE = avatarSizePx();
const BUBBLE_AVATAR_SIZE = bubbleAvatarSizePx();
const COMPOSER_OFFLINE_LINE = composerOfflineCopy();
const EMPTY_ACTIONS = emptyActionLabels();
const LANDING_CLASS = landingClass(webRoot);

const port = Number(process.env.COMPOSER_GATE_PORT || 5198);
const engines = (process.env.COMPOSER_GATE_ENGINES || "chromium,webkit").split(",").map((name) => name.trim()).filter(Boolean);
const origin = `http://127.0.0.1:${port}`;

const workspaceId = "00000000-0000-7000-8000-000000000001";
const memberId = "00000000-0000-7000-8000-000000000101";
const peerId = "00000000-0000-7000-8000-000000000102";
const agentId = "AAAAAAAA-AAAA-7AAA-8AAA-AAAAAAAAA613";
const channelA = "00000000-0000-7000-8000-000000000201";
const channelB = "00000000-0000-7000-8000-000000000202";

const proveRedDraft = process.env.COMPOSER_GATE_PROVE_RED_DRAFT === "1";
const proveRedOffline = process.env.COMPOSER_GATE_PROVE_RED_OFFLINE === "1";
const proveRedGrow = process.env.COMPOSER_GATE_PROVE_RED_GROW === "1";
const proveRedTombstone = process.env.COMPOSER_GATE_PROVE_RED_TOMBSTONE === "1";
const proveRedStandIn = process.env.COMPOSER_GATE_PROVE_RED_STANDIN === "1";
const proveRedTap = process.env.COMPOSER_GATE_PROVE_RED_TAP === "1";
const proveRedSpacing = process.env.COMPOSER_GATE_PROVE_RED_SPACING === "1";
const proveRedFirstAction =
  process.env.COMPOSER_GATE_PROVE_RED_FIRST_ACTION === "1";

// 접힐 묘비 넷과, 그중 하나를 가리키는 인용 답글.
const TOMB_HEAD = "0199cccc-0000-7000-8000-0000000000c1";
const TOMB_2 = "0199cccc-0000-7000-8000-0000000000c2";
const TOMB_3 = "0199cccc-0000-7000-8000-0000000000c3";
const TOMB_4 = "0199cccc-0000-7000-8000-0000000000c4";
const QUOTING_MSG = "0199cccc-0000-7000-8000-0000000000c9";
const LONG_MSG = "0199cccc-0000-7000-8000-0000000000d1";
const APPROVAL_MSG = "0199cccc-0000-7000-8000-0000000000e1";
const FOLDABLE_MSG = "0199cccc-0000-7000-8000-0000000000e2";
// 7번이 끊긴 구간에서 되쏘는 줄 둘: 내 줄(7b)과 남의 줄(7c). 이 판의 어느 페이지에도 없는 새 id다.
const REPLAYED_OWN_MSG = "0199cccc-0000-7000-8000-0000000000f2";
const REPLAYED_PEER_MSG = "0199cccc-0000-7000-8000-0000000000f3";

/** 접기 예산을 넘기는 답변 하나. 9번(터치 타깃)이 겨누는 컨트롤이 여기서 난다. */
const FOLDABLE_BODY = [
  "드레인 로그 전문입니다.",
  "",
  "```sh",
  ...Array.from(
    { length: 40 },
    (_, i) => `2026-08-06T09:1${i % 10}:00Z drain batch=${i + 1} lag=12ms`
  ),
  "```",
].join("\n");

/** 줄바꿈이 하나도 없는 한 문단. 이것이 자라야 3번이 참이다. */
const WRAPPED_PARAGRAPH =
  "배포 롤백의 원인은 outbox drain 워커가 배치 크기를 200으로 올린 뒤부터 " +
  "커넥션 풀을 다 쓰고 있었다는 점이고, 그래서 relay가 프레임을 놓친 구간이 " +
  "정확히 그 시간대와 겹칩니다. 배치 크기를 되돌리고 풀 상한을 함께 올리는 " +
  "쪽으로 정리하겠습니다. 재현 절차와 대시보드 링크는 스레드에 이어서 " +
  "남기고, 되돌린 뒤의 지연 곡선은 내일 아침에 다시 확인하겠습니다.";

const session = {
  accessToken: "gate-only-not-a-credential",
  refreshToken: "gate-only-not-a-credential",
  member: {
    id: memberId,
    workspaceId,
    kind: "human",
    displayName: "한지후",
    handle: "jihu",
  },
  realtimeWebSocketUrl: "ws://composer-gate.invalid/connection/websocket",
};

function member(over) {
  return {
    workspaceId,
    status: "active",
    role: "member",
    channelCount: 2,
    channelIds: [channelA, channelB],
    capabilities: [],
    createdAtMs: 0,
    updatedAtMs: 0,
    ...over,
  };
}

const roster = [
  member({
    id: memberId,
    kind: "human",
    role: "owner",
    displayName: "한지후",
    handle: "jihu",
  }),
  member({
    id: peerId,
    kind: "human",
    displayName: "이도현",
    handle: "dohyun",
  }),
  member({
    id: agentId,
    kind: "agent",
    displayName: "김인턴",
    handle: "kim-intern",
    ownerHumanId: memberId,
    agentModel: "hermes-agent",
  }),
];

const channels = [
  {
    id: channelA,
    workspaceId,
    kind: "public",
    name: "release-2026-08",
    muted: false,
  },
  {
    id: channelB,
    workspaceId,
    kind: "public",
    name: "infra-alerts",
    muted: false,
  },
];

function todayAt(hour, minute) {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  return d.getTime();
}

const FIRST_AT = todayAt(9, 0);

function row(channelId, over) {
  return {
    channelId,
    hlcCount: 0,
    type: "text",
    state: "sent",
    ...over,
    hlcTs: over.hlcTs ?? over.createdAtMs,
  };
}

/**
 * 승인 요청 한 건. 모양은 `AgentGatewayRoutes.approvalRequestProps` 이고,
 * 불투명하게 남아야 할 필드(`arguments`·`tool_grant`)도 함께 실어 그것들이
 * 화면에 새지 않는 것까지 이 판에서 본다.
 */
function approvalRow(reversible) {
  return row(channelA, {
    id: APPROVAL_MSG,
    seq: 250,
    authorMemberId: agentId,
    type: "approval_request",
    body: "승인 필요: 빌드 캐시 정리",
    createdAtMs: FIRST_AT + 20 * 600_000,
    props: {
      approval_id: "0199aa11-2222-7000-8000-0000000000a1",
      run_id: "0199aa11-2222-7000-8000-0000000000b2",
      channel_id: channelA,
      action_type: "shell",
      tier: "workspace_write",
      call_id: "call_9f31",
      tool_name: "shell",
      title: "빌드 캐시 정리",
      summary: "빌드 산출물 디렉터리를 지웁니다.",
      arguments: { command: "rm -rf build/", cwd: "/tmp/gate" },
      tool_grant: { grant_id: "g-31", scopes: ["shell:write"] },
      status: "pending",
      source: "hermes_gateway",
      // 되돌릴 수 있는지 모르는 요청(서버가 말하지 않음)이 기본이다.
      ...(reversible ? { is_reversible: true, decision_mode: "inline" } : {}),
    },
  });
}

const FILLER = 8;
/** 막 선 카드는 1초 동안 누름을 받지 않는다(`useArrivalGuard`). */
const ARRIVAL_GUARD_MS = 1_100;

function pageA(reversible) {
  const rows = [];
  for (let i = 0; i < FILLER; i++) {
    rows.push(
      row(channelA, {
        id: `0199cccc-0000-7000-8000-${String(i + 1).padStart(12, "0")}`,
        seq: 100 + i,
        authorMemberId: i % 2 === 0 ? peerId : memberId,
        body: `릴리스 점검 ${i + 1}: 스테이징 확인했습니다.`,
        createdAtMs: FIRST_AT + i * 600_000,
      })
    );
  }
  const base = FIRST_AT + FILLER * 600_000;
  const tombAt = Math.ceil((base + 1_200_000) / 60_000) * 60_000;
  rows.push(
    // 긴 한 문단 — 접기 예산 아래로 짧게 유지해 접기 컨트롤이 붙지 않는다.
    row(channelA, {
      id: LONG_MSG,
      seq: 200,
      authorMemberId: agentId,
      body: WRAPPED_PARAGRAPH,
      createdAtMs: base,
    }),
    approvalRow(reversible),
    row(channelA, {
      id: FOLDABLE_MSG,
      seq: 255,
      authorMemberId: agentId,
      body: FOLDABLE_BODY,
      createdAtMs: base + 900_000,
    }),
    // 한 저자의 묘비 넷. 첫 번째가 묶음의 머리이고 나머지 셋이 그 밑으로 접힌다.
    // 같은 사람 묶음은 같은 로컬 분까지만 이어진다(#5603). 넷을 한 분 안(tombAt 부터 10초 간격)에 둔다.
    row(channelA, {
      id: TOMB_HEAD,
      seq: 260,
      authorMemberId: memberId,
      body: null,
      state: "deleted",
      createdAtMs: tombAt,
    }),
    row(channelA, {
      id: TOMB_2,
      seq: 261,
      authorMemberId: memberId,
      body: null,
      state: "deleted",
      createdAtMs: tombAt + 10_000,
    }),
    row(channelA, {
      id: TOMB_3,
      seq: 262,
      authorMemberId: memberId,
      body: null,
      state: "deleted",
      createdAtMs: tombAt + 20_000,
    }),
    row(channelA, {
      id: TOMB_4,
      seq: 263,
      authorMemberId: memberId,
      body: null,
      state: "deleted",
      createdAtMs: tombAt + 30_000,
    }),
    // 접힌 묘비 하나(TOMB_3)를 가리키는 인용. 서버가 원본 스냅샷을 동봉한다.
    row(channelA, {
      id: QUOTING_MSG,
      seq: 264,
      authorMemberId: peerId,
      body: "이거 왜 지웠어요?",
      createdAtMs: base + 1_400_000,
      replyToId: TOMB_3,
      replyTo: {
        id: TOMB_3,
        seq: 262,
        authorMemberId: memberId,
        state: "deleted",
        body: null,
        createdAtMs: tombAt + 20_000,
      },
    })
  );
  return rows;
}

function pageB() {
  return [
    row(channelB, {
      id: "0199bbbb-0000-7000-8000-000000000001",
      seq: 10,
      authorMemberId: peerId,
      body: "알림 라우팅 규칙 정리했습니다.",
      createdAtMs: FIRST_AT,
    }),
  ];
}

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function wait(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

async function installRealtimeSocket(page) {
  await page.addInitScript(() => {
    const sockets = new Set();
    // 스트림 위치. 되쏜 줄마다 하나씩 오르고, 구독 응답이 그 꼭대기를 말한다.
    let offset = 0;
    // 다음 재구독 응답에 실어 되쏠 줄(`__composerGateQueueReplay`). 진짜 서버가 `recovered: true`
    // 와 함께 끊긴 구간의 줄을 구독 응답의 `publications` 로 돌려주는 모양 그대로다 — 복구 표지의
    // 판정(#4328)이 기대는 경계(centrifuge-js 가 이 줄들을 `subscribed` 직후 동기로 흘린다)가
    // 가짜 소켓이 아니라 진짜 클라이언트 라이브러리 위에서 재어진다. 채널마다 따로 쌓는다:
    // 같은 연결에 `ch:` 구독이 여럿일 수 있어 채널 A의 줄이 다른 채널의 응답에 실리면 안 된다.
    const replayQueue = [];
    // 채널별 구독 응답 횟수. 재구독이 **실제로** 있었는지 세는 쪽이 이 숫자라서, 「표지가 없다」를
    // 단정하는 판이 재구독이 아직 오지 않아서 비어 있는 것과 구별된다.
    const subscribeCounts = new Map();

    function takeReplay(channel) {
      const name = channel.toUpperCase();
      const mine = replayQueue.filter((entry) => name.endsWith(`.${entry.channelId}`));
      for (const entry of mine) {
        replayQueue.splice(replayQueue.indexOf(entry), 1);
      }
      return mine.map((entry) => ({ data: entry.frame, offset: ++offset }));
    }

    class GateWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      constructor(url) {
        this.url = url;
        this.readyState = GateWebSocket.CONNECTING;
        this.subscriptions = new Set();
        sockets.add(this);
        queueMicrotask(() => {
          this.readyState = GateWebSocket.OPEN;
          this.onopen?.(new Event("open"));
        });
      }

      send(data) {
        const replies = [];
        for (const line of String(data).trim().split("\n")) {
          const command = JSON.parse(line);
          if (command.connect) {
            replies.push({
              id: command.id,
              connect: { client: "composer-gate", version: "6" },
            });
          } else if (command.subscribe) {
            const channel = command.subscribe.channel;
            this.subscriptions.add(channel);
            subscribeCounts.set(channel, (subscribeCounts.get(channel) ?? 0) + 1);
            // 응답의 `offset` 이 되쏜 줄의 offset 을 포함하도록 먼저 비운다.
            const publications = takeReplay(channel);
            replies.push({
              id: command.id,
              subscribe: {
                recoverable: true,
                positioned: true,
                recovered: true,
                epoch: "composer-gate",
                offset,
                // 서버는 되쏠 것이 없으면 이 키를 싣지 않는다.
                ...(publications.length > 0 ? { publications } : {}),
              },
            });
          } else if (command.unsubscribe) {
            this.subscriptions.delete(command.unsubscribe.channel);
            replies.push({ id: command.id, unsubscribe: {} });
          } else {
            replies.push({ id: command.id });
          }
        }
        queueMicrotask(() => {
          this.onmessage?.(
            new MessageEvent("message", {
              data: replies.map((reply) => JSON.stringify(reply)).join("\n"),
            })
          );
        });
      }

      close() {
        this.readyState = GateWebSocket.CLOSED;
        sockets.delete(this);
        this.onclose?.(new CloseEvent("close", { code: 1000 }));
      }
    }
    window.WebSocket = GateWebSocket;
    window.__composerGateDropSocket = () => {
      for (const socket of [...sockets]) {
        socket.readyState = GateWebSocket.CLOSED;
        sockets.delete(socket);
        socket.onclose?.(new CloseEvent("close", { code: 1006 }));
      }
    };
    window.__composerGateSubscribed = () => {
      for (const socket of sockets) {
        for (const name of socket.subscriptions) {
          if (name.startsWith("ch:")) return true;
        }
      }
      return false;
    };
    // 끊긴 구간에서 놓친 줄을 **다음 재구독 응답**에 실어 되쏜다(`recovered: true` + `publications`).
    // `frame` 은 서버가 채널에 싣는 프레임(`message.new`)이다.
    window.__composerGateQueueReplay = (channelId, frame) => {
      replayQueue.push({ channelId: String(channelId).toUpperCase(), frame });
    };
    window.__composerGateSubscribeCount = (channelId) => {
      const suffix = `.${String(channelId).toUpperCase()}`;
      let total = 0;
      for (const [name, count] of subscribeCounts) {
        if (name.toUpperCase().endsWith(suffix)) total += count;
      }
      return total;
    };
  });
}

async function installRoutes(context, { reversible = false } = {}) {
  await context.route("**/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;

    if (path === "/v1/auth/login") return json(route, session);
    if (path === "/v1/auth/realtime-token") {
      return json(route, {
        token: "gate-realtime-token",
        tokenType: "Bearer",
        expiresAtMs: Date.now() + 60_000,
        ttlSeconds: 60,
        workspaceId,
        memberId,
      });
    }
    if (path === "/v1/auth/refresh") {
      return json(route, {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
      });
    }
    if (path.endsWith("/roster")) return json(route, { members: roster });
    if (path.endsWith("/channels")) return json(route, { channels });
    if (path.endsWith("/read-state")) {
      if (request.method() !== "GET") return json(route, {});
      // 안읽음 경계를 세운다 (D-2를 잴 판). 커서는 묘비 묶음 **앞**에 두어 구분선이
      // 접힌 줄 위에 서게 한다 — 두 표지가 같은 화면에 함께 있어야 색을 대조한다.
      return json(route, {
        read_states: [
          {
            channel_id: channelA,
            last_read_seq: 250,
            latest_seq: 264,
            unread_count: 5,
            mention_count: 0,
          },
        ],
      });
    }
    if (path.endsWith("/reactions")) return json(route, {});
    if (path.endsWith("/huddles/active")) return json(route, { huddle: null });
    if (path.endsWith("/work-sessions")) return json(route, { sessions: [] });
    if (path.endsWith("/replies")) return json(route, { messages: [] });
    if (path.endsWith("/decision")) {
      // 원장이 답한 영수증. 여기서 200을 주므로 카드가 「승인을 기록했습니다」를
      // 말할 수 있다 — 그 문장이 M-3이 「가장 값어치 있는 문장」이라 부른 줄이다.
      return json(route, {
        approval_id: "0199aa11-2222-7000-8000-0000000000a1",
        status: "approved",
        decided_by: memberId,
        decided_at_ms: Date.now(),
      });
    }
    if (path.includes("/approvals")) {
      // 원장 표면은 있다: 카드가 결정 컨트롤을 세울 수 있는 판.
      return json(route, { approvals: [] });
    }

    if (path.endsWith("/messages")) {
      if (request.method() === "POST") {
        const body = JSON.parse(request.postData() ?? "{}");
        const inB = path.includes(channelB);
        return json(
          route,
          row(inB ? channelB : channelA, {
            id: "0199cccc-0000-7000-8000-0000000000f1",
            seq: 300,
            authorMemberId: memberId,
            body: body.body,
            createdAtMs: Date.now(),
          })
        );
      }
      if (url.searchParams.has("after") || url.searchParams.has("before")) {
        return json(route, { messages: [] });
      }
      return json(route, {
        messages: path.includes(channelB) ? pageB() : pageA(reversible),
      });
    }

    if (path.endsWith("/moderation/reports/mine")) return json(route, { reports: [] });
    if (path.endsWith("/members/me/blocks")) return json(route, { blocks: [] });
    return json(route, {});
  });
}

function rowLocator(page, messageId) {
  return page.locator(
    `[data-testid="timeline-message"][data-message-id="${messageId.toLowerCase()}"]`
  );
}

async function login(page) {
  await page.goto(origin, { waitUntil: "networkidle" });
  await advanceToAccount(page);
  await page.getByTestId("login-email").fill("composer@example.test");
  await page.getByTestId("login-password").fill("gate-only");
  await page.getByTestId("login-submit").click();
  await page.getByTestId("channel-item").first().waitFor();
}

async function openChannel(page, channelId) {
  await page.evaluate((id) => {
    window.location.hash = `#/c/${id}`;
  }, channelId);
  await page.getByTestId("composer-input").waitFor({ timeout: 15_000 });
  await page.waitForFunction(() => window.__composerGateSubscribed(), undefined, {
    timeout: 15_000,
  });
  await wait(400);
}

/**
 * 서버가 채널에 싣는 `message.new` 프레임 한 줄. 모양은 `MessageNewEvent`(코어
 * `realtimeEvents.ts`)이고, 이 판의 어느 페이지에도 없는 새 id만 쓴다 — 되쏜 줄이
 * 「이미 든 줄」이면 새것으로 세지지 않아 판정이 아니라 우연을 재게 된다.
 */
function replayFrame({ id, seq, authorMemberId, body }) {
  const at = Date.now();
  return {
    type: "message.new",
    v: 1,
    ts: at,
    seq,
    payload: {
      id,
      channel_id: channelA,
      seq,
      type: "text",
      body,
      author_member_id: authorMemberId,
      hlc_ts: at,
      hlc_count: 0,
      created_at_ms: at,
      state: "sent",
    },
  };
}

/** 다음 재구독 응답에 실을 줄을 큐에 넣는다. */
function queueReplay(page, channelId, frame) {
  return page.evaluate(
    ([id, queued]) => window.__composerGateQueueReplay(id, queued),
    [channelId, frame]
  );
}

/**
 * 소켓을 비정상 종료(1006)로 끊고, centrifuge가 그 채널을 **다시** 구독해 응답이 나갈
 * 때까지 기다린다. 응답 횟수를 세므로 「표지가 없다」는 단정이 재구독이 아직 오지
 * 않아서 비어 있는 것과 구별된다.
 */
async function dropAndWaitResubscribe(page, channelId) {
  const before = await page.evaluate(
    (id) => window.__composerGateSubscribeCount(id),
    channelId
  );
  await page.evaluate(() => window.__composerGateDropSocket());
  await page.waitForFunction(
    ([id, seen]) => window.__composerGateSubscribeCount(id) > seen,
    [channelId, before],
    { timeout: 20_000 }
  );
}

function boxHeight(locator) {
  return locator.evaluate((node) => Math.round(node.getBoundingClientRect().height));
}

function colorOf(locator) {
  return locator.evaluate((node) => getComputedStyle(node).color);
}

// ---- 1~4. 컴포저 (포인터가 있는 창) -----------------------------------------

async function exerciseComposer(browser) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: "reduce",
    // 입력창의 막힘 줄은 사전 문장이고 기기 언어를 따른다. 이 앱의 첫 언어(ko-KR)로 읽는다(#5239).
    locale: "ko-KR",
  });
  const page = await context.newPage();
  await installRealtimeSocket(page);
  await installRoutes(context);
  await login(page);
  await openChannel(page, channelA);

  const input = page.getByTestId("composer-input");
  const send = page.getByTestId("composer-send");

  // ---- 4. 글쇠를 적는 줄은 없다 (owner 2026-12-26) --------------------------
  const cardText = await page.getByTestId("composer").innerText();
  if (/Enter/.test(cardText) || (await page.getByTestId("composer-hint").count()) !== 0) {
    throw new Error(`입력칸이 보내기 · 줄바꿈 글쇠를 다시 적는다: ${JSON.stringify(cardText)}`);
  }

  // ---- 12a. 가운데 자리는 별도 행이 아니라 액션 행의 남는 폭을 쓴다 (#1749) --
  if (proveRedSpacing) {
    await page.addStyleTag({
      content: '[data-testid="composer-meta-empty"]{padding-bottom:26px!important}',
    });
  }
  const spacing = await page.evaluate(() => {
    const input = document.querySelector('[data-testid="composer-input"]');
    const hint = document.querySelector("[data-composer-meta-slot]");
    const actions = document.querySelector('[data-testid="composer-actions"]');
    const send = document.querySelector('[data-testid="composer-send"]');
    if (
      !(input instanceof HTMLElement) ||
      !(hint instanceof HTMLElement) ||
      !(actions instanceof HTMLElement) ||
      !(send instanceof HTMLElement)
    ) {
      return null;
    }
    const actionStyle = getComputedStyle(actions);
    return {
      insideActions: actions.contains(hint),
      actions: Math.round(actions.getBoundingClientRect().height),
      send: Math.round(send.getBoundingClientRect().height),
      paddingBottom: Number.parseFloat(actionStyle.paddingBottom),
    };
  });
  if (
    spacing === null ||
    !spacing.insideActions ||
    Math.abs(spacing.actions - (spacing.send + spacing.paddingBottom)) > 0.1
  ) {
    throw new Error(
      "composer action slot geometry drifted: 힌트는 아이콘과 보내기 사이에 있고 " +
        `액션 행에 새 높이를 만들지 않아야 한다 (${JSON.stringify(spacing)})`
    );
  }
  console.log(
    `[spacing] hint in actions=${spacing.insideActions} · actions ${spacing.actions}px = send ${spacing.send}px + pb ${spacing.paddingBottom}px`
  );

  // ---- 12b. 이모지는 선택 위치에 들어가고 캐럿이 입력으로 돌아온다 ---------
  await input.fill("앞뒤");
  await input.evaluate((node) => node.setSelectionRange(1, 1));
  await page.getByTestId("composer-emoji-trigger").click();
  await page.getByTestId("composer-emoji-picker").waitFor({ state: "visible" });
  // 넣기 고르개는 첫 탭이 「이모티콘」이다(#5482). 🎉 같은 표준 그림 문자는 「이모지」 탭에 있다.
  await page
    .getByTestId("composer-emoji-picker")
    .getByRole("button", { name: "이모지", exact: true })
    .click();
  await page.getByTestId("picker-insert-🎉").waitFor({ state: "visible" });
  await page.getByTestId("picker-insert-🎉").click();
  await wait(100);
  const inserted = await input.evaluate((node) => ({
    value: node.value,
    start: node.selectionStart,
    end: node.selectionEnd,
    focused: document.activeElement === node,
  }));
  if (
    inserted.value !== "앞🎉뒤" ||
    inserted.start !== 3 ||
    inserted.end !== 3 ||
    !inserted.focused
  ) {
    throw new Error(
      `이모지 캐럿 삽입이 어긋났다: ${JSON.stringify(inserted)} (기대 앞🎉뒤 @3)`
    );
  }
  console.log("[emoji] 앞|뒤 -> 앞🎉|뒤, 입력창 포커스 복귀");
  await input.fill("");

  // ---- 3. 접힌 줄도 함께 자란다 (진단 H-10) ---------------------------------
  const oneLine = await boxHeight(input);
  if (proveRedGrow) {
    // red seam: 상자 높이를 한 줄에 못 박는다 = `\n`만 세던 앞 판의 상태.
    await page.addStyleTag({
      content: `[data-testid="composer-input"]{height:${oneLine}px!important}`,
    });
  }
  await input.fill(WRAPPED_PARAGRAPH);
  await wait(200);
  const wrappedHeight = await boxHeight(input);
  const lineHeight = await input.evaluate((node) =>
    Number.parseFloat(getComputedStyle(node).lineHeight)
  );
  console.log(
    `[grow] 한 줄 ${oneLine}px -> 감긴 한 문단 ${wrappedHeight}px (행간 ${lineHeight}px, 개행 0개)`
  );
  // 여유 2px: 한 줄 높이도 상자 높이도 정수로 반올림되므로, 정확히 한 줄만큼
  // 자란 경우가 산술적으로 1~2px 모자라게 측정될 수 있다. 재려는 것은 「한 줄
  // 이상 자랐는가」이지 픽셀 단위의 일치가 아니다.
  if (wrappedHeight < oneLine + lineHeight - 2) {
    throw new Error(
      "a wrapped paragraph does not grow the box: 줄바꿈이 하나도 없는 한 문단이 " +
        `창 폭에서 여러 줄로 접혔는데 상자는 ${wrappedHeight}px 그대로다. 한국어 ` +
        "메시지는 대개 이 모양으로 오고, `\\n`을 세는 구현은 그 전부를 못 본다 " +
        "(진단 H-10)"
    );
  }

  // ---- 1. 초안은 채널을 옮겨도 남는다 ---------------------------------------
  if (proveRedDraft) {
    // red seam: 저장소를 지운다 = 본문이 `useState`에만 있던 상태.
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("momo.draft.")) localStorage.removeItem(key);
      }
      const noop = () => {};
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function patched(key, value) {
        if (String(key).startsWith("momo.draft.")) return noop();
        return original.call(this, key, value);
      };
    });
    await input.fill("");
    await input.fill(WRAPPED_PARAGRAPH);
    await wait(200);
  }
  await openChannel(page, channelB);
  const inB = await input.inputValue();
  if (inB !== "") {
    throw new Error(
      `다른 채널의 초안이 이 채널 입력창에 있다 ("${inB.slice(0, 20)}…"): 초안은 ` +
        "채널의 것이고, 섞이면 사람이 고르지 않은 방에 글이 나간다"
    );
  }
  await openChannel(page, channelA);
  const restored = await input.inputValue();
  console.log(`[draft] 채널 왕복 뒤 복원 ${restored.length}자`);
  if (restored !== WRAPPED_PARAGRAPH) {
    throw new Error(
      "a half-written message did not survive: 채널을 옮겼다 돌아왔더니 쓰던 글이 " +
        `없다(${restored.length}자 / 원래 ${WRAPPED_PARAGRAPH.length}자). 보낸 ` +
        "메시지는 지워도 원장에 남지만, 안 보낸 글은 어디에도 없다 (진단 H-10)"
    );
  }

  // 창을 다시 열어도 남는다 — `sessionStorage`였다면 여기서 사라진다.
  await page.reload({ waitUntil: "networkidle" });
  await openChannel(page, channelA);
  const afterReload = await input.inputValue();
  console.log(`[draft] 새로고침 뒤 복원 ${afterReload.length}자`);
  if (afterReload !== WRAPPED_PARAGRAPH) {
    throw new Error(
      `새로고침에 초안이 사라졌다(${afterReload.length}자): 데스크톱 셸에서는 창을 ` +
        "닫는 것이 곧 앱을 닫는 것이라, 「내일 이어서 쓴다」가 통째로 없어진다"
    );
  }

  // ---- 2. 연결이 끊기면 막고, 말한다 (진단 H-10) ---------------------------
  await context.setOffline(true);
  await wait(400);
  if (proveRedOffline) {
    // red seam: 왜 못 보내는지 말하는 줄을 지운다. 버튼은 여전히 비활성이므로
    // 남는 것은 「눌러도 아무 일이 없는데 이유가 없는」 화면이다.
    await page.addStyleTag({
      content: '[data-testid="composer-offline"]{display:none!important}',
    });
  }
  const offlineLine = page.getByTestId("composer-offline");
  const sendDisabled = await send.isDisabled();
  const inputDisabled = await input.isDisabled();
  const offlineVisible = await offlineLine.isVisible().catch(() => false);
  console.log(
    `[offline] 전송 disabled=${sendDisabled} · 입력창 disabled=${inputDisabled} · 고지 ${offlineVisible}`
  );
  if (!sendDisabled) {
    throw new Error(
      "연결이 끊겼는데 전송 버튼이 살아 있다: 누르면 실패 행 하나를 만들고 끝난다"
    );
  }
  if (inputDisabled) {
    throw new Error(
      "오프라인이라고 입력창까지 잠겼다: 연결이 끊겼다고 글을 못 쓸 이유가 없고, " +
        "그동안 쓴 것은 초안이 지킨다"
    );
  }
  if (!offlineVisible) {
    throw new Error(
      "the composer never says why it will not send: 비활성 버튼은 자기가 왜 " +
        "비활성인지 말하지 못하고, `title`은 포인터가 있어야 열린다"
    );
  }
  const offlineCopy = ((await offlineLine.textContent()) ?? "").trim();
  if (offlineCopy !== COMPOSER_OFFLINE_LINE) {
    throw new Error(
      `오프라인 문장이 사전의 문장이 아니다 ("${offlineCopy}"): 기다리라고만 하고 ` +
        "기다리는 동안 쓴 글을 잃게 하면 그 문장은 거짓이 되고, 막은 원인과 다른 말을 " +
        `하면 사용자가 엉뚱한 곳을 의심한다 — 정본은 "${COMPOSER_OFFLINE_LINE}"`
    );
  }
  await context.setOffline(false);
  await wait(600);
  if (await send.isDisabled()) {
    throw new Error("연결이 돌아왔는데 전송이 여전히 막혀 있다");
  }

  // ---- 1. ↵로 보내면 글과 초안이 사라진다 -----------------------------------
  await input.click();
  await page.keyboard.press("Enter");
  await wait(600);
  const draftAfterSend = await input.inputValue();
  console.log(`[draft] ↵ 전송 뒤 입력창 ${draftAfterSend.length}자`);
  if (draftAfterSend !== "") {
    throw new Error("보냈는데 입력창에 글이 남았다");
  }
  const storedAfterSend = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) => key.startsWith("momo.draft.")).length
  );
  if (storedAfterSend !== 0) {
    throw new Error(
      `보낸 뒤에도 초안이 저장소에 남았다(${storedAfterSend}건): 다음 방문에 방금 ` +
        "보낸 문장이 입력창에 복원돼 두 번 보내진다"
    );
  }

  await context.close();
}

// ---- 5b. 되돌릴 수 있는 요청은 카드에서 바로 답한다 · 세 문장이 같은 옷을 입지 않는다 (design-review M-3, #8567) ----
async function exerciseApproval(browser, layout) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce", locale: "ko-KR" });
  await openLayout(context, layout);
  const page = await context.newPage();
  await installRealtimeSocket(page);
  await installRoutes(context, { reversible: true });
  await login(page);
  await openChannel(page, channelA);
  await rowLocator(page, APPROVAL_MSG).waitFor();
  const card = rowLocator(page, APPROVAL_MSG).getByTestId("agent-card");
  await card.scrollIntoViewIfNeeded();
  await wait(ARRIVAL_GUARD_MS);
  if ((await card.getByTestId("approval-approve").count()) !== 1) throw new Error("되돌릴 수 있는 대기 승인 카드에 결정 단추가 없다");
  const words = (node) => node.evaluate((el) => {
    const style = getComputedStyle(el);
    return { size: Number.parseFloat(style.fontSize), weight: Number(style.fontWeight), color: style.color, width: el.getBoundingClientRect().width };
  });
  await context.setOffline(true);
  await wait(500);
  const blockedNote = card.getByTestId("approval-note-offline");
  if ((await blockedNote.count()) !== 1) {
    throw new Error(
      "연결이 끊겼는데 승인 카드가 버튼을 그대로 세우고 있다: 누르면 결코 나가지 " +
        "않는 요청이고, 그 사실을 말하는 줄이 화면에 없다 (M-3 오프라인 갈래)"
    );
  }
  if ((await card.getByTestId("approval-approve").count()) !== 0) throw new Error("오프라인인데 승인 버튼이 남아 있다");
  const blockedTone = await blockedNote.getAttribute("data-tone");
  const blocked = await words(blockedNote);
  await context.setOffline(false);
  await card.getByTestId("approval-approve").waitFor({ timeout: 5_000 });
  await wait(ARRIVAL_GUARD_MS);
  // 한 번 누르면 결정된다(#3819). 카드는 결과 한 줄로 접히고(#8567), 그 줄이 영수증이다. 보조기술에는 같은 사실을 따로 읽어 준다.
  await card.getByTestId("approval-approve").click();
  const result = card.getByTestId("request-bundle-result");
  await result.waitFor({ timeout: 5_000 });
  await wait(800);
  if ((await card.getByTestId("approval-approve").count()) !== 0) throw new Error("결정했는데 승인 단추가 남아 있다");
  const receipt = card.getByTestId("approval-note-receipt");
  if ((await receipt.count()) !== 1 || (await receipt.textContent()).trim() === "") throw new Error("결정을 보조기술에 알리는 영수증이 없다");
  const said = await words(result);
  console.log(`[card] 결과 "${await result.textContent()}" ${JSON.stringify(said)} · 오프라인 ${JSON.stringify(blocked)} (tone=${blockedTone})`);
  if (said.width < 8 || said.size < blocked.size || said.weight <= blocked.weight) {
    throw new Error("결정한 결과가 오프라인 문장보다 앞에 서지 않는다: 카드에서 가장 값어치 있는 문장이 가장 조용한 차림으로 나온다 (M-3)");
  }
  if (said.color === blocked.color) {
    throw new Error("결정한 결과와 오프라인 문장이 같은 색이다: 하나는 방금 내가 한 행동의 기록이고 하나는 일시적 차단이다");
  }
  if (blockedTone !== "blocked") throw new Error(`오프라인 줄의 격이 blocked가 아니라 ${blockedTone}이다`);
  await context.close();
}

// ---- 5~8. 타임라인 (문장의 격·경계의 색·복구 어휘·묘비의 접힘) ---------------

/** `entryReveal.ts` 의 `SEATED_FRAMES`(3)와 `REVEAL_GAP_PX`(8). */
const SEATED_FRAMES = 3;
const SEATED_GAP_PX = 8;

/**
 * 막 들어온 대화의 자리 잡기가 끝날 때까지 기다린다(#8448). 대화는 바닥에 앉은 뒤에도 `SEATED_FRAMES` 프레임을 더 지켜보고, 그동안 스크립트가
 * 굴린 것(`scrollIntoView`)은 바닥으로 되돌린다: 가상 목록이 밀어낸 것과 구별할 수 없다. 진짜 휠 · 터치 · 키는 되돌리지 않으므로 사람에게는 없는
 * 일이다. 느린 WebKit에서 시험이 그 사이에 줄을 화면 안으로 굴리고 포인터를 올리면, 되돌아간 줄이 포인터를 벗어나 막대가 걷혔다.
 */
async function entrySeated(page) {
  await page.locator('[data-testid="timeline-virtuoso"][data-placed]').waitFor();
  await page.evaluate(
    ({ frames, gap }) =>
      new Promise((done, fail) => {
        const box = document.querySelector('[data-testid="timeline-virtuoso"]');
        const deadline = performance.now() + 15_000;
        let seated = 0;
        const look = () => {
          seated = box.scrollHeight - box.scrollTop - box.clientHeight <= gap ? seated + 1 : 0;
          if (seated > frames) return done();
          if (performance.now() > deadline) return fail(new Error("막 연 대화가 15초 안에 바닥에 앉지 않았다"));
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }),
    // 재기 시작한 프레임이 앱의 첫 프레임보다 이를 수 있어 두 배를 기다린다.
    { frames: 2 * SEATED_FRAMES, gap: SEATED_GAP_PX }
  );
}

async function exerciseTimeline(browser, layout) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: "reduce",
    // 한국어 문구를 단정한다(#6044): 브라우저 기본(en-US)이면 영어 사전이 서므로 한국어로 고정한다.
    locale: "ko-KR",
  });
  await openLayout(context, layout);
  const page = await context.newPage();
  await installRealtimeSocket(page);
  await installRoutes(context);
  await login(page);
  await openChannel(page, channelA);
  await rowLocator(page, QUOTING_MSG).waitFor();
  await assertLayout(page, layout, "gate-composer 타임라인");

  // ---- 13. 스레드 컴포저 동등성 (#1688) -----------------------------------
  const threadSource = rowLocator(page, LONG_MSG);
  // 답글은 도구 막대의 몫이다(#5192): ⋮ 메뉴에는 없다.
  await entrySeated(page);
  await threadSource.hover();
  await threadSource.getByTestId("toolbar-reply").click({ timeout: 5_000 });
  const threadInput = page.getByTestId("thread-composer-input");
  await threadInput.waitFor({ state: "visible" });
  if (
    (await page
      .locator('[data-testid="thread-composer"] input[type="file"]')
      .count()) !== 1
  ) {
    throw new Error("스레드 컴포저가 공용 첨부 진입점을 잃었다");
  }
  await threadInput.fill("@kim");
  const threadMentions = page.getByTestId("thread-mention-list");
  await threadMentions.waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await threadMentions.waitFor({ state: "hidden" });
  if ((await page.getByTestId("thread-panel").count()) !== 1) {
    throw new Error("멘션 목록의 Esc가 아래 스레드 패널까지 함께 닫았다");
  }
  await threadInput.fill("");
  await threadInput.fill("@kim");
  await threadMentions.waitFor({ state: "visible" });
  await page.keyboard.press("Tab");
  if ((await threadInput.inputValue()) !== "@kim-intern ") {
    throw new Error(
      `스레드 멘션 확정값이 어긋났다: "${await threadInput.inputValue()}"`
    );
  }
  console.log("[thread] 첨부 진입점 + @kim-intern 멘션 + Esc 한 층");
  await page.getByTestId("thread-close").click();

  // ---- 8. 연속 묘비는 한 줄로 접힌다 (감사 M-1 · 코어 승격) -----------------
  if (proveRedTombstone) {
    // red seam: 접힌 개수를 숨긴다 = 「접었으면서 몇 개인지 말하지 않는」 상태.
    await page.addStyleTag({
      content: '[data-testid="tombstone"] [data-numeric]{display:none!important}',
    });
  }
  const tombstones = page.locator('[data-testid="tombstone"]');
  const tombCount = await tombstones.count();
  const headRow = rowLocator(page, TOMB_HEAD);
  const repeat = Number(
    await headRow.locator('[data-testid="tombstone"]').getAttribute("data-deleted-repeat")
  );
  // `innerText` 다: `textContent` 는 `display:none` 인 조각까지 읽어서, 화면에
  // 없는 숫자를 「말했다」고 셈한다. 이 줄이 재려는 것은 **눈에 닿는 문장**이다.
  const tombText = (
    await tombstones.first().evaluate((node) => node.innerText)
  ).trim();
  console.log(
    `[deleted] 묘비 4개 심음 -> 화면 ${tombCount}줄 · 머리 행이 대신하는 수 ${repeat} · "${tombText}"`
  );
  if (tombCount !== 1) {
    throw new Error(
      `연달아 지워진 메시지 넷이 ${tombCount}줄로 서 있다: 지워진 것들이 지워지지 ` +
        "않은 것들만큼 자리를 차지한다 (감사 M-1). 묘비는 메시지에 **대한** " +
        "서술이지 메시지가 아니다"
    );
  }
  if (repeat !== 4) {
    throw new Error(`살아남은 행이 대신하는 수가 4가 아니라 ${repeat}이다`);
  }
  if (!tombText.includes("4") || !tombText.includes("삭제된 메시지")) {
    throw new Error(
      `the fold hides a count it refuses to state ("${tombText}"): 접기는 감추는 ` +
        "장치가 아니라 세어 주는 장치다. 숫자를 말하지 않으면 몇 개가 사라졌는지 " +
        "아무도 모른다"
    );
  }
  // 접힌 행에는 자기 저자가 있어야 한다: 머리를 접으면 「누가 지웠는가」가 사라진다.
  // 말풍선 꼴에서 내 글의 저자는 말풍선이 서는 쪽이다(내 글에는 사진 · 이름이 없다, 시안 D-2).
  const headAuthor = layout === "row"
    ? (await headRow.getByTestId("row-avatar").count()) === 1
    : (await headRow.getAttribute("data-bubble-side")) === "mine" && (await headRow.getByTestId("bubble-line").count()) === 1;
  if (!headAuthor) {
    throw new Error("접힌 묘비 줄이 자기 작성자 줄을 잃었다");
  }

  // ---- 8b. 접힌 원본을 겨눈 인용은 대신 서 있는 행에 착지한다 (이슈 1105) ----
  if (proveRedStandIn) {
    // red seam: 대리 착지의 열쇠를 DOM에서 걷어낸다 = 접힌 묘비를 가리킨 점프가
    // 「위로 올려 더 불러오세요」라는 거짓 지시를 하던 상태.
    await page.evaluate(() => {
      for (const node of document.querySelectorAll("[data-deleted-folded-ids]")) {
        node.removeAttribute("data-deleted-folded-ids");
      }
    });
  }
  const standInKey = await headRow.getAttribute("data-deleted-folded-ids");
  console.log(`[standin] 머리 행이 대신하는 id 목록 "${standInKey ?? "(없음)"}"`);
  await rowLocator(page, QUOTING_MSG).getByTestId("quote-block").click();
  await wait(800);
  const missed = await page.getByTestId("anchor-missed").count();
  const tinted = await headRow.evaluate(
    (node, landing) => node.classList.contains(landing),
    LANDING_CLASS
  );
  console.log(`[standin] 착지 틴트 ${tinted} · 「못 찾음」 고지 ${missed}건`);
  if (!tinted || missed !== 0) {
    throw new Error(
      "a quote into a folded tombstone lands nowhere: 삭제 원본을 가리킨 인용을 " +
        "눌렀는데 화면이 「위로 올려 이전 대화를 더 불러오세요」라고 말한다. 그 " +
        "메시지는 이미 로드돼 있고 접혀 있을 뿐이다 (design-review U4-5 H-1)"
    );
  }

  // ---- 6. 경계의 색은 계약이다 (design-review D-2) --------------------------
  const unread = page.getByTestId("unread-divider");
  const day = page.getByTestId("day-divider").first();
  const unreadLabel = await colorOf(unread);
  const unreadRule = await unread
    .locator("[data-divider-rule]")
    .evaluate((node) => getComputedStyle(node).backgroundColor);
  // 날짜 구분선은 목록의 **첫 행**이다. 타임라인은 가상 리스트라(gate:shell이
  // 1k 행 가상화를 잰다) 창 + overscan 밖의 행은 DOM에 없다. 이 판의 행이 그
  // 높이를 넘은 뒤로(#2741 실측: scrollTop 802 = 바닥, 첫 행 index 미마운트)
  // 바닥에 선 채로는 구분선이 존재하지 않으므로, 맨 위로 올려 **마운트시킨 뒤**
  // 잰다. 존재 요구는 그대로다: 구분선이 사라지면 아래 waitFor 가 멈춘다.
  // 더 이전 페이지(`before=`)는 이 판의 픽스처가 빈 목록으로 답하므로 행이 늘지
  // 않는다. 잰 뒤에는 바닥으로 돌아간다 — 7의 복구 표지는 최신 쪽에 선다.
  const scroller = page.locator('[data-testid="timeline-virtuoso"]');
  await scroller.evaluate((node) => {
    node.scrollTop = 0;
  });
  await day.waitFor({ timeout: 10_000 });
  const dayLabel = await colorOf(day);
  await scroller.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await wait(300);
  const agentInk = await page
    .locator(".text-agent")
    .first()
    .evaluate((node) => getComputedStyle(node).color)
    .catch(() => null);
  const tone = await unread.getAttribute("data-tone");
  console.log(
    `[tone] 안읽음 라벨 ${unreadLabel} · rule ${unreadRule} · 날짜 라벨 ${dayLabel} · 에이전트 ${agentInk} · 역할 ${tone}`
  );
  if (tone !== "boundary") {
    throw new Error(
      `안읽음 구분선이 「경계」 역할을 들고 있지 않다 (data-tone=${tone}): 색을 ` +
        "토큰 이름으로만 고르면 팔레트를 손대는 사람에게 이 줄이 걸려 있다는 " +
        "사실이 보이지 않는다 (D-2)"
    );
  }
  if (unreadLabel !== unreadRule.replace("rgba", "rgb").replace(/,\s*1\)$/, ")")) {
    // 한 경계는 한 색이다. 두 값이 다르면 그 줄이 두 가지를 말한다.
    if (unreadLabel !== unreadRule) {
      throw new Error(
        `안읽음 경계의 라벨(${unreadLabel})과 rule(${unreadRule})이 다른 색이다`
      );
    }
  }
  if (unreadLabel === dayLabel) {
    throw new Error(
      "경계의 색이 조용한 표지와 같다: 경계가 배경 표지와 같은 색이면 그것은 " +
        "경계가 아니다"
    );
  }
  if (agentInk !== null && unreadLabel === agentInk) {
    throw new Error(
      "경계의 색이 에이전트 정체와 같다: 안읽음은 누구의 정체도 아니다"
    );
  }

  // 선이 있는 구분선은 라벨이 왼쪽, 선이 오른쪽이다(날짜는 선이 없는 글자라 `gate-time-borders.mjs`가 따로 잰다).
  const sides = await unread.evaluate((node) => {
    const label = node.querySelector("span").getBoundingClientRect();
    const rule = node.querySelector("[data-divider-rule]").getBoundingClientRect();
    const row = node.getBoundingClientRect();
    return { side: node.getAttribute("data-label-side"), lead: label.left - row.left, gap: rule.left - label.right, rule: rule.width, rest: row.right - rule.right };
  });
  if (sides.side !== "leading" || sides.gap < 0 || sides.rule < 40 || sides.lead > 40) {
    throw new Error(`안읽음 구분선의 라벨이 왼쪽, 선이 오른쪽이 아니다: ${JSON.stringify(sides)}`);
  }

  // ---- 7. 복구 표지는 남의 새 줄에만 서고, 내부 어휘를 쓰지 않는다 ------------
  //     (design-review C-1 · #4328)
  //
  // 표지는 레일이 한 번 끊겼다 붙어야 생긴다. 소켓을 비정상 종료로 닫으면
  // centrifuge가 다시 붙고, 이 판의 스텁은 `recovered: true`로 답하며 큐에 둔 줄을
  // 구독 응답의 `publications`로 되쏜다 — 실제 경로 그대로다. 「복구했다」는 말이
  // 참이려면 복구가 **남의 새 줄**을 들였어야 한다(`judgeRecoveryMarker`):
  //
  //   7a 되쏠 것이 없다 (백그라운드에서 돌아와 재구독만 했다)      → 표지 없음
  //   7b 되쏘기에 내 줄만 있다 (내가 방금 보낸 직후의 재연결)       → 줄은 들어오고 표지 없음
  //   7c 되쏘기에 남의 새 줄이 있다                               → 표지가 선다 (아래 문구 검사)
  //
  // 7a·7b의 「표지 없음」이 헛돌지 않게 두 가지가 받친다: 재구독 응답이 실제로
  // 나갔고(응답 횟수), 7b는 되쏜 줄이 화면에 섰다(되쏘기가 훅의 병합 문을 지났다).
  // 7c가 같은 흐름에서 표지가 서는 대조군이다.
  const recovery = page.getByTestId("recovery-divider");
  const settle = 1_500;

  await dropAndWaitResubscribe(page, channelA);
  await wait(settle);
  if ((await recovery.count()) !== 0) {
    throw new Error(
      "재구독이 아무것도 되쏘지 않았는데 복구 표지가 섰다: 메운 것이 없는 복구는 " +
        "「여기까지 복구」라고 말할 거리가 없고, 행 하나가 붙었다 걷히며 목록이 " +
        "미끄러진다 (#4328)"
    );
  }
  console.log("[recovery] 7a 되쏠 것 없는 재구독 -> 표지 0");

  await queueReplay(
    page,
    channelA,
    replayFrame({
      id: REPLAYED_OWN_MSG,
      seq: 265,
      authorMemberId: memberId,
      body: "시안 확인했어요. 오후 리뷰에서 이어서 얘기해요.",
    })
  );
  await dropAndWaitResubscribe(page, channelA);
  await rowLocator(page, REPLAYED_OWN_MSG).waitFor({
    state: "attached",
    timeout: 10_000,
  });
  await wait(settle);
  if ((await recovery.count()) !== 0) {
    throw new Error(
      "되쏘기에 내가 쓴 줄만 있었는데 복구 표지가 섰다: 내가 방금 보낸 줄 아래에 " +
        "「여기까지 복구」가 서면 아무것도 놓치지 않았는데 놓친 것을 되찾았다고 " +
        "말하는 셈이다 (#4328, owner 10-24 실기)"
    );
  }
  console.log("[recovery] 7b 내 줄만 되쏜 재연결 -> 줄 들어옴, 표지 0");

  await queueReplay(
    page,
    channelA,
    replayFrame({
      id: REPLAYED_PEER_MSG,
      seq: 266,
      authorMemberId: peerId,
      body: "스테이징 배포 끝났어요. 확인 부탁드려요.",
    })
  );
  await dropAndWaitResubscribe(page, channelA);
  await recovery.first().waitFor({ timeout: 20_000 });
  {
    const text = ((await recovery.first().textContent()) ?? "").trim();
    const label = await recovery.first().getAttribute("aria-label");
    const seq = await recovery.first().getAttribute("data-seq");
    console.log(
      `[recovery] 7c 남의 새 줄을 되쏜 재연결 -> 표지 ${await recovery.count()} · 화면 "${text}" · 낭독 "${label}" · 진단 seq=${seq}`
    );
    if (text.includes("seq") || /\d/.test(text)) {
      throw new Error(
        `복구 구분선이 내부 어휘를 화면에 쓴다 ("${text}"): 읽는 사람에게 seq가 ` +
          "무엇인지에 대한 모델이 없고, 어느 행도 자기 seq를 그리지 않으므로 그 " +
          "숫자는 대조할 대상조차 없다 (SKILL §4)"
      );
    }
    if (label === null || !label.includes("이 줄 위까지")) {
      throw new Error(
        `낭독이 위치를 잃었다 ("${label}"): 화면의 「여기까지」는 이 줄이 서 있는 ` +
          "자리가 답을 마저 해서 성립하는 말인데, 듣는 사람에게 「여기」는 가리킬 " +
          "곳이 없다"
      );
    }
    if (seq === null) {
      throw new Error("진단 값(data-seq)까지 사라졌다: 검사 도구가 볼 곳이 없다");
    }
  }

  // ---- 5a. 되돌릴 수 있는지 모르는 요청은 바로 승인하지 않는다 (#8567) ------------
  //     카드에는 「열어서 결정」 하나만 서고, 누르면 값과 근거를 보여 주는 결정 화면이 열린다.
  const card = rowLocator(page, APPROVAL_MSG).getByTestId("agent-card");
  await card.scrollIntoViewIfNeeded();
  await wait(ARRIVAL_GUARD_MS);
  if ((await card.getByTestId("approval-approve").count()) !== 0) {
    throw new Error("되돌릴 수 있는지 모르는 요청인데 카드에서 바로 승인된다: 보지 않고 누른 한 번이 되돌릴 수 없는 일이 된다 (#8567)");
  }
  const openDecision = card.getByRole("button", { name: "열어서 결정" });
  if ((await openDecision.count()) !== 1) throw new Error("모르는 요청의 카드에 「열어서 결정」이 없다: 답할 길이 사라졌다");
  await openDecision.click();
  const stage = page.getByTestId("decision-stage");
  await stage.waitFor({ timeout: 5_000 });
  await stage.getByTestId("decision-stage-approve").waitFor({ timeout: 5_000 });
  await page.keyboard.press("Escape");
  await stage.waitFor({ state: "detached", timeout: 5_000 });
  console.log("[card] 모르는 요청 -> 「열어서 결정」 -> 결정 화면");

  // ---- 10. 아바타가 얼굴이다 (진단 H-11) -----------------------------------
  // 말풍선 꼴은 모양 묶음 끝 말풍선 옆 사진이다: 두 글 모두 자기 묶음의 끝이다(#6999).
  const faceId = layout === "row" ? "row-avatar" : "bubble-avatar";
  const faceSize = layout === "row" ? AVATAR_SIZE : BUBBLE_AVATAR_SIZE;
  const humanAvatar = rowLocator(page, QUOTING_MSG).getByTestId(faceId);
  const agentAvatar = rowLocator(page, LONG_MSG).getByTestId(faceId);
  const size = await humanAvatar.evaluate((node) =>
    Math.round(node.getBoundingClientRect().width)
  );
  const humanRadius = await humanAvatar.evaluate(
    (node) => getComputedStyle(node).borderTopLeftRadius
  );
  const agentRadius = await agentAvatar.evaluate(
    (node) => getComputedStyle(node).borderTopLeftRadius
  );
  const agentKind = await agentAvatar.getAttribute("data-avatar-kind");
  console.log(
    `[avatar] ${layout} ${size}px (코어 ${faceSize}) · 사람 radius ${humanRadius} · 에이전트 radius ${agentRadius} (${agentKind})`
  );
  if (size !== faceSize) {
    throw new Error(
      `아바타가 ${size}px이다 (코어 계약 ${faceSize}px). 24px 정사각 이니셜은 ` +
        "아바타로 읽히지 않고 워크스페이스 스위처의 같은 글자와 충돌한다 (H-11)"
    );
  }
  if (humanRadius === agentRadius) {
    throw new Error(
      "사람과 에이전트가 같은 모양이다: 색만으로 가르면 색각 이상이 있는 사람에게 " +
        "구분이 없다 (코어 `AVATAR_SHAPE`)"
    );
  }
  if (agentKind !== "agent") {
    throw new Error(`에이전트 행의 아바타가 ${agentKind}로 그려진다`);
  }

  await context.close();
}

// ---- 9. 손가락이 닿는다 (design-review U4-5 M-1) -----------------------------

async function exerciseTouch(browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
    // 한국어 문구를 단정한다(#6044): 브라우저 기본(en-US)이면 영어 사전이 서므로 한국어로 고정한다.
    locale: "ko-KR",
  });
  const page = await context.newPage();
  await installRealtimeSocket(page);
  await installRoutes(context);
  await login(page);
  await openChannel(page, channelA);

  if (proveRedTap) {
    // red seam: 최소 타깃을 걷어낸다 = 터치 웹에서 ~18px이던 상태.
    await page.addStyleTag({
      content:
        '[data-testid="message-fold"]{min-block-size:0!important;min-inline-size:0!important;display:inline!important}',
    });
  }

  const fold = page.getByTestId("message-fold").first();
  await fold.scrollIntoViewIfNeeded();
  await wait(300);
  const box = await fold.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return { w: Math.round(rect.width), h: Math.round(rect.height) };
  });
  const fontSize = await fold.evaluate((node) =>
    Number.parseFloat(getComputedStyle(node).fontSize)
  );
  console.log(
    `[tap] 접기 토글 ${box.w}x${box.h}px (기준 ${TOUCH_TARGET}) · 글자 ${fontSize}px`
  );
  if (box.h < TOUCH_TARGET || box.w < TOUCH_TARGET) {
    throw new Error(
      `a finger cannot reliably hit the fold toggle: ${box.w}x${box.h}px는 WCAG ` +
        `2.5.8의 ${TOUCH_TARGET}px 바닥선 아래다. 같은 배치가 폰에는 44pt를 ` +
        "도출식으로 강제하면서 터치 웹만 놓여 있었다 (design-review U4-5 M-1)"
    );
  }
  // 커지는 것은 면적뿐이다: 글자가 함께 커지면 밀도를 잃는다.
  if (fontSize > 13) {
    throw new Error(
      `타깃을 키우면서 글자까지 커졌다 (${fontSize}px): 커지는 것은 누를 수 있는 ` +
        "면적뿐이어야 한다"
    );
  }

  await context.close();
}

// ---- 11. 빈 채널의 첫 문 (#1536, 온보딩 실측 F5) -----------------------------
//
// 실측이 잡은 것: 첫 로그인 직후 채널 2개·메시지 0인 화면에서 채널 분기가 내놓는
// 유일한 액션이 `멤버 초대하기`였다. 기능은 전부 있었다 — 컴포저도 바로 아래
// 있었고 `첫 메시지 쓰기`도 DM 분기에 이미 있었다. 없던 것은 **그 둘을 잇는
// 문장**이고, 그래서 이 절의 질문은 「버튼이 있는가」가 아니라 「빈 채널에서 맨
// 앞에 선 것이 첫 메시지로 가는 문인가」다.
//
// 채널 B의 메시지를 이 판에서만 비운다. Playwright는 나중에 등록한 라우트를 먼저
// 보므로 이 한 줄이 `installRoutes`의 것을 이기고, 나머지 경로는 그대로 흐른다
// (`route.fallback()`).
async function exerciseEmptyFirstAction(browser) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: "reduce",
    // 한국어 문구를 단정한다(#6044): 브라우저 기본(en-US)이면 영어 사전이 서므로 한국어로 고정한다.
    locale: "ko-KR",
  });
  const page = await context.newPage();
  await installRealtimeSocket(page);
  await installRoutes(context);
  // GET 만 가로챈다. 전송(POST)까지 이 빈 배열로 답하면 「빈 채널에서 첫 줄을
  // 보내면 무엇이 보이나」를 다음에 재려는 사람이 조용히 틀린 판 위에 선다.
  await context.route("**/v1/**/messages*", (route) => {
    const request = route.request();
    return request.method() === "GET" && request.url().includes(channelB)
      ? json(route, { messages: [] })
      : route.fallback();
  });
  await login(page);
  await openChannel(page, channelB);

  const empty = page.getByTestId("timeline-empty");
  await empty.waitFor({ state: "visible", timeout: 15_000 });
  const emptyKind = await empty.getAttribute("data-empty-kind");
  if (emptyKind !== "channel") {
    throw new Error(`빈 채널인데 빈 상태가 "${emptyKind}"라고 말한다`);
  }

  if (proveRedFirstAction) {
    // red seam: 첫 행동 버튼만 DOM에서 걷어낸다 = F5 당시의 화면(멤버 추가 하나뿐).
    await page.evaluate(() => {
      document.querySelector('[data-testid="timeline-empty-primary"]')?.remove();
    });
  }

  // 순서는 DOM 순서다. 「맨 앞」이 곧 탭이 먼저 닿는 자리이고, 빈 상태가 답해야
  // 하는 질문(다음에 무엇을 하나)의 답이다.
  const actions = await empty.locator("button").evaluateAll((nodes) =>
    nodes.map((node) => ({
      testid: node.dataset.testid,
      kind: node.dataset.actionKind,
      label: (node.textContent ?? "").trim(),
      fill: getComputedStyle(node).backgroundColor,
      borderWidth: Number.parseFloat(getComputedStyle(node).borderTopWidth),
      borderStyle: getComputedStyle(node).borderTopStyle,
      // 안쪽 1px 한 줄(`control-edge`)의 색. 없거나 투명하면 null.
      edge: (() => {
        const ring = getComputedStyle(node)
          .boxShadow.split(/,(?![^(]*\))/)
          .map((part) => part.trim())
          .find((part) => /\binset\b/.test(part) && /\b0px 0px 0px 1px\b/.test(part));
        const color = ring?.match(/^(?:rgba?|oklab|oklch|color|color-mix)\([^)]*\)/)?.[0] ?? null;
        return color !== null && /[,/]\s*0\)$/.test(color) ? null : color;
      })(),
      // 버튼 뒤에 실제로 칠해진 면: 투명하지 않은 첫 조상의 배경.
      backdrop: (() => {
        for (let el = node.parentElement; el; el = el.parentElement) {
          const bg = getComputedStyle(el).backgroundColor;
          if (bg !== "transparent" && !/,\s*0\)$/.test(bg)) return bg;
        }
        return null;
      })(),
    }))
  );
  console.log(
    `[empty] 액션 ${actions.length}개: ` +
      actions.map((a) => `${a.label}(${a.kind})`).join(" > ")
  );

  const [first, second] = actions;
  if (first === undefined || first.kind !== "write") {
    throw new Error(
      "an empty channel offers no door to the first message: 맨 앞에 선 액션이 " +
        `${first ? `「${first.label}」(${first.kind})` : "없다"}. 실측 F5가 잡은 ` +
        "화면이 바로 이것이다 — 첫 실행에서 사람이 첫 메시지가 아니라 초대로 간다"
    );
  }
  if (first.label !== EMPTY_ACTIONS.write) {
    throw new Error(
      `첫 행동의 이름이 코어와 다르다: 화면 「${first.label}」 vs 코어 ` +
        `「${EMPTY_ACTIONS.write}」`
    );
  }
  if (second === undefined || second.kind !== "add-member") {
    throw new Error(
      "빈 채널의 멤버 추가가 사라졌다: 이 클라에서 「채널에 멤버 추가」로 가는 문은 " +
        "여기 하나뿐이라(AppShell), 강등이 아니라 삭제가 되면 기능 하나가 없어진다"
    );
  }
  if (second.label !== EMPTY_ACTIONS.addMember) {
    throw new Error(
      `멤버 추가의 이름이 코어와 다르다: 화면 「${second.label}」 vs 코어 ` +
        `「${EMPTY_ACTIONS.addMember}」`
    );
  }
  if (actions.length !== 2) {
    throw new Error(`빈 채널의 액션이 2개가 아니라 ${actions.length}개다`);
  }

  // 위계는 값이 아니라 **관계**다 (디자인 시스템 §3). 주 액션의 채움은 이 창이
  // 이미 주 채움을 주는 컨트롤 — 컴포저의 보내기 — 과 같아야 하고, 보조는 그
  // 채움을 입지 않은 채 **자기 채움**으로 선다.
  //
  // #2741: 보조는 전에 「자기 윤곽」으로 섰다. ADR-0189 D6(Accepted, DS2-1 #2738)이
  // 그 규칙을 바꿨다 — 버튼의 기본은 채움 알약이고 `--line-strong` 테두리는 텍스트
  // 입력 그릇에만 남는다(button.tsx `outline` = `secondary` = surface-muted 채움).
  // 그래서 이 판은 「윤곽이 있는가」 대신 「채움이 뒤의 면과 갈리는가」를 쟀다.
  //
  // #8126: ADR-0189 증보 9가 보조에 안쪽 한 줄(`control-edge` = `--control-line` 1px)을
  // 둘렀다. 흰 종이 위에서는 채움이 뒤의 면과 같은 색이고 그 한 줄이 단추를 세운다.
  // 그래서 둘 가운데 하나를 요구한다: 채움이 뒤의 면과 갈리거나, 안쪽 한 줄이 보이거나.
  // 지키려는 것은 같다: 채움도 윤곽도 없으면 그것은 물러선 것이 아니라 사라진 것이다.
  const sendFill = await page
    .getByTestId("composer-send")
    .evaluate((node) => getComputedStyle(node).backgroundColor);
  if (first.fill !== sendFill) {
    throw new Error(
      `첫 행동의 채움(${first.fill})이 이 창의 주 액션 채움(${sendFill})과 다르다`
    );
  }
  if (second.fill === first.fill) {
    throw new Error(
      `두 액션이 같은 옷(${first.fill})을 입었다: 같은 자리에 같은 옷 두 벌은 ` +
        "「둘 중 아무거나」라고 말하는 것이고, 그것은 첫 행동을 묻는 사람에게 답이 아니다"
    );
  }
  const transparentFill =
    second.fill === "transparent" || /,\s*0\)$/.test(second.fill);
  console.log(
    `[empty] 보조 채움 ${second.fill} · 뒤 면 ${second.backdrop} · ` +
      `테두리 ${second.borderStyle} ${second.borderWidth}px · 안쪽 한 줄 ${second.edge ?? "없음"}`
  );
  if (second.edge === null && (transparentFill || second.fill === second.backdrop)) {
    throw new Error(
      `보조 액션에 자기 채움도 안쪽 한 줄도 없다(채움 ${second.fill} · 뒤 면 ${second.backdrop}): ` +
        "채움도 윤곽도 없으면 그것은 물러선 것이 아니라 사라진 것이다 (ADR-0189 D6 · 증보 9)"
    );
  }
  if (second.borderStyle !== "none" && second.borderWidth >= 1) {
    throw new Error(
      `보조 액션이 테두리(${second.borderStyle} ${second.borderWidth}px)를 들고 있다: ` +
        "ADR-0189 D6에서 진한 테두리는 텍스트 입력 그릇의 문법이다. 버튼에 두르면 " +
        "입력칸처럼 읽힌다"
    );
  }

  // 그리고 그 문은 실제로 컴포저로 열린다. 캐럿이 오는 것이 전부다 — 가짜 타이핑도
  // 스크롤도 아니다.
  await empty.getByTestId("timeline-empty-primary").click();
  await wait(200);
  const focused = await page.evaluate(
    () => document.activeElement?.getAttribute("data-testid") ?? null
  );
  if (focused !== "composer-input") {
    throw new Error(
      `첫 메시지 쓰기를 눌렀는데 캐럿이 컴포저에 오지 않았다 (focus: ${focused})`
    );
  }
  console.log("[empty] 첫 행동 → 캐럿이 컴포저에 도착");

  await context.close();
}

/** 리뷰용 스크린샷 (SKILL §11). 판정하지 않는다. */
async function captureShots(browser) {
  const outDir = resolve(webRoot, "artifacts/composer");
  mkdirSync(outDir, { recursive: true });
  for (const scheme of ["light", "dark"]) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: "reduce",
      // 한국어 문구를 단정한다(#6044): 브라우저 기본(en-US)이면 영어 사전이 서므로 한국어로 고정한다.
      locale: "ko-KR",
      colorScheme: scheme,
    });
    const page = await context.newPage();
    await installRealtimeSocket(page);
    await installRoutes(context);
    await login(page);
    await openChannel(page, channelA);

    // 초안이 들어 있고 상자가 자란 컴포저 + 접힌 묘비 + 승인 카드가 한 장에.
    await page.getByTestId("composer-input").fill(WRAPPED_PARAGRAPH);
    await wait(400);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: resolve(outDir, `composer-${scheme}.png`) });

    // 오프라인: 막힌 전송과 그 이유, 그리고 승인 카드의 「때」 문장.
    await context.setOffline(true);
    await wait(600);
    await rowLocator(page, APPROVAL_MSG)
      .getByTestId("agent-card")
      .scrollIntoViewIfNeeded();
    await wait(300);
    await page.screenshot({ path: resolve(outDir, `offline-${scheme}.png`) });
    await context.setOffline(false);
    await context.close();
  }
  console.log(
    "[shots] artifacts/composer/composer-{light,dark}.png · offline-{light,dark}.png"
  );
}

async function main() {
  if (!existsSync(resolve(webRoot, "dist/index.html"))) {
    throw new Error("dist/ is missing. Run npm run build first.");
  }
  const server = await startGuardedPreview({
    webRoot,
    port,
    portEnvVar: "COMPOSER_GATE_PORT",
  });
  try {
    for (const engine of engines) {
    console.log(`[engine] ${engine}`);
    const browser = await playwright[engine].launch();
    try {
      await exerciseComposer(browser);
      // 줄 보기 장면이 먼저다: 위 red proof가 그 장면에서 기대한 문장으로 붉다(#6999).
      await exerciseTimeline(browser, "row");
      await exerciseTimeline(browser, "bubble");
      await exerciseApproval(browser, "row");
      await exerciseApproval(browser, "bubble");
      await exerciseTouch(browser);
      await exerciseEmptyFirstAction(browser);
      if (process.env.COMPOSER_GATE_SHOTS === "1" && engine === engines[0]) await captureShots(browser);
    } finally {
      await browser.close();
    }
    }
  } finally {
    await server.stop();
  }
  console.log("GATE PASS: 쓰던 글은 채널 전환과 새로고침을 넘겼고, 끊긴 동안에는");
  console.log("           막고 이유를 말했고, 감긴 한 문단이 상자를 키웠고,");
  console.log("           보내기 글쇠 설명이 서지 않았고, 카드의 영수증이 안내보다");
  console.log("           앞에 섰고, 경계의 색이 조용한 표지·에이전트와 갈렸고,");
  console.log("           복구 표지는 남의 새 줄에만 섰고(빈 재구독·내 줄만 되쏜");
  console.log("           재연결에는 안 섰다) 서도 seq가 사라지고 낭독이 자리를");
  console.log("           되찾았고,");
  console.log("           묘비 넷이 한 줄로 접히고도 그 줄이 몇 개를 대신하는지");
  console.log("           말했으며 그 줄이 인용의 착지점이 되었고, 손가락 타깃과");
  console.log("           아바타가 각자의 바닥선을 넘었으며, 빈 채널의 맨 앞에 선");
  console.log("           문이 첫 메시지로 열렸고, 이모지는 caret에 들어갔으며,");
  console.log("           스레드도 멘션·첨부를 되찾고 24px 간격을 지켰다.");
}

await main();
