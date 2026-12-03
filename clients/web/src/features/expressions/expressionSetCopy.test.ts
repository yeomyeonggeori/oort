import { describe, expect, it } from "vitest";
import enCatalog from "../../../../../packages/momo-core/src/i18n/catalogs/en-US/expressions.json";
import koCatalog from "../../../../../packages/momo-core/src/i18n/catalogs/ko-KR/expressions.json";

const KO = koCatalog as Record<string, string>;
const EN = enCatalog as Record<string, string>;

// Wording from the former core table, including the lines used outside the two cards.
const SET_COPY = [
  ["expressions.set.question", "이 세트를 팀 보관함에 등록할까요?", "Save this set to the team library?"],
  ["expressions.set.rights", "저장해도 되는 그림인지 확인해 주세요. 고른 그림만 등록돼요.", "Make sure you are allowed to keep these pictures. Only the ones you pick are saved."],
  ["expressions.set.summaryReady", "그림 {count, number}개", "{count, plural, one {# picture} other {# pictures}}"],
  ["expressions.set.summaryGray", "만들지 못한 장면 {count, number}개", "{count, plural, one {# scene not made} other {# scenes not made}}"],
  ["expressions.set.grayRefused", "이 장면은 그림 모델이 만들 수 없다고 했어요", "The picture model said it cannot make this scene."],
  ["expressions.set.grayFailed", "이 장면은 그림을 만들지 못했어요", "This scene could not be made."],
  ["expressions.set.grayNotMade", "시간이 모자라서 이 장면은 만들지 못했어요", "There was not enough time to make this scene."],
  ["expressions.set.grayBaseMissing", "바탕이 되는 그림이 없어서 움직임을 입히지 못했어요", "There is no base picture to add motion to."],
  ["expressions.set.skipNameTaken", "이름이 이미 있어서 건너뛰었어요", "Skipped: the name is already taken."],
  ["expressions.set.skipQuota", "보관함이 가득 차서 건너뛰었어요", "Skipped: the library is full."],
  ["expressions.plan.notice", "첨부한 그림이 Hermes의 그림 모델로 전송돼요", "Attached pictures are sent to Hermes's picture model."],
  ["expressions.plan.references", "보낼 참조 그림 {count, number}장", "{count, plural, one {# reference picture to send} other {# reference pictures to send}}"],
  ["expressions.plan.pictures", "만들 그림 {count, number}장", "{count, plural, one {# picture to make} other {# pictures to make}}"],
  ["expressions.plan.confirm", "이대로 만들기", "Make it"],
  ["expressions.plan.revise", "장면 고치기", "Edit scenes"],
  ["expressions.plan.cancel", "취소", "Cancel"],
  ["expressions.plan.declare", "사람 얼굴이 있는 그림은 보내지 마세요. 이 그림들에는 사람 얼굴이 없어요.", "Do not send pictures that show a person's face. These pictures show none."],
  ["expressions.plan.kept", "Hermes는 보낸 그림과 결과를 자기 기록에 남길 수 있어요", "Hermes may keep what it receives and makes in its own records."],
  ["expressions.set.referenceCount", "참고한 그림 {count, number}장", "{count, plural, one {# reference picture} other {# reference pictures}}"],
  ["expressions.set.referenceTooMany", "그림은 {max}장까지 보낼 수 있어요", "Up to {max} pictures can be sent."],
  ["expressions.set.referenceDuplicate", "같은 그림이 두 번 들어 있어요", "The same picture is attached twice."],
  ["expressions.set.referenceFormat", "PNG·JPEG·WebP 그림만 보낼 수 있어요", "Only PNG, JPEG and WebP pictures can be sent."],
  ["expressions.set.referenceInputBytes", "그림 한 장은 {mb}MB까지 보낼 수 있어요", "A picture can be up to {mb} MB."],
  ["expressions.set.referenceInputPixels", "그림이 너무 커서 보내지 못했어요", "The picture is too large to send."],
  ["expressions.set.referencePreparedBytes", "그림을 줄여도 너무 커서 보내지 못했어요", "The picture is still too large after shrinking."],
  ["expressions.set.referenceBundleBytes", "그림을 모두 합치면 너무 커서 보내지 못했어요", "The pictures together are too large to send."],
  ["expressions.set.resultSaved", "{count, number}개를 팀 보관함에 저장했어요", "{count, plural, one {# picture} other {# pictures}} saved to the team library"],
  ["expressions.set.resultSavedSkipped", "{saved, number}개를 저장하고 {skipped, number}개는 건너뛰었어요", "{saved, number} saved, {skipped, number} skipped"],
] as const;

describe("the shared dictionary keeps the set sentences word for word", () => {
  it.each(SET_COPY)("keeps both languages for %s", (key, ko, en) => {
    expect(KO[key]).toBe(ko);
    expect(EN[key]).toBe(en);
  });

  it("holds the same keys in both languages for everything the two cards add", () => {
    const own = (catalog: Record<string, string>) => Object.keys(catalog).filter((key) => key.startsWith("expressions.set.") || key.startsWith("expressions.plan.")).sort();
    expect(own(KO)).toEqual(own(EN));
    expect(own(KO).length).toBeGreaterThanOrEqual(50);
  });

  it("never tells the person to retry, upload or reword a scene the model refused (L7)", () => {
    for (const key of ["grayRefused", "grayFailed", "grayNotMade", "grayBaseMissing"]) {
      for (const catalog of [KO, EN]) {
        const line = catalog[`expressions.set.${key}`];
        expect(line, key).toBeTruthy();
        expect(line, key).not.toMatch(/다시|올려|올리|시도|바꿔|다르게|retry|try again|upload|reword|rephrase/i);
      }
    }
  });
});
