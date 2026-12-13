import { describe, expect, it } from "vitest";
import {
  BROWSER_GUEST_READONLY,
  BROWSER_NOT_CURRENT,
  BROWSER_OPEN_ITEM_GONE,
  BROWSER_OPEN_NEWER,
  DETAIL_EVIDENCE_EMPTY,
  DETAIL_EVIDENCE_HEADING,
  DETAIL_EVIDENCE_NOTE,
  DETAIL_HISTORY_EMPTY,
  DETAIL_HISTORY_ERROR,
  DETAIL_HISTORY_HEADING,
  EDIT_FIELD_LABEL,
  EDIT_LABEL,
  EDIT_MAX_CHARS,
  EDIT_NOTICE,
  EDIT_SAVED,
  FORGET_BUSY,
  FORGET_DESCRIPTION,
  FORGET_IRREVERSIBLE,
  FORGET_LABEL,
  FORGET_TITLE,
  ITEM_CONFLICT_MESSAGE,
  ITEM_EDIT_REFUSED_MESSAGE,
  ITEM_FORBIDDEN_MESSAGE,
  ITEM_WRITE_FAILED_MESSAGE,
  MEMORY_KIND_LABEL,
  MEMORY_ORIGIN_LABEL,
  DETAIL_LABEL,
  BROWSER_PERSONAL_SPACE,
  EDIT_CANCEL,
  EDIT_SAVE,
  FORGET_CANCEL,
  editDraftProblem,
  editedByLine,
  forgottenNotice,
  itemReadError,
  memoryEventLabel,
} from "@momo/core/features/memory/browser";
import {
  BEHIND_HEAD_COPY,
  CHANNEL_SWITCH_ADMIN_ONLY_REASON,
  MEMORY_OFF_COPY,
  MEMORY_SETTINGS_LOAD_ERROR,
  memoryWriteErrorMessage,
  MISSED_EMPTY_COPY,
  MISSED_ERROR_COPY,
  MISSED_NOT_YET_COPY,
  digestSourceLabel,
  evidenceAccessibleLabel,
  evidenceLabel,
} from "@momo/core/features/memory/presentation";
import * as revert from "@momo/core/features/memory/timeline";
import { ApiError } from "@momo/core/lib/api";
import { memoryEventLabelKey } from "./memoryEventLabelKey";
import { koreanFormatMessage as t, koreanLocale } from "@/testing/koLocale";
import * as timeline from "@momo/core/features/memory/timeline";
import type { MessageRef } from "@momo/core/i18n/keys";

// #7174: the memory screens' Korean is unchanged by the move to dictionary keys. Sentences the web
// used to take from the core memory model must read exactly as the core (and the phone) still
// writes them; literals that lived in the web files must read exactly as they were written.

