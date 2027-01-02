import { describe, expect, it } from "vitest";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as esCatalog } from "../../i18n/generated/es-419";
import { catalog as frCatalog } from "../../i18n/generated/fr-FR";
import { catalog as jaCatalog } from "../../i18n/generated/ja-JP";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { catalog as zhHansCatalog } from "../../i18n/generated/zh-Hans";
import { catalog as zhHantCatalog } from "../../i18n/generated/zh-Hant";
import { createMessageService } from "../../i18n/service";
import type { MessageService } from "../../i18n/types";
import {
  asTypingFrame,
  centrifugoChannelName,
  centrifugoTypingChannelName,
} from "../../lib/realtimeEvents";
import { activitySuffix } from "../agents/turnCopy";
import { composerKeyIntent } from "./composerKeys";
import {
  clearTypingSignal,
  emptyTypingSendState,
  liveTypists,
  mergeTypingSignal,
  nextTypingAction,
  PHONE_TYPING_KEYS,
  pruneTypingSignals,
  renewMargin,
  typingGrantFrom,
  typingLeadCells,
  typingLineParts,
  WEB_TYPING_KEYS,
  withTypingGrant,
  withTypingPublished,
  withTypingRefusal,
  TYPING_AGGREGATE_THRESHOLD_FALLBACK,
  TYPING_GRANT_RENEW_MARGIN_MS,
  type TypingLineKeys,
  type TypingSignal,
} from "./typing";

const ko = createMessageService({ messageLocale: "ko-KR", catalog: koCatalog }).formatMessage;
const en = createMessageService({ messageLocale: "en-US", catalog: enCatalog }).formatMessage;
const ALL_LOCALES = [
  ["ko-KR", ko],
  ["en-US", en],
  ["ja-JP", createMessageService({ messageLocale: "ja-JP", catalog: jaCatalog }).formatMessage],
  ["zh-Hans", createMessageService({ messageLocale: "zh-Hans", catalog: zhHansCatalog }).formatMessage],
  ["zh-Hant", createMessageService({ messageLocale: "zh-Hant", catalog: zhHantCatalog }).formatMessage],
  ["es-419", createMessageService({ messageLocale: "es-419", catalog: esCatalog }).formatMessage],
  ["fr-FR", createMessageService({ messageLocale: "fr-FR", catalog: frCatalog }).formatMessage],
] as const;

const joined = (parts: ReturnType<typeof typingLineParts>): string | null =>
  parts === null
    ? null
    : `${parts.lead.map((piece) => piece.text).join("")}${parts.tail}`;
const sentenceOf = (
  names: readonly string[],
  keys: TypingLineKeys = WEB_TYPING_KEYS,
  format: MessageService["formatMessage"] = ko
): string | null => joined(typingLineParts(format, names, keys));

const WS = "00000000-0000-7000-8000-000000000001";
const CH = "00000000-0000-7000-8000-000000000201";
const OTHER_CH = "00000000-0000-7000-8000-000000000202";
const ME = "00000000-0000-7000-8000-000000000101";
const DOHYUN = "00000000-0000-7000-8000-000000000102";
const MINSEO = "00000000-0000-7000-8000-000000000103";
const JIWOO = "00000000-0000-7000-8000-000000000104";
const AGENT = "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaa613";

const NOW = 1_785_238_400_000;
/** 서버 값 그대로 (`momo-ephemeral::signal.rs`). */
const TTL = 6_000;
const REPUBLISH = 3_000;

function grant(over: Partial<ReturnType<typeof typingGrantFrom>> = {}) {
  return {
    ...typingGrantFrom({
      grant: "grant-token",
      channel: centrifugoTypingChannelName(WS, CH),
      expiresAtMs: NOW + 60_000,
      signalTtlMs: TTL,
      republishIntervalMs: REPUBLISH,
      aggregateThreshold: 3,
    }),
    ...over,
  };
}

function signal(over: Partial<TypingSignal> = {}): TypingSignal {
  const startedAtMs = over.startedAtMs ?? over.sentAtMs ?? NOW;
  return {
    channelId: CH,
    memberId: DOHYUN,
    startedAtMs,
    sentAtMs: startedAtMs,
    expiresAtMs: NOW + TTL,
    ...over,
  };
}

/** 재발행 한 건. 서버가 3초마다 새 만료로 같은 신호를 다시 실어 보내는 그 모양. */
function republish(
  list: TypingSignal[],
  memberId: string,
  atMs: number
): TypingSignal[] {
  return mergeTypingSignal(list, {
    channelId: CH,
    memberId,
    startedAtMs: atMs,
    sentAtMs: atMs,
    expiresAtMs: atMs + TTL,
  });
}

const humansOnly = (memberId: string) => memberId.toLowerCase() !== AGENT;

// ---------------------------------------------------------------------------
// 어휘 경계. 이 배치의 최악의 회귀는 기능이 아니라 낱말이다.
// ---------------------------------------------------------------------------

