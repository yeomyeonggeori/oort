import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Button } from "@/design/ui/button";
import { ButtonRow } from "@/design/ui/button-row";

const order = (node: React.ReactElement) => [...renderToStaticMarkup(node).matchAll(/>([^<>]+)</g)].map((m) => m[1]);

describe("ButtonRow — 주 단추는 오른쪽 끝 (ADR-0189 증보 9)", () => {
  it("조용한 → 보조 → 주 차례로 세우고, 단추가 아닌 것은 제자리에 둔다", () => {
    expect(
      order(
        <ButtonRow>
          <b>물음</b>
          <Button>저장</Button>
          <Button variant="secondary">고치기</Button>
          <Button variant="ghost">취소</Button>
          <i>힌트</i>
        </ButtonRow>
      )
    ).toEqual(["물음", "취소", "고치기", "저장", "힌트"]);
  });

  it("조각과 없는 자식을 지나도 같고, 같은 종류는 적은 차례 그대로다", () => {
    expect(
      order(
        <ButtonRow as="span">
          <>
            <Button variant="destructive">지우기</Button>
            {false}
            <Button variant="secondary">하나</Button>
          </>
          <Button variant="secondary">둘</Button>
        </ButtonRow>
      )
    ).toEqual(["하나", "둘", "지우기"]);
  });
});