describe("기억 화면 사전의 한국어 값 (#7174)", () => {
  it("코어 기억 모형이 쓰던 문장과 글자째 같다", () => {
    const pairs: Array<[string, string]> = [
      [t("memory.channel.adminOnly"), CHANNEL_SWITCH_ADMIN_ONLY_REASON],
      [t("memory.missed.behind"), BEHIND_HEAD_COPY],
      [t("memory.missed.empty"), MISSED_EMPTY_COPY],
      [t("memory.missed.notYet"), MISSED_NOT_YET_COPY],
      [t("memory.missed.error"), MISSED_ERROR_COPY],
      [t("memory.missedOff.workspaceOff"), MEMORY_OFF_COPY.workspaceOff],
      [t("memory.missedOff.workspacePaused"), MEMORY_OFF_COPY.workspacePaused],
      [t("memory.missedOff.channelExcluded"), MEMORY_OFF_COPY.channelExcluded],
      [t("memory.missedOff.channelPaused"), MEMORY_OFF_COPY.channelPaused],
      [t("memory.missedOff.mePaused"), MEMORY_OFF_COPY.mePaused],
      [t("memory.missed.source", { count: 1234 }), digestSourceLabel({ sourceCount: 1234 })],
      [t("memory.evidence.link", { n: 1000 }), evidenceLabel(999)],
      [t("memory.evidence.linkLabel", { n: 2 }), evidenceAccessibleLabel(1)],
      [t("memory.evidence.label"), DETAIL_EVIDENCE_HEADING],
      [t("memory.detail.guestReadonly"), BROWSER_GUEST_READONLY],
      [t("memory.detail.notCurrent"), BROWSER_NOT_CURRENT],
      [t("memory.detail.openNewer"), BROWSER_OPEN_NEWER],
      [t("memory.detail.itemGone"), BROWSER_OPEN_ITEM_GONE],
      [t("memory.detail.evidenceEmpty"), DETAIL_EVIDENCE_EMPTY],
      [t("memory.detail.evidenceNote"), DETAIL_EVIDENCE_NOTE],
      [t("memory.history.heading"), DETAIL_HISTORY_HEADING],
      [t("memory.history.empty"), DETAIL_HISTORY_EMPTY],
      [t("memory.history.error"), DETAIL_HISTORY_ERROR],
      [t("memory.detail.edit"), EDIT_LABEL],
      [t("memory.detail.field"), EDIT_FIELD_LABEL],
      [t("memory.detail.editNotice"), EDIT_NOTICE],
      [t("memory.detail.saved"), EDIT_SAVED],
      [t("memory.detail.forget"), FORGET_LABEL],
      [t("memory.detail.forgetTitle"), FORGET_TITLE],
      [t("memory.detail.forgetDescription"), FORGET_DESCRIPTION],
      [t("memory.detail.forgetIrreversible"), FORGET_IRREVERSIBLE],
      [t("memory.detail.forgetting"), FORGET_BUSY],
      [t("memory.detail.forgot"), forgottenNotice(1)],
      [t("memory.detail.forgotMany", { count: 1234 }), forgottenNotice(1234)],
      [t("memory.detail.editedBy", { name: "N" }), editedByLine("N", null)],
      [t("memory.detail.editedByAt", { name: t("memory.detail.unknownMember"), at: "A" }), editedByLine(null, "A")],
      [t("memory.detail.draftEmpty"), editDraftProblem(" ", "x") ?? ""],
      [t("memory.detail.draftTooLong", { max: EDIT_MAX_CHARS }), editDraftProblem("x".repeat(EDIT_MAX_CHARS + 1), "y") ?? ""],
      [t("memory.detail.draftUnchanged"), editDraftProblem("x", "x") ?? ""],
      [t("memory.detail.writeForbidden"), ITEM_FORBIDDEN_MESSAGE],
      [t("memory.detail.writeConflict"), ITEM_CONFLICT_MESSAGE],
      [t("memory.detail.editRefused"), ITEM_EDIT_REFUSED_MESSAGE],
      [t("memory.detail.writeFailed"), ITEM_WRITE_FAILED_MESSAGE],
      [t("memory.origin.extracted"), MEMORY_ORIGIN_LABEL.extracted],
      [t("memory.origin.confirmed"), MEMORY_ORIGIN_LABEL.confirmed],
      [t("memory.origin.curated"), MEMORY_ORIGIN_LABEL.curated],
      [t("memory.origin.synthesized"), MEMORY_ORIGIN_LABEL.synthesized],
    ];
    for (const [key, core] of pairs) expect(key).toBe(core);
  });

  it("다른 구역의 키를 다시 쓴 자리도 코어 문장과 같다", () => {
    const write = (status: number) => memoryWriteErrorMessage(new ApiError(status, "x"), "channel");
    const pairs: Array<[string, string]> = [
      [t("memory.browser.absent"), itemReadError(new ApiError(404, "x"), "list").message],
      [t("memory.browser.failed"), itemReadError(new ApiError(500, "x"), "detail").message],
      [t("memory.browser.personal"), BROWSER_PERSONAL_SPACE],
      [t("memory.browser.detail"), DETAIL_LABEL],
      [t("memory.settings.loadError"), MEMORY_SETTINGS_LOAD_ERROR],
      [t("memory.channel.adminOnly"), write(403)],
      [t("memory.settings.invalid"), write(422)],
      [t("memory.settings.unsupported"), write(404)],
      [t("memory.reset.unauthorized"), write(401)],
      [t("memory.settings.saveError"), write(500)],
      [t("common.action.save"), EDIT_SAVE],
      [t("common.action.cancel"), EDIT_CANCEL],
      [t("common.action.cancel"), FORGET_CANCEL],
      ...(Object.keys(MEMORY_KIND_LABEL) as Array<keyof typeof MEMORY_KIND_LABEL>).map(
        (kind): [string, string] => [t(`memory.browser.${kind}`), MEMORY_KIND_LABEL[kind]]
      ),
    ];
    for (const [key, core] of pairs) expect(key).toBe(core);
  });

  it("이력 사건 이름이 코어의 memoryEventLabel과 갈래마다 같다", async () => {
    const ko = await koreanLocale();
    const cases: Array<[string, Record<string, unknown>]> = [
      ...["created", "confirmed", "edited", "merged", "superseded", "retired", "served", "withheld", "reverted", "mystery"].map(
        (action): [string, Record<string, unknown>] => [action, {}]
      ),
      ["merged", { absorbed: "x" }],
      ["superseded", { reason: "contradiction" }],
      ["retired", { reason: "decayed" }],
      ["retired", { reason: "source_deleted" }],
      ["retired", { reason: "source_edited" }],
      ["reverted", { what: "merged" }],
      ["reverted", { what: "superseded" }],
      ["reverted", { what: "decayed" }],
    ];
    expect(ko.service.messageLocale).toBe("ko-KR");
    for (const [action, detail] of cases) {
      expect(t(memoryEventLabelKey(action, detail)), action).toBe(memoryEventLabel(action, detail));
    }
  });

  it("상세 · 이력 시각은 예전 ko-KR 표기와 같다(오전 · 오후)", async () => {
    const ko = await koreanLocale();
    const opts = { month: "long", day: "numeric", hour: "numeric", minute: "2-digit" } as const;
    for (const ms of [Date.UTC(2026, 11, 13, 0, 5), Date.UTC(2026, 11, 13, 6, 30)]) {
      expect(ko.service.formatDate(ms, opts)).toBe(
        new Intl.DateTimeFormat("ko-KR", { ...opts, timeZone: "Asia/Seoul" }).format(ms)
      );
    }
  });

  // #7180: the cleanup-history revert copy moved from core constants in timeline.ts to keys; its Korean
  // is the old constants' text, written out here because the constants are gone.
  it("자동 정리 되돌리기 문구가 예전 코어 상수와 글자째 같다 (#7180)", () => {
    const error = (status: number) => t(revert.revertError(new ApiError(status, "x")).messageKey);
    expect([
      t(revert.HISTORY_CLEANUP_NOTE_KEY),
      t(revert.REVERT_LABEL_KEY),
      t(revert.REVERT_ALREADY_KEY),
      t(revert.REVERT_AUTOMATIC_AT_KEY, { at: "A" }),
      t(revert.REVERT_GUEST_READONLY_KEY),
      t(revert.REVERT_OFFLINE_KEY),
      t(revert.REVERT_CONFIRM_LABEL_KEY),
      t(revert.REVERT_CANCEL_LABEL_KEY),
      t(revert.REVERT_BUSY_KEY),
      t(revert.REVERT_TITLE_KEY),
      t(revert.REVERT_CONSEQUENCE_KEY.merged),
      t(revert.REVERT_CONSEQUENCE_KEY.closed),
      t(revert.REVERT_CONSEQUENCE_KEY.decayed),
      t(revert.revertSuccessKey("merged")),
      t(revert.revertSuccessKey("superseded")),
      t(revert.revertSuccessKey("decayed")),
      error(403),
      error(404),
      error(409),
      error(422),
      error(500),
    ]).toEqual([
      "정리한 기록은 남고, 멤버는 되돌릴 수 있어요.",
      "되돌리기",
      "되돌렸어요",
      "자동 정리 · A",
      "게스트는 정리 이력을 볼 수만 있어요. 되돌리는 건 멤버만 할 수 있어요.",
      "연결이 끊겨 있어서 지금은 되돌릴 수 없어요.",
      "되돌리기",
      "취소",
      "되돌리는 중",
      "이 정리를 되돌릴까요?",
      "합쳐진 기억을 다시 따로 보이게 해요. 이긴 쪽에 옮겨 둔 근거도 원래대로 돌려요. 되돌린 뒤에는 이 둘을 자동으로 다시 합치지 않아요.",
      "닫힌 결정을 다시 지금 유효한 결정으로 열어요. 되돌린 뒤에는 이 둘을 자동으로 다시 정리하지 않아요.",
      "오래 쓰지 않아 내려간 기억을 다시 살려요. 살아난 기억은 14일을 새로 얻고, 그 뒤에도 쓰이지 않으면 다시 정리될 수 있어요.",
      "합치기를 되돌렸어요. 두 기억이 다시 따로 보여요.",
      "닫힌 기간을 되돌렸어요. 이 결정이 다시 지금 유효해요.",
      "내려간 기억을 다시 살렸어요.",
      "게스트는 정리를 되돌릴 수 없어요.",
      "없는 기록이거나 볼 수 없는 기록이에요.",
      "이미 되돌렸거나 그 사이 상태가 바뀌어서 지금은 되돌릴 수 없어요. 지금 상태를 다시 불러왔어요.",
      "이 기록은 되돌릴 수 없는 종류예요.",
      "되돌리지 못했어요. 연결을 확인하고 다시 시도해 주세요.",
    ]);
  });

  it("웹 파일에 글로 박혀 있던 문구와 글자째 같다", () => {
    expect([
      t("memory.channel.title"),
      t("memory.channel.lead", { channel: "결제-개발" }),
      t("memory.channel.exclude"),
      t("memory.channel.excludeHint"),
      t("memory.channel.pause"),
      t("memory.channel.pauseHint"),
      t("memory.missed.title"),
      t("memory.missed.dismiss"),
      t("memory.missed.loading"),
      t("memory.missed.hideOlder"),
      t("memory.missed.showOlder", { count: 1234 }),
      t("memory.evidence.fewer"),
      t("memory.evidence.more", { count: 1234 }),
      t("memory.timeline.group", { channel: t("memory.browser.channel"), subject: "S" }),
      t("memory.timeline.interval", { interval: "I", count: 1234 }),
      t("memory.history.loading"),
      t("memory.detail.gone"),
      t("memory.detail.older"),
      t("memory.detail.chooseKind"),
      t("memory.detail.recorded", { date: "D", count: 1234 }),
      t("memory.browser.history"),
      t("memory.browser.kind"),
      t("memory.proposal.jump"),
      t("memory.receipt.unavailable"),
      t("common.action.retry"),
      t("common.action.close"),
    ]).toEqual([
      "기억 설정",
      "결제-개발 채널의 대화를 요약과 기억에 쓸지 정해요.",
      "이 채널은 요약에서 빼기",
      "켜면 이 채널의 대화는 요약하지 않고 기억에도 쓰지 않아요.",
      "이 채널의 기억 잠시 멈추기",
      "멈춰 두면 새 요약을 만들지 않아요. 저장된 요약은 그대로 남아요.",
      "안 읽은 동안",
      "요약 닫기",
      "요약을 불러오고 있어요",
      "이전 요약 접기",
      "이전 요약 1234개 보기",
      "접기",
      "근거 1234개 더 보기",
      "채널 S",
      "I · 근거 1234개",
      "불러오고 있어요.",
      "이미 잊었거나, 내가 볼 수 없는 기억일 수 있어요.",
      "이전 버전 보기",
      "종류 고르기",
      "D에 기록했어요 · 근거 1234개",
      "지난 버전",
      "종류",
      "원본으로 이동",
      "참고한 기억을 이 목록에서 열 수 없어요.",
      "다시 시도",
      "닫기",
    ]);
  });
});

