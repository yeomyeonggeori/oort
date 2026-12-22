import { TYPE } from "@formatjs/icu-messageformat-parser";
import { describe, expect, it } from "vitest";
import { createDeferredLocaleService, ELEMENT } from "@momo/core/i18n/deferred";
import { loadMessageCatalog, resolveLocaleContext } from "@momo/core/i18n";
import { installLocaleService, standaloneLocale } from "./standaloneLocale";

describe("공급자 밖의 언어 서비스 (#8029)", () => {
  it("설치 전에는 영어로 답하고, 앱이 설치한 뒤에는 앱의 언어로 답한다", async () => {
    expect(standaloneLocale().formatMessage("common.action.retry")).toBe("Try again");
    installLocaleService(createDeferredLocaleService({
      ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"] }),
      catalog: await loadMessageCatalog("ko-KR"),
    }));
    expect(standaloneLocale().formatMessage("common.action.retry")).toBe("다시 시도");
  });

  it("코어가 적어 둔 ICU 원소 번호는 파서의 것과 같다", () => {
    expect(ELEMENT).toEqual({
      argument: TYPE.argument, number: TYPE.number, date: TYPE.date, time: TYPE.time, select: TYPE.select, plural: TYPE.plural,
    });
  });
});
