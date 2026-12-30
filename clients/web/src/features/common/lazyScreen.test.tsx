// @vitest-environment jsdom
import { act, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lazyDialog } from "./lazyDialog";
import { lazyScreen } from "./lazyScreen";
import { OPENING_MARK_AFTER_MS } from "@/lib/openingMark";

let root: Root;
let host: HTMLDivElement;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function Search({ label }: { label: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return <input ref={ref} aria-label={label} data-testid="search" />;
}

describe("lazyScreen (#8029)", () => {
  it("받는 동안 뼈대가 서고, 받은 화면이 스스로 잡는 초점이 그대로 선다", async () => {
    const Screen = lazyScreen(async () => Search);
    act(() => root.render(<Screen label="찾기" />));
    expect(q("screen-loading")).not.toBeNull();
    await settle();
    expect(q("screen-loading")).toBeNull();
    expect(document.activeElement).toBe(q("search"));
  });

  it("미리 받아 둔 화면은 뼈대 없이 같은 그리기에서 선다", async () => {
    const Screen = lazyScreen(async () => Search);
    await Screen.preload();
    act(() => root.render(<Screen label="찾기" />));
    expect(q("search")).not.toBeNull();
  });

  it("못 받으면 알리고 그 자리로 초점을 옮기며, 다시 시도하면 단추를 잃지 않고 화면이 선다", async () => {
    let finish!: () => void;
    const load = vi.fn<() => Promise<typeof Search>>()
      .mockRejectedValueOnce(new TypeError("refused"))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(Search); }));
    const Screen = lazyScreen(load);
    act(() => root.render(<Screen label="찾기" />));
    await settle();
    const failed = q("load-failed")!;
    expect(failed.getAttribute("role")).toBe("alert");
    expect(document.activeElement).toBe(failed);
    const retry = failed.querySelector("button")!;
    retry.focus();
    act(() => retry.click());
    expect(retry.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(retry);
    finish();
    await settle();
    expect(q("load-failed")).toBeNull();
    expect(q("search")).not.toBeNull();
  });

  it("자기 상자가 있는 화면은 뼈대와 실패도 그 상자에 세운다", async () => {
    const close = vi.fn();
    const Pane = lazyScreen<{ onClose: () => void }>(() => Promise.reject(new TypeError("refused")), {
      frame: (content, { onClose }) => <aside data-testid="pane"><button type="button" onClick={onClose}>x</button>{content}</aside>,
    });
    act(() => root.render(<Pane onClose={close} />));
    expect(q("pane")!.contains(q("screen-loading"))).toBe(true);
    await settle();
    expect(q("pane")!.contains(q("load-failed"))).toBe(true);
    q("pane")!.querySelector("button")!.click();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("lazyDialog (#8029)", () => {
  type Props = { open: boolean; onOpenChange: (open: boolean) => void };
  const options = { isOpen: (props: Props) => props.open, close: (props: Props) => props.onOpenChange(false) };
  function Host({ Dialog }: { Dialog: React.ComponentType<Props> }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" data-testid="opener" onClick={() => setOpen(true)}>열기</button>
        <Dialog open={open} onOpenChange={setOpen} />
      </>
    );
  }

  it("열기 전에는 받지 않고, 받는 동안 초점은 연 단추에 남는다", async () => {
    const load = vi.fn(async () => ({ open }: Props) => (open ? <p data-testid="body">창</p> : null));
    const Lazy = lazyDialog(load, options);
    act(() => root.render(<Host Dialog={Lazy} />));
    expect(load).not.toHaveBeenCalled();
    q("opener")!.focus();
    act(() => q("opener")!.click());
    expect(q("body")).toBeNull();
    expect(document.activeElement).toBe(q("opener"));
    await settle();
    expect(q("body")).not.toBeNull();
  });

  it("받는 것이 늦으면 누른 단추가 바쁘다고 말하고, 오면 걷힌다. 마우스로 누른 단추도 같다", async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const Lazy = lazyDialog<Props>(
        () => new Promise((resolve) => { finish = () => resolve(({ open }) => (open ? <p data-testid="body">창</p> : null)); }),
        options
      );
      act(() => root.render(<Host Dialog={Lazy} />));
      const opener = q("opener")!;
      // WebKit은 마우스로 누른 단추에 초점을 주지 않는다: 초점 없이 누른 자리로 찾는다.
      opener.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      act(() => opener.click());
      expect(document.activeElement).toBe(document.body);
      act(() => vi.advanceTimersByTime(OPENING_MARK_AFTER_MS - 1));
      expect(opener.hasAttribute("aria-busy")).toBe(false);
      act(() => vi.advanceTimersByTime(1));
      expect(opener.getAttribute("aria-busy")).toBe("true");
      expect(opener.hasAttribute("data-opening")).toBe(true);
      finish();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(q("body")).not.toBeNull();
      expect(opener.hasAttribute("aria-busy")).toBe(false);
      expect(opener.hasAttribute("data-opening")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("메뉴의 줄로 열었으면 닫히는 줄이 아니라 그 메뉴를 연 단추가 바쁘다고 말한다", () => {
    vi.useFakeTimers();
    try {
      const Lazy = lazyDialog<Props>(() => new Promise(() => {}), options);
      const draw = (open: boolean) =>
        act(() =>
          root.render(
            <>
              <button type="button" id="menu-opener" data-testid="menu-opener">⋯</button>
              <div role="menu" aria-labelledby="menu-opener"><div role="menuitem" data-testid="item" tabIndex={-1} /></div>
              <Lazy open={open} onOpenChange={() => {}} />
            </>
          )
        );
      draw(true);
      q("item")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      act(() => vi.advanceTimersByTime(OPENING_MARK_AFTER_MS));
      expect(q("menu-opener")!.hasAttribute("data-opening")).toBe(true);
      expect(q("item")!.hasAttribute("data-opening")).toBe(false);
      draw(false);
      expect(q("menu-opener")!.hasAttribute("data-opening")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("받아 둔 창은 누른 그 그리기에서 서고 단추에 표지가 서지 않는다", async () => {
    const Lazy = lazyDialog<Props>(async () => ({ open }) => (open ? <p data-testid="body">창</p> : null), options);
    await Lazy.preload();
    act(() => root.render(<Host Dialog={Lazy} />));
    act(() => q("opener")!.click());
    expect(q("body")).not.toBeNull();
    expect(q("opener")!.hasAttribute("aria-busy")).toBe(false);
  });

  it("못 받으면 작은 창으로 알리고, 닫으면 초점이 연 단추로 돌아간다", async () => {
    const Lazy = lazyDialog<Props>(() => Promise.reject(new TypeError("refused")), options);
    act(() => root.render(<Host Dialog={Lazy} />));
    q("opener")!.focus();
    act(() => q("opener")!.click());
    await settle();
    const dialog = q("dialog-load-failed")!;
    expect(dialog.textContent).toContain("Couldn't load this screen");
    act(() => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Close")!.click());
    await settle();
    expect(q("dialog-load-failed")).toBeNull();
    expect(document.activeElement).toBe(q("opener"));
  });
});