// #7193: the timeline copy moved from core constants to keys; its Korean is the old constants' text.
describe("결정 타임라인 사전의 한국어 값 (#7193)", () => {
  const ref = (r: MessageRef) => t(r.key, r.values as never);
  it("예전 코어 상수 · 함수와 글자째 같다", () => {
    const pairs: Array<[string, string]> = [
      [t(timeline.TIMELINE_LABEL_KEY), "결정 타임라인"],
      [t(timeline.TIMELINE_LEAD_KEY), "채널의 결정이 시간에 따라 어떻게 바뀌었는지 보여 줘요. 카드를 누르면 근거와 이력이 열려요."],
      [t(timeline.CLEANUP_NOTE_KEY), "겹치거나 오래 쓰지 않은 기억은 밤사이 자동으로 정리해요. 정리한 기록은 남고, 멤버는 되돌릴 수 있어요. 이미 되돌렸거나 그 사이 상태가 바뀐 정리는 되돌릴 수 없어요."],
      [t(timeline.TIMELINE_EMPTY_HEADLINE_KEY), "아직 결정 기억이 없어요."],
      [t(timeline.TIMELINE_EMPTY_DETAIL_KEY), "채널에서 결정이 기억으로 남으면 바뀐 순서대로 여기에 쌓여요."],
      [t(timeline.TIMELINE_LOAD_ERROR_KEY), "결정 타임라인을 불러오지 못했어요."],
      [t(timeline.TIMELINE_LINKS_CAPPED_KEY), "결정이 많아서 일부는 바뀐 결정 링크를 그리지 않았어요."],
      [t(timeline.TIMELINE_LINKS_ERROR_KEY), "일부 결정의 변경 기록을 불러오지 못했어요."],
      [t(timeline.TIMELINE_LOAD_MORE_KEY), "결정 더 불러오기"],
      [t(timeline.TIMELINE_LOAD_MORE_NOTE_KEY), "지금까지 불러온 결정만 그렸어요."],
      [t(timeline.TIMELINE_NO_SUBJECT_KEY), "주제 없음"],
      [t(timeline.TIMELINE_ORDER_NOTE_KEY), "오래된 결정이 위, 최근 결정이 아래예요."],
      [t(timeline.decisionStateLabelKey("current")), "지금 유효해요"],
      [t(timeline.decisionStateLabelKey("closed")), "기간이 닫혔어요"],
      [t(timeline.decisionStateLabelKey("merged")), "다른 기억에 합쳐졌어요"],
      [t(timeline.decisionStateLabelKey("decayed")), "오래 쓰지 않아 내려갔어요"],
      [ref(timeline.decisionIntervalRef("closed", "A", "B")), "A ~ B"],
      [ref(timeline.decisionIntervalRef("current", "A", null)), "A부터 지금까지"],
      [ref(timeline.decisionIntervalRef("decayed", "A", null)), "A부터"],
      [ref(timeline.decisionIntervalRef("closed", "A", null)), "A부터"],
      [ref(timeline.replacedByRef(null)), "다른 결정으로 바뀌었어요"],
      [ref(timeline.replacedByRef("D")), "다른 결정으로 바뀌었어요 (D)"],
      [t(timeline.OPEN_REPLACEMENT_KEY), "바뀐 결정 보기"],
      [t(timeline.OPEN_REPLACED_KEY), "이 결정이 바꾼 이전 결정 보기"],
      [ref(timeline.replacesRef(1)), "이전 결정 1개를 바꿨어요"],
      [ref(timeline.replacesRef(1234)), "이전 결정 1234개를 바꿨어요"],
      [t(timeline.MERGED_INTO_LINE_KEY), "비슷한 기억에 합쳐졌어요"],
      [t(timeline.OPEN_MERGE_WINNER_KEY), "합쳐진 기억 보기"],
    ];
    expect(pairs.map(([actual]) => actual)).toEqual(pairs.map(([, expected]) => expected));
  });
});