describe("사람은 작성 중, 에이전트는 작업 중", () => {
  it("never lets the word 작업 into a typing sentence", () => {
    for (const keys of [WEB_TYPING_KEYS, PHONE_TYPING_KEYS]) {
      for (const names of [[], ["이도현"], ["이도현", "김민서"], ["a", "b", "c"]]) {
        const sentence = sentenceOf(names, keys) ?? "";
        expect(sentence).not.toContain("작업");
        expect(sentence).not.toContain("승인");
      }
    }
  });

  it("keeps the agent turn suffix off 작성 중, so the two never converge", () => {
    // 반대 방향도 못박는다: 에이전트 문구가 「작성 중」으로 새면 봇 래핑이다.
    const koFmt = createMessageService({ messageLocale: "ko-KR", catalog: koCatalog }).formatMessage;
    const agentLine = activitySuffix(
      {
        key: "k",
        memberId: AGENT,
        name: { name: "김인턴" },
        state: "working",
      },
      koFmt
    );
    // 대화 화면의 이 줄은 #4020부터 「답하는 중」이다(사이드바 알약은 계속 「작업 중」).
    expect(agentLine).toContain("답하는 중");
    expect(agentLine).not.toContain("작성 중");
    expect(sentenceOf(["이도현"], WEB_TYPING_KEYS)).toContain("작성 중");
    expect(sentenceOf(["이도현"], PHONE_TYPING_KEYS)).toContain("작성 중");
  });

  it("drops an agent's signal even if one somehow reaches the rail", () => {
    // 서버가 403으로 막지만(`require_human`) 이것은 화면의 방어다: 그려지는 순간
    // 어휘 경계가 화면에서 깨진다.
    const list = [signal({ memberId: AGENT }), signal({ memberId: DOHYUN })];
    expect(
      liveTypists(list, {
        channelId: CH,
        nowMs: NOW,
        myMemberId: ME,
        isEligible: humansOnly,
      })
    ).toEqual([DOHYUN]);
  });
});

// ---------------------------------------------------------------------------
// 송신
// ---------------------------------------------------------------------------

describe("nextTypingAction", () => {
  it("asks for a grant on the very first keystroke", () => {
    expect(nextTypingAction(emptyTypingSendState(), NOW)).toEqual({
      kind: "grant",
    });
  });

  it("publishes immediately once a grant is in hand", () => {
    const state = withTypingGrant(emptyTypingSendState(), grant(), NOW);
    expect(nextTypingAction(state, NOW)).toEqual({
      kind: "publish",
      grant: "grant-token",
    });
  });

  it("throttles the burst to the server's own interval", () => {
    let state = withTypingGrant(emptyTypingSendState(), grant(), NOW);
    state = withTypingPublished(state, NOW);
    expect(nextTypingAction(state, NOW + 1).kind).toBe("wait");
    expect(nextTypingAction(state, NOW + REPUBLISH - 1).kind).toBe("wait");
    expect(nextTypingAction(state, NOW + REPUBLISH).kind).toBe("publish");
  });

  /**
   * 「입력이 멈추면 송신이 멈춘다」는 코드가 아니라 **구조**로 지켜진다: 이 함수는
   * 키를 누를 때만 불리므로, 부르지 않으면 아무것도 나가지 않는다. 그 사실을 단정할
   * 수 있는 형태가 이것이다 — 이 모듈에는 스케줄러 이음새가 없다.
   */
  it("has no timer seam at all: a pause is simply nobody calling it", () => {
    let state = withTypingGrant(emptyTypingSendState(), grant(), NOW);
    state = withTypingPublished(state, NOW);
    // 30초 뒤에 다시 치면 그것은 새 버스트의 첫 타다. 그 사이에 무엇도 나가지 않았고
    // 표시는 TTL로 이미 사라졌다.
    expect(nextTypingAction(state, NOW + 30_000).kind).toBe("publish");
  });

  it("renews a grant before it dies, not after", () => {
    // 60초 자격을 55초 전에 받았다: 5초 남았고 여유는 10초이므로 갱신이 먼저다.
    const nearlyDead = grant({ expiresAtMs: NOW + 5_000 });
    const state = withTypingPublished(
      withTypingGrant(emptyTypingSendState(), nearlyDead, NOW - 55_000),
      NOW - REPUBLISH
    );
    expect(nextTypingAction(state, NOW).kind).toBe("grant");
  });

  /**
   * **실측으로 잡은 결함.** `gate-typing`의 GRANT red seam이 grant TTL을 1초로
   * 줄였을 때, 7초를 치는 동안 발행이 **0건**이었다: 수명(1s)이 여유(10s)보다
   * 짧으니 자격은 태어나자마자 「갱신 대상」이 되고, 클라는 grant만 계속 받으며
   * 한 번도 발행하지 않는다. 여유를 수명의 절반으로 깎는 것이 그 순환을 끊는다.
   */
  it("still publishes with a grant whose whole life is shorter than the margin", () => {
    const short = grant({ expiresAtMs: NOW + 1_000 });
    const state = withTypingGrant(emptyTypingSendState(), short, NOW);
    expect(renewMargin(short, NOW)).toBe(500);
    expect(nextTypingAction(state, NOW).kind).toBe("publish");
    // 수명의 절반이 지나면 그때 갱신한다.
    expect(nextTypingAction(state, NOW + 600).kind).toBe("grant");
  });

  it("keeps the margin at its ceiling for a long-lived grant", () => {
    expect(renewMargin(grant(), NOW)).toBe(TYPING_GRANT_RENEW_MARGIN_MS);
  });

  it("falls back to the ceiling when the issue time is unknown", () => {
    expect(renewMargin(grant(), null)).toBe(TYPING_GRANT_RENEW_MARGIN_MS);
  });

  it("keeps the renew margin above two republish periods", () => {
    // 그보다 작으면 만료 직전에 띄운 요청이 도착하는 사이 grant가 죽어 403이 되고,
    // 치고 있는 사람의 표시가 한 번 끊긴다.
    expect(TYPING_GRANT_RENEW_MARGIN_MS).toBeGreaterThan(REPUBLISH * 2);
  });
});

