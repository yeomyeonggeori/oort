import { describe, expect, it } from "vitest";
import { catalog as enUS } from "../../i18n/generated/en-US";
import { catalog as es419 } from "../../i18n/generated/es-419";
import { catalog as frFR } from "../../i18n/generated/fr-FR";
import { catalog as jaJP } from "../../i18n/generated/ja-JP";
import { catalog as koKR } from "../../i18n/generated/ko-KR";
import { catalog as zhHans } from "../../i18n/generated/zh-Hans";
import { catalog as zhHant } from "../../i18n/generated/zh-Hant";
import { createMessageCopy } from "../../testkit";
import { CANCEL_CONFIRM_SENTENCE } from "../agents/runCancel";

// 폰의 작업 맡기기 · 작업 세션 · 설정이 읽는 말 (#8126 23 · 26 · 28번). 권한을 허락하는 카드가 들어 있어, 한 언어에라도 빠진 문장이 있으면 그 자리에
// 다른 언어가 선다. 화면이 이 열쇠를 실제로 쓰는지는 폰의 시험(`koreanLeft`)이 본다.
const GROUPS = ["work.", "workspace.delegate.", "settings.phonePage.", "settings.notifRules.workComplete", "memory.phonePause."];
const OTHERS = { "en-US": enUS, "ja-JP": jaJP, "zh-Hans": zhHans, "zh-Hant": zhHant, "es-419": es419, "fr-FR": frFR };
const keys = Object.keys(koKR).filter((key) => GROUPS.some((group) => key.startsWith(group)) && !key.startsWith("workspace.delegate.destination") );
const ko = createMessageCopy({ messageLocale: "ko-KR", catalog: koKR });

describe("작업의 말", () => {
  it.each(Object.entries(OTHERS))("%s: 빠진 문장이 없고 한국어가 섞이지 않는다", (_locale, catalog) => {
    expect(keys.length).toBeGreaterThan(250);
    expect(keys.filter((key) => !(key in catalog))).toEqual([]);
    expect(keys.filter((key) => /[가-힣]/.test(JSON.stringify((catalog as Record<string, unknown>)[key])))).toEqual([]);
  });

  it("일을 그만두는 단추는 폰과 웹의 작업 세션 · 「내 업무」 · 웹의 요청 카드에서 같은 말이다", () => {
    expect([ko("work.stop.action"), ko("workItems.flow.release"), ko("timeline.requestCard.stop")]).toEqual(["그만하기", "그만하기", "그만하기"]);
    expect(ko("timeline.requestCard.stopAsk")).toBe("그만하기, 확인 필요");
    expect(Object.keys(koKR).filter((key) => key.startsWith("work.") && /멈추기|멈출까요/.test(JSON.stringify((koKR as Record<string, unknown>)[key])))).toEqual([]);
  });

  it("요청 카드가 묻는 말은 작업 패널 · 폰 대화와 같은 문장이고, 다른 언어도 묻는 말로 시작한다", () => {
    expect(ko("timeline.requestCard.stopConfirm")).toBe(CANCEL_CONFIRM_SENTENCE);
    const first = (catalog: unknown) => (catalog as Record<string, { value: string }[]>)["timeline.requestCard.stopConfirm"]![0]!.value.split(/(?<=[?？])/)[0];
    expect(Object.values(OTHERS).filter((catalog) => !/[?？]$/.test(first(catalog)!))).toEqual([]);
  });

  it.each(Object.entries({ "ko-KR": koKR, ...OTHERS }))("%s: 웹 · 맥이 한 문단으로 묻는 말은 폰의 물음과 설명 그대로다", (_locale, catalog) => {
    const [whole, ask, detail] = ["work.stop.desktopAsk", "work.stop.ask", "work.stop.detail"].map((key) => (catalog as unknown as Record<string, { value: string }[]>)[key]![0]!.value);
    expect([`${ask} ${detail}`, `${ask}${detail}`]).toContain(whole);
  });
});
