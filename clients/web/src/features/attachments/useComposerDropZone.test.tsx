// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useComposerDropZone } from "./useComposerDropZone";

afterEach(cleanup);

function clipboard({
  files = [],
  itemFiles = files,
  plain = "",
  types = [],
}: {
  files?: File[];
  itemFiles?: Array<File | null>;
  plain?: string;
  types?: string[];
}): DataTransfer {
  return {
    files,
    items: itemFiles.map((file) => ({
      kind: "file",
      type: file?.type ?? "",
      getAsFile: () => file,
    })),
    types,
    getData: (type: string) => (type === "text/plain" ? plain : ""),
  } as unknown as DataTransfer;
}

function Harness({
  enabled = true,
  onFiles,
  onRefused,
}: {
  enabled?: boolean;
  onFiles: (files: File[]) => void;
  onRefused: () => void;
}) {
  const drop = useComposerDropZone(onFiles, enabled, onRefused);
  return <textarea aria-label="메시지" onPaste={drop.onPaste} />;
}

function mount(enabled = true) {
  const onFiles = vi.fn();
  const onRefused = vi.fn();
  render(<Harness enabled={enabled} onFiles={onFiles} onRefused={onRefused} />);
  return { field: screen.getByRole("textbox", { name: "메시지" }), onFiles, onRefused };
}

describe("컴포저 붙여넣기 판단", () => {
  it("그림 + HTML은 실글자가 아니므로 items의 그림을 첨부한다", () => {
    const image = new File(["png"], "copied.png", { type: "image/png" });
    const { field, onFiles } = mount();

    const allowedDefault = fireEvent.paste(field, {
      clipboardData: clipboard({
        files: [image],
        plain: "",
        types: ["Files", "text/html"],
      }),
    });

    expect(allowedDefault).toBe(false);
    expect(onFiles).toHaveBeenCalledWith([image]);
  });

  it("글만 붙여넣기는 가로채지 않는다", () => {
    const { field, onFiles } = mount();
    const allowedDefault = fireEvent.paste(field, {
      clipboardData: clipboard({ plain: "회의 메모", types: ["text/plain"] }),
    });

    expect(allowedDefault).toBe(true);
    expect(onFiles).not.toHaveBeenCalled();
  });

  it("그림만 붙여넣으면 첨부한다", () => {
    const image = new File(["png"], "screen.png", { type: "image/png" });
    const { field, onFiles } = mount();
    fireEvent.paste(field, {
      clipboardData: clipboard({ files: [image], types: ["Files"] }),
    });

    expect(onFiles).toHaveBeenCalledWith([image]);
  });

  it("파일 여러 개는 items에서 얻은 순서대로 모두 첨부한다", () => {
    const first = new File(["a"], "a.png", { type: "image/png" });
    const second = new File(["b"], "b.pdf", { type: "application/pdf" });
    const fallback = new File(["fallback"], "fallback.bin");
    const { field, onFiles } = mount();
    fireEvent.paste(field, {
      clipboardData: clipboard({
        files: [fallback],
        itemFiles: [first, second],
        types: ["Files"],
      }),
    });

    expect(onFiles).toHaveBeenCalledWith([first, second]);
  });

  it("items가 파일을 못 내주면 files로 물러난다", () => {
    const image = new File(["png"], "fallback.png", { type: "image/png" });
    const { field, onFiles } = mount();
    fireEvent.paste(field, {
      clipboardData: clipboard({ files: [image], itemFiles: [null], types: ["Files"] }),
    });

    expect(onFiles).toHaveBeenCalledWith([image]);
  });

  it("표·문서처럼 실글자와 그림이 함께 오면 글을 우선한다", () => {
    const rendition = new File(["png"], "table.png", { type: "image/png" });
    const { field, onFiles } = mount();
    const allowedDefault = fireEvent.paste(field, {
      clipboardData: clipboard({
        files: [rendition],
        plain: "이름\t상태\n빌드\t완료",
        types: ["Files", "text/plain", "text/html"],
      }),
    });

    expect(allowedDefault).toBe(true);
    expect(onFiles).not.toHaveBeenCalled();
  });

  it("그림만 복사해 글이 객체 대체 문자와 공백뿐이면 그림을 첨부한다", () => {
    const image = new File(["png"], "object.png", { type: "image/png" });
    const { field, onFiles } = mount();
    const allowedDefault = fireEvent.paste(field, {
      clipboardData: clipboard({
        files: [image],
        plain: "\uFFFC \n",
        types: ["Files", "text/plain", "text/html"],
      }),
    });

    expect(allowedDefault).toBe(false);
    expect(onFiles).toHaveBeenCalledWith([image]);
  });

  it("첨부가 꺼진 때의 그림은 기본 붙여넣기를 막고 거절 까닭을 알린다", () => {
    const image = new File(["png"], "offline.png", { type: "image/png" });
    const { field, onFiles, onRefused } = mount(false);
    const allowedDefault = fireEvent.paste(field, {
      clipboardData: clipboard({ files: [image], types: ["Files", "text/html"] }),
    });

    expect(allowedDefault).toBe(false);
    expect(onFiles).not.toHaveBeenCalled();
    expect(onRefused).toHaveBeenCalledOnce();
  });
});
