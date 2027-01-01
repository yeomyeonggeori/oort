import { afterEach, describe, expect, it, vi } from "vitest";
import { catalog as enCatalog } from "../../i18n/generated/en-US";
import { catalog as frCatalog } from "../../i18n/generated/fr-FR";
import { catalog as koCatalog } from "../../i18n/generated/ko-KR";
import { createLocaleService, resolveLocaleContext, type MessageCatalog, type SupportedLocale } from "../../i18n";
import { setChannelNotificationPref } from "../../lib/api";
import { installCoreHost, resetCoreHost } from "../../runtime/host";
import {
  nextQuietEnd,
  quietBefore,
  quietChoiceRows,
  quietReceipt,
  quietRecheckIn,
  quietUntil,
  quietUntilLabel,
  quietUntilOf,
  withQuiet,
} from "./quiet";

const localeOf = (tag: SupportedLocale, catalog: MessageCatalog) =>
  createLocaleService({ ...resolveLocaleContext(tag, { languages: [tag] }), catalog });
const ko = localeOf("ko-KR", koCatalog);

// 모든 시각은 기기의 시간대다. 2027-01-01(금) 09:41.
const NOW = new Date(2027, 0, 1, 9, 41).getTime();
const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute).getTime();

describe("얼마나", () => {
  it("한 시간은 지금부터, 내일 아침은 기기 시간대의 다음 날 9시, 계속은 끝이 없다", () => {
    expect(quietUntil("hour", NOW)).toBe(at(1, 10, 41));
    expect(quietUntil("morning", NOW)).toBe(at(2, 9));
    expect(quietUntil("morning", at(1, 0, 30))).toBe(at(2, 9));
    expect(quietUntil("always", NOW)).toBeUndefined();
  });

  it("메뉴의 세 줄: 이름과 끝나는 시각", () => {
    expect(quietChoiceRows(ko, NOW)).toEqual([
      { choice: "hour", label: "한 시간", time: "오전 10:41" },
      { choice: "morning", label: "내일 아침까지", time: "오전 9:00" },
      { choice: "always", label: "계속" },
    ]);
  });
});

describe("바꾼 뒤의 말", () => {
  it("오늘이면 시각만, 내일이면 내일을 붙인다", () => {
    const say = (next: { muted: boolean; mutedUntilMs?: number }) => quietReceipt(ko, next, NOW);
    expect(say({ muted: true, mutedUntilMs: at(1, 10, 41) })).toBe("오전 10:41까지 조용해요");
    expect(say({ muted: true, mutedUntilMs: at(2, 9) })).toBe("내일 오전 9:00까지 조용해요");
    expect(say({ muted: true })).toBe("알림을 껐어요");
    expect(say({ muted: false })).toBe("알림을 켰어요");
    expect(quietUntilLabel(ko, at(2, 9), NOW)).toBe("내일 오전 9:00까지");
  });

  it("다른 언어도 제 말로 선다", () => {
    expect(quietReceipt(localeOf("en-US", enCatalog), { muted: true, mutedUntilMs: at(2, 9) }, NOW)).toMatch(
      /^Quiet until tomorrow at 9:00/
    );
    expect(quietUntilLabel(localeOf("fr-FR", frCatalog), at(2, 9), NOW)).toMatch(/^Jusqu’à demain à 0?9:00/);
  });
});

describe("상태", () => {
  it("켜진 대화의 남은 기한과 모르는 값은 읽지 않는다", () => {
    expect(quietUntilOf({ muted: true, mutedUntilMs: at(2, 9) })).toBe(at(2, 9));
    expect(quietUntilOf({ muted: false, mutedUntilMs: at(2, 9) })).toBeUndefined();
    expect(quietUntilOf({ muted: true, mutedUntilMs: null as unknown as number })).toBeUndefined();
  });

  it("두 칸은 함께 움직인다: 「계속」으로 바꾸면 앞 기한이 남지 않는다", () => {
    const row = { id: "c", muted: true, mutedUntilMs: at(2, 9) };
    expect(withQuiet(row, true)).toEqual({ id: "c", muted: true });
    expect(withQuiet(row, false)).toEqual({ id: "c", muted: false });
    expect(withQuiet({ id: "c", muted: false }, true, at(1, 10))).toEqual({ id: "c", muted: true, mutedUntilMs: at(1, 10) });
  });

  it("되돌리기는 기한까지 되살리고, 그 사이 끝난 기한은 다시 걸지 않는다", () => {
    const was = { muted: true, mutedUntilMs: at(1, 10) };
    expect(quietBefore(was, NOW)).toEqual(was);
    expect(quietBefore(was, at(1, 11))).toEqual({ muted: false });
    expect(quietBefore({ muted: true }, NOW)).toEqual({ muted: true });
  });

  it("가장 먼저 끝나는 때를 보고, 먼 기한도 타이머의 한도 안에서 기다린다", () => {
    expect(nextQuietEnd([{ muted: true, mutedUntilMs: at(5, 9) }, { muted: true, mutedUntilMs: at(2, 9) }, { muted: true }])).toBe(at(2, 9));
    expect(nextQuietEnd([{ muted: false, mutedUntilMs: at(2, 9) }])).toBeUndefined();
    expect(quietRecheckIn(NOW + 1_000, NOW)).toBe(1_500);
    expect(quietRecheckIn(NOW, NOW)).toBe(60_000);
    expect(quietRecheckIn(NOW + 300 * 86_400_000, NOW)).toBeLessThan(2 ** 31);
  });
});

describe("서버에 싣는 것", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetCoreHost();
  });

  it("기한은 끌 때만 싣는다: 켤 때와 「계속」에는 없다", async () => {
    installCoreHost({
      apiBase: () => "https://oort.test",
      absoluteApiBase: () => "https://oort.test",
      buildMode: () => "test",
      session: {
        getAccessToken: () => null, getRefreshToken: () => null, getPersistedSession: () => null,
        applyLogin() {}, applyRotation() {}, markAuthExpired() {}, clearSession() {},
      },
    });
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ muted: true }), { headers: { "Content-Type": "application/json" } });
    });
    await setChannelNotificationPref("ws", "ch", true, at(2, 9));
    await setChannelNotificationPref("ws", "ch", true);
    await setChannelNotificationPref("ws", "ch", false, at(2, 9));
    expect(sent).toEqual([{ muted: true, mutedUntilMs: at(2, 9) }, { muted: true }, { muted: false }]);
  });
});
