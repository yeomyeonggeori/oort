// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { lastTextLineRect } from "./useSendMarkPlacement";

// =============================================================================
// 글의 끝을 재는 자(#6852). 배치가 없는 jsdom이라 조각 · 상자를 꾸며 넣고, 「어느 노드를 끝으로 고르나」만 잰다(자리 px는 브라우저 시험).
// =============================================================================

const rect = (left: number, right: number) =>
  ({ left, right, top: 0, bottom: 22, width: right - left, height: 22, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function body(html: string): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML = html;
  document.body.append(el);
  return el;
}

describe("글의 끝", () => {
  it("글이 줄 안의 그림으로 끝나면 그림의 상자가 끝이다(글자 위에 표시가 겹치지 않게)", () => {
    const el = body('<p>회의록 올렸어요 <img alt="party" src="data:,"></p>');
    el.querySelector("img")!.getBoundingClientRect = () => rect(104, 124);
    expect(lastTextLineRect(el)?.right).toBe(124);
  });

  it("글자로 끝나면 마지막 글자 조각이고, 단추 · 숨긴 노드의 글자는 세지 않는다", () => {
    const el = body('<p>첫 줄</p><p>끝 글</p><button>더 보기</button><span hidden>숨김</span>');
    (Range.prototype as unknown as { getClientRects: () => DOMRectList }).getClientRects = function (this: Range) {
      const text = this.startContainer.textContent ?? "";
      return [text === "끝 글" ? rect(0, 40) : rect(0, 999)] as unknown as DOMRectList;
    };
    try {
      expect(lastTextLineRect(el)?.right).toBe(40);
    } finally {
      delete (Range.prototype as unknown as { getClientRects?: unknown }).getClientRects;
    }
  });

  it("코드 블록으로 끝나거나 글이 없으면 잴 끝이 없다(글 아래)", () => {
    expect(lastTextLineRect(body("<p>앞</p><pre><code>x = 1</code></pre>"))).toBeNull();
    expect(lastTextLineRect(body("<p>  </p>"))).toBeNull();
  });
});
