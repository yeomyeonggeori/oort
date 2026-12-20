import { describe, expect, it } from "vitest";
import { createMessageService, loadMessageCatalog } from "@momo/core/i18n";

// =============================================================================
// 다른 창이 보내는 중인 글의 지우기 문장 둘 (#6923 — #6920이 남긴 것). 일곱 언어 모두 키가 있고, 수를 읽는 문장은 단복수 · 받침이 맞는다.
//   timeline.send.discardBlockedElsewhere  꺼진 지우기 X 의 까닭(풍선 · 낭독)
//   timeline.send.discardAllSkipped        「모두 지우기」 확인 창에서 빠진 글의 수
// 화면에 잇는 일은 #6920(다른 창 값 · 지울 수)이 트랙에 들어온 뒤다 - 여기서는 사전의 문장만 잰다.
// =============================================================================

const LOCALES = ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"] as const;

async function service(locale: (typeof LOCALES)[number]) {
  return createMessageService({ messageLocale: locale, catalog: await loadMessageCatalog(locale) });
}

describe("다른 창이 보내는 중인 글의 지우기 문장 (#6923)", () => {
  it("한국어: 꺼진 X 의 까닭과 빠진 글의 수(개는 - 수와 무관하게 같은 조사)", async () => {
    const ko = await service("ko-KR");
    expect(ko.formatMessage("timeline.send.discardBlockedElsewhere")).toBe("다른 창에서 보내는 중이라 지금은 지울 수 없어요");
    expect(ko.formatMessage("timeline.send.discardAllSkipped", { count: 1 })).toBe("다른 창에서 보내는 중인 글 1개는 빼고 지워요");
    expect(ko.formatMessage("timeline.send.discardAllSkipped", { count: 2 })).toBe("다른 창에서 보내는 중인 글 2개는 빼고 지워요");
    expect(ko.formatMessage("timeline.send.discardAllSkipped", { count: 10 })).toBe("다른 창에서 보내는 중인 글 10개는 빼고 지워요");
    // 「전송 중」(시계 풍선의 이름)과 다른 문장이다: 까닭은 지울 수 없는 이유를 말한다.
    expect(ko.formatMessage("timeline.send.discardBlockedElsewhere")).not.toBe(ko.formatMessage("timeline.send.sending"));
  });

  it("영어 · 스페인어 · 프랑스어: 하나와 여럿이 다른 꼴이다", async () => {
    const en = await service("en-US");
    expect(en.formatMessage("timeline.send.discardAllSkipped", { count: 1 })).toBe("1 message being sent from another window won't be deleted");
    expect(en.formatMessage("timeline.send.discardAllSkipped", { count: 2 })).toBe("2 messages being sent from another window won't be deleted");
    const es = await service("es-419");
    expect(es.formatMessage("timeline.send.discardAllSkipped", { count: 1 })).toBe("No se eliminará 1 mensaje que se está enviando desde otra ventana");
    expect(es.formatMessage("timeline.send.discardAllSkipped", { count: 3 })).toBe("No se eliminarán 3 mensajes que se están enviando desde otra ventana");
    const fr = await service("fr-FR");
    expect(fr.formatMessage("timeline.send.discardAllSkipped", { count: 1 })).toBe("1 message en cours d'envoi depuis une autre fenêtre ne sera pas supprimé");
    expect(fr.formatMessage("timeline.send.discardAllSkipped", { count: 2 })).toBe("2 messages en cours d'envoi depuis une autre fenêtre ne seront pas supprimés");
  });

  it("일곱 언어 모두 제 사전에 두 문장이 있고 수를 그대로 읽는다(영어로 떨어지지 않는다)", async () => {
    const en = await service("en-US");
    const english = en.formatMessage("timeline.send.discardBlockedElsewhere");
    const englishSkipped = en.formatMessage("timeline.send.discardAllSkipped", { count: 7 });
    for (const locale of LOCALES) {
      const messages = await service(locale);
      const reason = messages.formatMessage("timeline.send.discardBlockedElsewhere");
      expect(reason.length, locale).toBeGreaterThan(0);
      const skipped = messages.formatMessage("timeline.send.discardAllSkipped", { count: 7 });
      expect(skipped, locale).toContain("7");
      if (locale !== "en-US") {
        expect(reason, locale).not.toBe(english);
        expect(skipped, locale).not.toBe(englishSkipped);
      }
    }
  });
});
