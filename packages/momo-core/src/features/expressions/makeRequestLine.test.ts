import { beforeAll, describe, expect, it } from "vitest";
import { createLocaleService, loadMessageCatalog, resolveLocaleContext, type LocaleService } from "../../i18n";
import { buildMakeRequest, withMakeNote } from "./make";
import { makeRequestLine } from "./makeRequestLine";

let format: LocaleService["formatMessage"];
beforeAll(async () => {
  const context = resolveLocaleContext("ko-KR", { languages: ["ko-KR"], timeZone: "Asia/Seoul" });
  format = createLocaleService({ ...context, catalog: await loadMessageCatalog("ko-KR") }).formatMessage;
});
const line = (body: string, props: Record<string, unknown> | undefined = { expressionMake: true }) => makeRequestLine(format, { body, props });
const request = buildMakeRequest({ photo: false, name: "야근", tags: ["야근", "야근해"], presets: ["bounce"], size: 240 });

describe("말만으로 부탁한 글의 한 줄", () => {
  it("이름만 말하고, 사람이 덧붙인 한마디는 그대로 보인다. 움직임 · 크기 · 꼬리표는 보이지 않는다", () => {
    expect(line(request)).toBe("‘야근’ 이모티콘을 만들어 주세요");
    expect(line(withMakeNote(request, "커피도 있게"))).toBe("‘야근’ 이모티콘을 만들어 주세요\n커피도 있게");
    expect(line(buildMakeRequest({ photo: false, presets: [], still: true, note: "웃는 고양이" }))).toBe("이모티콘을 만들어 주세요\n웃는 고양이");
    // 이미 보낸 옛 글(2026-12-22 실제 글).
    expect(line("움직이는 팀 이모티콘을 만들어 주세요.\n- 움직임: 통통(bounce)\n- 크기: 360\n- 이름(그대로 써 주세요): 배고파\n- 꼬리표(그대로 써 주세요): 배고파, 배고파요, 배고프다, 배고프네, 꼬르륵")).toBe("‘배고파’ 이모티콘을 만들어 주세요");
  });
  it("서버의 표시가 없거나, 사진이 든 부탁이거나, 사람이 고친 글이면 줄이지 않는다", () => {
    for (const props of [undefined, {}, { expressionMake: "true" }]) expect(makeRequestLine(format, { body: request, props })).toBeNull();
    for (const body of ["", "그냥 한 말", `${request}\n그리고 이것도요`, `${request}\n- 이름(그대로 써 주세요): 하나 더`, buildMakeRequest({ photo: true, presets: ["bounce"] })]) expect(line(body), body).toBeNull();
  });
});
