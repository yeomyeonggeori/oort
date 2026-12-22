// @vitest-environment jsdom

import { createElement, type ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FindHighlightContext, type FindHighlight } from "@/features/search/findHighlight";
import { MessageBody } from "./MessageBody";

afterEach(cleanup);

const draw = (body: string, find: FindHighlight | null, node?: ReactNode) =>
  render(
    createElement(FindHighlightContext.Provider, { value: find }, node ?? createElement(MessageBody, { body, foldKey: "M1" }))
  );
const marks = (el: HTMLElement) => [...el.querySelectorAll("mark")].map((mark) => mark.textContent);

describe("찾은 말의 강조 (#6676)", () => {
  it("서식 · 코드 · 링크 안의 말까지 대소문자 없이 칠하고, 글은 그대로다", () => {
    const body = "Deploy **deploy 순서** `deploy.sh` [deploy 문서](https://example.com) 👍deploy";
    const plain = draw(body, null).container;
    expect(marks(plain)).toEqual([]);
    const found = draw(body, { query: "deploy", activeMessageId: null }).container;
    expect(marks(found)).toEqual(["Deploy", "deploy", "deploy", "deploy", "deploy"]);
    expect(found.textContent).toBe(plain.textContent);
  });

  it("접힌 글에 서면 접힌 곳의 말까지 펴서 보인다", () => {
    const body = [...Array.from({ length: 80 }, (_, line) => `기록 ${line}`), "맨 끝의 배포"].join("\n");
    expect(marks(draw(body, { query: "배포", activeMessageId: null }).container)).toEqual([]);
    expect(marks(draw(body, { query: "배포", activeMessageId: "m1" }).container)).toEqual(["배포"]);
  });
});
