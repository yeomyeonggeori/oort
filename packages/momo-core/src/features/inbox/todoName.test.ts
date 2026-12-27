import { describe, expect, it } from "vitest";
import enUS from "../../i18n/catalogs/en-US/inbox.json";
import koKR from "../../i18n/catalogs/ko-KR/inbox.json";
import esInbox from "../../i18n/catalogs/es-419/inbox.json";
import frInbox from "../../i18n/catalogs/fr-FR/inbox.json";
import jaInbox from "../../i18n/catalogs/ja-JP/inbox.json";
import hansInbox from "../../i18n/catalogs/zh-Hans/inbox.json";
import hantInbox from "../../i18n/catalogs/zh-Hant/inbox.json";
import enWork from "../../i18n/catalogs/en-US/workItems.json";
import esWork from "../../i18n/catalogs/es-419/workItems.json";
import frWork from "../../i18n/catalogs/fr-FR/workItems.json";
import jaWork from "../../i18n/catalogs/ja-JP/workItems.json";
import koWork from "../../i18n/catalogs/ko-KR/workItems.json";
import hansWork from "../../i18n/catalogs/zh-Hans/workItems.json";
import hantWork from "../../i18n/catalogs/zh-Hant/workItems.json";

// 내가 답해야 이어지는 것의 묶음 이름은 「처리할 일」 하나다 (#8126 2번). 인박스의 거르는 칸 · 그 안의 업무 묶음 · 업무 첫 화면의 묶음이 저마다
// 「처리할 일」 · 「결정 대기」 · 「결정 대기」라, 같은 줄을 두 이름으로 불렀다. 폰의 그 칸 안 묶음은 「지금 할 일」이라 셋째 이름이었다.
describe("「처리할 일」의 이름", () => {
  it.each([["ko-KR", koKR, koWork, "처리할 일"], ["en-US", enUS, enWork, "To do"]] as const)("%s: 거르는 칸과 세 묶음이 같은 말이다", (_locale, inbox, work, name) => {
    expect([inbox["inbox.mailbox.filterTask"], inbox["inbox.filter.needsAction"], inbox["inbox.section.activeTodo"], work["workItems.flow.decisions"]]).toEqual([name, name, name, name]);
  });

  it("인박스의 이름이 아직 없는 다섯 언어도 묶음은 같은 뜻으로 부른다", () => {
    const names = ["やること", "待处理", "待處理", "Por hacer", "À faire"];
    expect([jaWork, hansWork, hantWork, esWork, frWork].map((work) => work["workItems.flow.decisions"])).toEqual(names);
    expect([jaInbox, hansInbox, hantInbox, esInbox, frInbox].map((inbox) => inbox["inbox.section.activeTodo"])).toEqual(names);
  });
});