describe("withTypingRefusal", () => {
  it("re-acquires after a 403, because the capability is what died", () => {
    const state = withTypingRefusal(
      withTypingGrant(emptyTypingSendState(), grant(), NOW),
      403,
      { nowMs: NOW }
    );
    expect(state.grant).toBeNull();
    expect(state.disabled).toBe(false);
    expect(nextTypingAction(state, NOW).kind).toBe("grant");
  });

  it("waits after a 429 instead of trying again on the next keystroke", () => {
    const state = withTypingRefusal(
      withTypingGrant(emptyTypingSendState(), grant(), NOW),
      429,
      { nowMs: NOW, retryAfterMs: 5_000 }
    );
    expect(nextTypingAction(state, NOW + 4_999).kind).toBe("wait");
    expect(nextTypingAction(state, NOW + 5_000).kind).toBe("publish");
  });

  it("still backs off when the server sends no retry hint", () => {
    const state = withTypingRefusal(
      withTypingGrant(emptyTypingSendState(), grant(), NOW),
      429,
      { nowMs: NOW }
    );
    expect(state.backoffUntilMs).toBe(NOW + REPUBLISH);
  });

  /**
   * 503은 「이 인스턴스는 휘발 신호를 하지 않는다」이고, 그 말의 뜻은 그만 물으라는
   * 것이다. 매 키마다 503을 받는 클라는 그 자체로 부하다.
   */
  it("stops asking forever after a 503", () => {
    const state = withTypingRefusal(
      withTypingGrant(emptyTypingSendState(), grant(), NOW),
      503,
      { nowMs: NOW }
    );
    expect(state.disabled).toBe(true);
    expect(nextTypingAction(state, NOW).kind).toBe("wait");
    expect(nextTypingAction(state, NOW + 3_600_000).kind).toBe("wait");
  });

  it("leaves a 502 alone: the next keystroke IS the retry", () => {
    const before = withTypingGrant(emptyTypingSendState(), grant(), NOW);
    expect(withTypingRefusal(before, 502, { nowMs: NOW })).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// 수신
// ---------------------------------------------------------------------------

describe("the registry forgets on its own (가드 4)", () => {
  it("keeps one entry per (channel, member)", () => {
    let list: TypingSignal[] = [];
    list = mergeTypingSignal(list, signal());
    list = mergeTypingSignal(list, signal({ expiresAtMs: NOW + TTL + 3_000 }));
    expect(list).toHaveLength(1);
    expect(list[0].expiresAtMs).toBe(NOW + TTL + 3_000);
  });

  /**
   * 휘발 네임스페이스에는 seq가 없으므로 순서 보장도 없다. 늦게 도착한 **오래된**
   * 신호가 이기면 살아 있는 표시가 과거로 되돌아가 깜박인다.
   */
  it("never lets a late-arriving older signal roll the expiry back", () => {
    let list = mergeTypingSignal([], signal({ expiresAtMs: NOW + 9_000 }));
    list = mergeTypingSignal(list, signal({ expiresAtMs: NOW + 6_000 }));
    expect(list[0].expiresAtMs).toBe(NOW + 9_000);
  });

  it("separates the same person typing in two channels", () => {
    let list = mergeTypingSignal([], signal());
    list = mergeTypingSignal(list, signal({ channelId: OTHER_CH }));
    expect(list).toHaveLength(2);
  });

  it("drops a signal the moment its own expiry passes", () => {
    const list = [signal({ expiresAtMs: NOW + TTL })];
    expect(pruneTypingSignals(list, NOW + TTL - 1)).toHaveLength(1);
    expect(pruneTypingSignals(list, NOW + TTL)).toHaveLength(0);
  });

  /**
   * 이 함수는 1Hz로 돈다. 버릴 것이 없을 때 새 배열을 만들면 그 사실만으로 화면이
   * 초당 한 번 다시 그려진다 — 아무도 치고 있지 않은 조용한 채널에서도.
   */
  it("returns the SAME array when nothing expired", () => {
    const list = [signal()];
    expect(pruneTypingSignals(list, NOW)).toBe(list);
  });
});

describe("liveTypists", () => {
  it("never shows me my own typing", () => {
    const list = [signal({ memberId: ME }), signal({ memberId: DOHYUN })];
    expect(
      liveTypists(list, {
        channelId: CH,
        nowMs: NOW,
        myMemberId: ME,
        isEligible: humansOnly,
      })
    ).toEqual([DOHYUN]);
  });

  it("shows only the channel being asked about", () => {
    const list = [signal(), signal({ channelId: OTHER_CH, memberId: MINSEO })];
    expect(
      liveTypists(list, { channelId: CH, nowMs: NOW, isEligible: humansOnly })
    ).toEqual([DOHYUN]);
  });

  it("drops a member the roster cannot name", () => {
    // 이름 없는 「누군가 작성 중」은 나르는 정보가 0이다.
    const list = [signal({ memberId: "00000000-0000-7000-8000-0000000009ff" })];
    expect(
      liveTypists(list, { channelId: CH, nowMs: NOW, isEligible: () => false })
    ).toEqual([]);
  });

  it("orders by when each person started, not by arrival", () => {
    const list = [
      signal({ memberId: MINSEO, startedAtMs: NOW + 500 }),
      signal({ memberId: DOHYUN, startedAtMs: NOW }),
    ];
    expect(
      liveTypists(list, { channelId: CH, nowMs: NOW + 600, isEligible: humansOnly })
    ).toEqual([DOHYUN, MINSEO]);
  });

  /**
   * **design-review #1059 H-1 회귀.** 위 테스트는 이 불변식에 이름을 붙여 놓고
   * 사람당 발행 1회만 다뤘고, 그래서 **재발행 경로가 비어 있었다** — 코드가 자기
   * 테스트가 이름 붙인 불변식을 깨는데 테스트는 그것을 못 봤다.
   *
   * 재발행은 3초마다 온다. 정렬 키가 갱신되면 순서는 「가장 최근에 발행한 사람 순」이
   * 되고, 두 사람이 위상차를 두고 치면 이름이 1.5초마다 뒤집힌다. 리뷰어가 코어를
   * 그대로 돌려 재현했고, 이 테스트가 그 시뮬레이션을 그대로 옮긴 것이다.
   */
  it("holds the name order across republishes (H-1)", () => {
    let list: TypingSignal[] = [];
    const order: string[] = [];
    // 이도현은 t=0,3,6…  김민서는 t=1.5,4.5,7.5… (위상차 1.5초)
    for (const t of [0, 1_500, 3_000, 4_500, 6_000, 7_500]) {
      const who = t % 3_000 === 0 ? DOHYUN : MINSEO;
      list = republish(list, who, NOW + t);
      const live = liveTypists(list, {
        channelId: CH,
        nowMs: NOW + t,
        isEligible: humansOnly,
      });
      if (live.length === 2) order.push(live.join(">"));
    }
    // 둘 다 살아 있는 매 시점에서 순서가 **같아야** 한다. 1차에서는 이 배열이
    // ["도현>민서", "민서>도현", "도현>민서", …] 로 번갈아 나왔다.
    expect(order.length).toBeGreaterThan(2);
    expect(new Set(order).size).toBe(1);
    expect(order[0]).toBe(`${DOHYUN}>${MINSEO}`);
  });

  /**
   * **정정된 서술 (B3M 폰 실측 → 코어 확인): 위상차는 필요 없다.**
   *
   * 첫 서술은 「1.5초 위상차를 두고 치면」이었는데, 정렬 키가 최근 발행 시각이면
   * **발행하는 순간 그 사람이 맨 뒤로** 가므로 조건이 아예 없다. 세 타이밍 전부에서
   * 1차 규칙은 순서를 뒤집었다 — 이 테스트는 셋 다 안정임을 요구한다.
   */
  it("holds the order for every timing relationship, not just an offset one", () => {
    const timings: Array<[string, Array<[string, number]>]> = [
      ["1.5s 위상차", [["A", 0], ["B", 1_500], ["A", 3_000], ["B", 4_500], ["A", 6_000]]],
      ["100ms 차", [["A", 0], ["B", 100], ["A", 3_000], ["B", 3_100], ["A", 6_000]]],
      ["완전 동시", [["A", 0], ["B", 0], ["A", 3_000], ["B", 3_000], ["A", 6_000]]],
    ];
    const idOf = (label: string) => (label === "A" ? DOHYUN : MINSEO);
    for (const [label, events] of timings) {
      let list: TypingSignal[] = [];
      const seen: string[] = [];
      for (const [who, t] of events) {
        list = republish(list, idOf(who), NOW + t);
        const live = liveTypists(list, {
          channelId: CH,
          nowMs: NOW + t,
          isEligible: humansOnly,
        });
        if (live.length === 2) seen.push(live.join(">"));
      }
      expect(seen.length, label).toBeGreaterThan(1);
      expect(new Set(seen).size, label).toBe(1);
    }
  });

  /**
   * 「먼저 시작한 사람이 계속 치면 계속 뒤로 밀린다」가 결함의 정확한 서술이었다.
   * 그 반대를 단정한다: 먼저 시작한 사람은 몇 번을 더 치든 앞에 남는다.
   */
  it("keeps the earlier starter first no matter how much they keep typing", () => {
    let list = republish([], DOHYUN, NOW);
    list = republish(list, MINSEO, NOW + 500);
    for (const t of [3_000, 6_000, 9_000, 12_000]) {
      list = republish(list, DOHYUN, NOW + t);
      expect(
        liveTypists(list, {
          channelId: CH,
          nowMs: NOW + t,
          isEligible: humansOnly,
        })[0]
      ).toBe(DOHYUN);
    }
  });

  it("keeps the first start time and moves only the expiry", () => {
    let list = republish([], DOHYUN, NOW);
    list = republish(list, DOHYUN, NOW + 3_000);
    expect(list).toHaveLength(1);
    expect(list[0].startedAtMs).toBe(NOW);
    expect(list[0].sentAtMs).toBe(NOW + 3_000);
    expect(list[0].expiresAtMs).toBe(NOW + 3_000 + TTL);
  });

  /**
   * 멈췄다 다시 시작하는 것은 **실제로 새 버스트**다. 만료로 명부에서 빠진 뒤의
   * 재등장은 새 엔트리이므로 새 시작 시각을 받아야 하고, 그러면 먼저 치고 있던
   * 사람 뒤에 선다.
   */
  it("gives a fresh start time to someone who stopped and came back", () => {
    let list = republish([], DOHYUN, NOW);
    list = republish(list, MINSEO, NOW + 1_000);
    // 이도현이 멈춘다 -> 만료 -> 청소
    list = pruneTypingSignals(list, NOW + TTL + 1);
    expect(list.map((s) => s.memberId)).toEqual([MINSEO]);
    // 다시 치기 시작한다: 이제 김민서 뒤다.
    list = republish(list, DOHYUN, NOW + TTL + 2);
    expect(
      liveTypists(list, {
        channelId: CH,
        nowMs: NOW + TTL + 2,
        isEligible: humansOnly,
      })
    ).toEqual([MINSEO, DOHYUN]);
  });

  /**
   * **수용 기준 밖의 추가분이고, 모바일(M2)이 알아야 하는 지점이다.**
   *
   * V8의 안정 정렬은 tie에서 삽입 순서를 지키는데, 삽입 순서는 프레임 도착 순서이고
   * 웹과 폰이 다를 수 있다. 그래서 tie를 member id로 가른다 — 화면 문장 단정을 쓰는
   * 쪽은 「같은 시작 시각이면 id 순」을 기대해야 하고 삽입 순서를 기대하면 안 된다.
   */
  it("breaks a start-time tie deterministically, not by arrival order", () => {
    const a = [
      signal({ memberId: MINSEO, startedAtMs: NOW }),
      signal({ memberId: DOHYUN, startedAtMs: NOW }),
    ];
    const b = [a[1], a[0]];
    const read = (list: TypingSignal[]) =>
      liveTypists(list, { channelId: CH, nowMs: NOW, isEligible: humansOnly });
    expect(read(a)).toEqual(read(b));

    // **결정적인 것만으로는 부족하다 — 어느 쪽으로 결정적인지를 못박는다** (#1065).
    //
    // 위 두 줄은 「도착 순서에 안 흔들린다」만 말한다. 그런데 이 tie를 실제로 읽는
    // 쪽(화면 문장 단정)은 **순서 그 자체**를 기대하고, 그 기대가 어디에도 적혀
    // 있지 않으면 픽스처 id가 우연히 정렬돼 초록인 테스트가 된다 — B3M의 M2 테스트가
    // 정확히 그 상태였다. 규칙은 **member id 오름차순**이다.
    expect(DOHYUN < MINSEO).toBe(true);
    expect(read(a)).toEqual([DOHYUN, MINSEO]);
  });

  /**
   * 같은 규칙을 문장 쪽에서 한 번 더. 이름이 아니라 **id**가 순서를 정한다는 것이
   * 요점이라, 이름 순서와 id 순서가 어긋나는 픽스처를 쓴다: 「지우」가 가나다순으로는
   * 앞이지만 id는 뒤(…104)이므로, 이름으로 정렬하는 구현은 여기서 걸린다.
   */
  it("spells the tie rule out in the sentence: id order, not name order", () => {
    const list = [
      signal({ memberId: JIWOO, startedAtMs: NOW }),
      signal({ memberId: DOHYUN, startedAtMs: NOW }),
    ];
    const names: Record<string, string> = {
      [DOHYUN]: "이도현",
      [JIWOO]: "박지우",
    };
    const ordered = liveTypists(list, {
      channelId: CH,
      nowMs: NOW,
      isEligible: humansOnly,
    }).map((id) => names[id]);
    expect(ordered).toEqual(["이도현", "박지우"]);
    expect(sentenceOf(ordered, WEB_TYPING_KEYS)).toBe("이도현 님, 박지우 님이 작성 중…");
    expect(sentenceOf(ordered, PHONE_TYPING_KEYS)).toBe("이도현, 박지우 작성 중");
  });

  it("folds the mixed case the wire sends", () => {
    // 서버는 Swift `uuidString`으로 대문자 id를 보낸다; 명부의 id는 소문자다.
    const list = [signal({ memberId: DOHYUN.toUpperCase() })];
    expect(
      liveTypists(list, {
        channelId: CH.toUpperCase(),
        nowMs: NOW,
        myMemberId: ME,
        isEligible: humansOnly,
      })
    ).toHaveLength(1);
  });

  it("hides me even when my id arrives upper-cased", () => {
    const list = [signal({ memberId: ME.toUpperCase() })];
    expect(
      liveTypists(list, {
        channelId: CH,
        nowMs: NOW,
        myMemberId: ME,
        isEligible: humansOnly,
      })
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 문구와 조각 — 웹·폰 공용 `typingLineParts` · `typingLeadCells`
// ---------------------------------------------------------------------------

describe("typingLineParts", () => {
  it("says nothing when nobody is typing", () => {
    expect(typingLineParts(ko, [], WEB_TYPING_KEYS)).toBeNull();
    expect(typingLineParts(ko, [], PHONE_TYPING_KEYS)).toBeNull();
    expect(typingLineParts(en, [], PHONE_TYPING_KEYS)).toBeNull();
  });

  it("names one person, two people, and collapses from three on (fixed rule)", () => {
    expect(TYPING_AGGREGATE_THRESHOLD_FALLBACK).toBe(3);
    // 웹 키 (기본)
    expect(sentenceOf(["이도현"])).toBe("이도현 님이 작성 중…");
    expect(sentenceOf(["이도현", "김민서"])).toBe("이도현 님, 김민서 님이 작성 중…");
    expect(sentenceOf(["이도현", "김민서", "박지우"])).toBe("이도현 님 외 2명이 작성 중…");
    // 폰 키 — 한국어는 예전 글과 글자째 같다(1명 · 2명 · 3명 이상)
    expect(sentenceOf(["이도현"], PHONE_TYPING_KEYS)).toBe("이도현 작성 중");
    expect(sentenceOf(["이도현", "김민서"], PHONE_TYPING_KEYS)).toBe("이도현, 김민서 작성 중");
    expect(sentenceOf(["이도현", "김민서", "박지우"], PHONE_TYPING_KEYS)).toBe("이도현 외 2명 작성 중");
    expect(sentenceOf(["이도현", "김민서", "박지우", "정하린"], PHONE_TYPING_KEYS)).toBe("이도현 외 3명 작성 중");
  });

  it("hands the names out as their own pieces (M-1)", () => {
    expect(typingLineParts(ko, ["이도현"], WEB_TYPING_KEYS)).toEqual({
      lead: [
        { text: "이도현", name: true },
        { text: " 님이", name: false },
      ],
      tail: " 작성 중…",
      label: "이도현 님이 작성 중",
    });
    expect(typingLineParts(ko, ["이도현", "김민서"], WEB_TYPING_KEYS)).toEqual({
      lead: [
        { text: "이도현", name: true },
        { text: " 님, ", name: false },
        { text: "김민서", name: true },
        { text: " 님이", name: false },
      ],
      tail: " 작성 중…",
      label: "이도현 님, 김민서 님이 작성 중",
    });
    expect(typingLineParts(ko, ["이도현", "김민서"], PHONE_TYPING_KEYS)).toEqual({
      lead: [
        { text: "이도현", name: true },
        { text: ", ", name: false },
        { text: "김민서", name: true },
      ],
      tail: " 작성 중",
      label: "이도현, 김민서 작성 중",
    });
  });

  it("puts 님 on every listed name in web keys (N-1) and omits honorific in phone keys", () => {
    for (const [names, count] of [
      [["이도현"], 1],
      [["이도현", "김민서"], 2],
      [["이도현", "김민서", "박지우"], 1],
    ] as const) {
      const sentence = sentenceOf(names, WEB_TYPING_KEYS) ?? "";
      expect(sentence.match(/님/g)).toHaveLength(count);
    }
    expect(sentenceOf(["a", "b", "c"], PHONE_TYPING_KEYS)).not.toContain("님");
  });

  it("always keeps the verb in the tail and keeps the tail free of orphan particles (M-3 · W-3)", () => {
    for (const keys of [WEB_TYPING_KEYS, PHONE_TYPING_KEYS]) {
      for (const names of [
        ["이도현"],
        ["김민서 프로덕트디자인", "이도현 플랫폼엔지니어링"],
        ["a", "b", "c"],
        ["a", "b", "c", "d", "e"],
      ]) {
        const parts = typingLineParts(ko, names, keys);
        expect(parts).not.toBeNull();
        expect(parts?.tail).toContain("작성 중");
        expect(parts?.tail).not.toMatch(/^[\s]*(님|명)?[이가은는]/);
        for (const piece of parts?.lead ?? []) {
          expect(piece.text).not.toContain("작성 중");
          expect(piece.text).not.toContain("…");
        }
      }
    }
  });

  it("strips the trailing ellipsis from the assistive label (M-2)", () => {
    expect(typingLineParts(ko, ["이도현"], WEB_TYPING_KEYS)?.label).toBe("이도현 님이 작성 중");
    expect(typingLineParts(ko, ["이도현", "김민서", "박지우"], WEB_TYPING_KEYS)?.label).toBe("이도현 님 외 2명이 작성 중");
    expect(typingLineParts(ko, ["이도현", "김민서", "박지우"], PHONE_TYPING_KEYS)?.label).toBe("이도현 외 2명 작성 중");
    expect(typingLineParts(en, ["Alice"], WEB_TYPING_KEYS)?.label).toBe("Alice is typing");
  });

  it("produces zero Hangul in English and translates across all seven locales", () => {
    const HANGUL = /[ㄱ-ㅎㅏ-ㅣ가-힣]/;
    for (const names of [["Alice"], ["Alice", "Bob"], ["Alice", "Bob", "Carol"], ["Alice", "Bob", "Carol", "Dave"]]) {
      const parts = typingLineParts(en, names, PHONE_TYPING_KEYS);
      expect(parts).not.toBeNull();
      expect(joined(parts)).not.toMatch(HANGUL);
      expect(parts?.label).not.toMatch(HANGUL);
    }
    expect(sentenceOf(["Alice"], PHONE_TYPING_KEYS, en)).toBe("Alice is typing");
    expect(sentenceOf(["Alice", "Bob"], PHONE_TYPING_KEYS, en)).toBe("Alice and Bob are typing");
    expect(sentenceOf(["Alice", "Bob", "Carol"], PHONE_TYPING_KEYS, en)).toBe("Alice and 2 others are typing");
    expect(sentenceOf(["Alice", "Bob", "Carol", "Dave"], PHONE_TYPING_KEYS, en)).toBe("Alice and 3 others are typing");

    for (const [locale, format] of ALL_LOCALES) {
      for (const names of [
        ["Alice"],
        ["Alice", "Bob"],
        ["Alice", "Bob", "Carol"],
        ["Alice", "Bob", "Carol", "Dave"],
      ]) {
        const parts = typingLineParts(format, names, PHONE_TYPING_KEYS);
        expect(parts, `${locale} (${names.length})`).not.toBeNull();
        expect(parts?.lead.some((piece) => piece.name && piece.text === "Alice")).toBe(true);
        if (locale !== "ko-KR") {
          expect(joined(parts)).not.toMatch(HANGUL);
        }
      }
    }
  });

  it("keeps a non-empty predicate tail across all seven locales for 1, 2, and 3+ typists (#6506)", () => {
    // `typingLineParts`는 마지막 이름 뒤 첫 빈칸까지를 `lead`로 잡고 그 뒤를 `tail`로 둔다.
    // 번역문에서 이름 뒤 빈칸이 빠지면 서술어 전체가 `lead`로 빨려 들어가 `tail`이 비고, 좁은 폭에서 동사가 잘린다.
    for (const [locale, format] of ALL_LOCALES) {
      for (const keys of [PHONE_TYPING_KEYS, WEB_TYPING_KEYS]) {
        for (const names of [
          ["Alice"],
          ["Alice", "Bob"],
          ["Alice", "Bob", "Carol"],
          ["Alice", "Bob", "Carol", "Dave"],
        ]) {
          const tag = `${locale} ${keys.one} (${names.length})`;
          const parts = typingLineParts(format, names, keys);
          expect(parts, tag).not.toBeNull();
          expect(parts?.tail.trim().length, tag).toBeGreaterThan(0);
          expect(parts?.tail, tag).not.toContain("Alice");
          expect(parts?.tail, tag).not.toContain("Bob");
          if (names.length >= 3) {
            expect(parts?.tail, tag).toContain(String(names.length - 1));
          }
        }
      }
    }
    // 음성 대조: 이름 뒤 빈칸이 빠진 번역문은 실제로 서술어가 `lead`로 빨려 들어가 `tail`이 빈다.
    const missingSpace = ((_key: string, values?: { name?: string }) =>
      `${values?.name ?? ""}が入力中`) as unknown as MessageService["formatMessage"];
    expect(typingLineParts(missingSpace, ["Alice"], PHONE_TYPING_KEYS)?.tail).toBe("");
  });

  it("keeps the whole message in lead when a translation omits name slots", () => {
    const noSlot = (() => "Someone is typing") as unknown as MessageService["formatMessage"];
    expect(typingLineParts(noSlot, ["Alice"], PHONE_TYPING_KEYS)).toEqual({
      lead: [{ text: "Someone is typing", name: false }],
      tail: "",
      label: "Someone is typing",
    });
  });
});

// ---------------------------------------------------------------------------
// 와이어
// ---------------------------------------------------------------------------

describe("the ephemeral rail is its own namespace (가드 1)", () => {
  it("never collides with the durable channel name", () => {
    const typing = centrifugoTypingChannelName(WS, CH);
    expect(typing).toBe(`typing:ws${WS.toUpperCase()}.${CH.toUpperCase()}`);
    expect(typing).not.toBe(centrifugoChannelName(WS, CH));
    expect(typing.startsWith("ch:")).toBe(false);
    expect(typing.startsWith("dm:")).toBe(false);
  });

  it("uppercases ids like every other momo channel", () => {
    // 케이싱이 갈리면 레일은 조용히 비어 있고 어디에도 오류가 남지 않는다.
    expect(centrifugoTypingChannelName(WS.toLowerCase(), CH.toLowerCase())).toBe(
      centrifugoTypingChannelName(WS.toUpperCase(), CH.toUpperCase())
    );
  });
});

describe("asTypingFrame", () => {
  const good = {
    type: "ephemeral.typing",
    v: 1,
    ts: NOW,
    payload: {
      workspace_id: WS.toUpperCase(),
      channel_id: CH.toUpperCase(),
      member_id: DOHYUN.toUpperCase(),
      expires_at: NOW + TTL,
    },
  };

  it("accepts the frame the server actually publishes", () => {
    expect(asTypingFrame(good)).not.toBeNull();
  });

  /**
   * ADR-0149 가드 2의 클라 쪽 절반. 새 휘발 신호가 생기면 서버의 enum과 이 좁힘이
   * 함께 늘어야 하고, 그 둘이 리뷰에 걸리는 것이 가드의 전부다.
   */
  it("refuses every signal type v0 did not open", () => {
    for (const type of ["ephemeral.reading", "ephemeral.online", "message.new"]) {
      expect(asTypingFrame({ ...good, type })).toBeNull();
    }
  });

  it("refuses a frame with no expiry, which nothing could ever forget", () => {
    const { expires_at: _dropped, ...rest } = good.payload;
    expect(asTypingFrame({ ...good, payload: rest })).toBeNull();
    expect(
      asTypingFrame({ ...good, payload: { ...good.payload, expires_at: "soon" } })
    ).toBeNull();
  });

  it("refuses malformed ids and non-objects", () => {
    expect(
      asTypingFrame({ ...good, payload: { ...good.payload, member_id: 7 } })
    ).toBeNull();
    expect(asTypingFrame(null)).toBeNull();
    expect(asTypingFrame("ephemeral.typing")).toBeNull();
    expect(asTypingFrame({ type: "ephemeral.typing", v: 1, ts: NOW })).toBeNull();
  });

  /** 불변식 4 — 휘발 신호는 seq를 소비하지 않는다. 서버가 키를 아예 빼서 보낸다. */
  it("carries no seq to be mistaken for a gap", () => {
    const frame = asTypingFrame(good);
    expect(frame).not.toBeNull();
    expect((frame as unknown as Record<string, unknown>).seq).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 컴포저 키: 인용 취소와 겹치지 않는지 (W1과의 접점)
// ---------------------------------------------------------------------------

describe("Esc keeps one meaning per open thing", () => {
  const key = (over = {}) => ({
    key: "Escape",
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    composing: false,
    ...over,
  });

  it("closes the mention list before it touches a pinned quote", () => {
    expect(
      composerKeyIntent(key(), {
        mentionsOpen: true,
        justComposed: false,
        enterSends: true,
        quoteOpen: true,
      })
    ).toBe("mention-close");
  });

  it("cancels the quote only when nothing else is open", () => {
    expect(
      composerKeyIntent(key(), {
        mentionsOpen: false,
        justComposed: false,
        enterSends: true,
        quoteOpen: true,
      })
    ).toBe("quote-cancel");
  });

  it("stays out of the way when there is nothing to close", () => {
    expect(
      composerKeyIntent(key(), {
        mentionsOpen: false,
        justComposed: false,
        enterSends: true,
      })
    ).toBe("pass");
  });

  it("never fights an IME", () => {
    expect(
      composerKeyIntent(key({ composing: true }), {
        mentionsOpen: false,
        justComposed: false,
        enterSends: true,
        quoteOpen: true,
      })
    ).toBe("pass");
  });
});

describe("typingLeadCells — 이름마다 한 칸 (#5582 R2-M1)", () => {
  const cells = (
    names: readonly string[],
    keys: TypingLineKeys = PHONE_TYPING_KEYS,
    format: MessageService["formatMessage"] = ko
  ) =>
    typingLeadCells(typingLineParts(format, names, keys)?.lead ?? []).map((cell) => ({
      text: cell.pieces.map((piece) => piece.text).join(""),
      name: cell.name,
    }));

  it("둘: 쉼표·조사는 첫 이름 칸 안(함께 잘린다), 빈칸·접속사는 줄지 않는 칸, 둘째 이름은 자기 칸", () => {
    expect(cells(["김민수", "이하늘"], PHONE_TYPING_KEYS, ko)).toEqual([
      { text: "김민수,", name: true },
      { text: " ", name: false },
      { text: "이하늘", name: true },
    ]);
    expect(cells(["김민수", "이하늘"], WEB_TYPING_KEYS, ko)).toEqual([
      { text: "김민수 님,", name: true },
      { text: " ", name: false },
      { text: "이하늘 님이", name: true },
    ]);
    expect(cells(["Alice", "Bob"], PHONE_TYPING_KEYS, en)).toEqual([
      { text: "Alice", name: true },
      { text: " and ", name: false },
      { text: "Bob", name: true },
    ]);
  });

  it("하나 · 셋부터: 앞부분은 이름 칸 하나이고 「 외 N명 작성 중」은 꼬리에서 줄지 않는다", () => {
    expect(cells(["김민수"], PHONE_TYPING_KEYS, ko)).toEqual([{ text: "김민수", name: true }]);
    expect(cells(["김민수", "이하늘", "박도윤"], PHONE_TYPING_KEYS, ko)).toEqual([{ text: "김민수", name: true }]);
    expect(typingLineParts(ko, ["김민수", "이하늘", "박도윤"], PHONE_TYPING_KEYS)?.tail).toBe(" 외 2명 작성 중");
  });

  it("칸을 이어 붙이면 앞부분과 한 글자도 다르지 않다", () => {
    for (const [format, names] of [
      [ko, ["김민수", "이하늘"]],
      [ko, ["김민수", "이하늘", "박도윤"]],
      [ko, ["A"]],
      [en, ["Alice", "Bob"]],
    ] as const) {
      const lead = typingLineParts(format, names, PHONE_TYPING_KEYS)?.lead ?? [];
      expect(cells(names, PHONE_TYPING_KEYS, format).map((cell) => cell.text).join("")).toBe(
        lead.map((piece) => piece.text).join("")
      );
    }
  });
});

describe("clearTypingSignal — 새 글이 서면 그 사람의 작성 중을 바로 걷는다", () => {
  // 고치기 전에는 작성 중 명부에서 특정 사람만 빼는 함수가 없어 컴파일·단정이 빨개진다.
  it("같은 방·같은 사람의 신호만 대소문자 구분 없이 지우고, 다른 사람과 다른 방은 그대로 둔다", () => {
    const initial: TypingSignal[] = [
      signal({ channelId: CH, memberId: DOHYUN }),
      signal({ channelId: CH, memberId: MINSEO }),
      signal({ channelId: OTHER_CH, memberId: DOHYUN }),
    ];
    const cleared = clearTypingSignal(initial, CH.toUpperCase(), DOHYUN.toUpperCase());
    expect(cleared.map((entry) => [entry.channelId, entry.memberId])).toEqual([
      [CH, MINSEO],
      [OTHER_CH, DOHYUN],
    ]);
    // 지울 신호가 없으면 같은 배열 참조를 돌려준다.
    expect(clearTypingSignal(cleared, CH, JIWOO)).toBe(cleared);
  });
});
