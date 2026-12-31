// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ASSISTANT_CELL,
  ASSISTANT_COLUMNS,
  ASSISTANT_LATE_MS,
  ASSISTANT_SHEETS,
  assistantLapMs,
  assistantRows,
  type AssistantBrand,
  type AssistantMood,
} from "@momo/core/features/agents/assistantMotion";
import { AssistantMotion, assistantMoves } from "./AssistantMotion";

/**
 * 비서들의 움직임 (#8092): 모습이 바뀔 때 빈 칸이 없는가, `done` 이 꼭 한 번 끝나는가, 그림이 없거나 움직임을 줄였을 때도 화면이 멈추지 않는가,
 * 멈추고 치우는가. 그림 파일은 표와 크기가 맞고 폰의 것과 같은가.
 */

interface Turning { target: Element; timing: KeyframeAnimationOptions; onfinish: (() => void) | null; state: "running" | "paused" | "cancelled" }
let turnings: Turning[] = [];
let decodes: { src: string; done: () => void; lost: () => void }[] = [];
let see: (on: boolean) => void = () => {};
let reduced = false;

beforeAll(() => import("./AssistantMotionPlayer"));
beforeEach(() => {
  vi.useFakeTimers();
  [turnings, decodes, reduced] = [[], [], false];
  vi.stubGlobal("matchMedia", () => ({ matches: reduced, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("IntersectionObserver", class {
    constructor(tell: (entries: { isIntersecting: boolean }[]) => void) {
      see = (on) => tell([{ isIntersecting: on }]);
    }
    observe() {}
    disconnect() {}
  });
  Object.assign(Element.prototype, {
    animate(this: Element, _frames: Keyframe[], timing: KeyframeAnimationOptions) {
      const each: Turning & Record<string, unknown> = { target: this, timing, onfinish: null, state: "running", finished: new Promise(() => {}) };
      each.pause = () => (each.state = "paused");
      each.play = () => (each.state = "running");
      each.cancel = () => (each.state = "cancelled");
      turnings.push(each);
      return each;
    },
  });
  Object.assign(HTMLImageElement.prototype, {
    decode(this: HTMLImageElement) {
      return new Promise<void>((done, lost) => decodes.push({ src: this.src, done, lost }));
    },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
  Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
});

const motion = (mood: AssistantMood, onDone?: () => void, brand: "claude" | AssistantBrand = "dots") => (
  <AssistantMotion brand={brand} mood={mood} size={48} fallback={<i data-testid="face" />} onDone={onDone} />
);
/** 재생기가 온다. */
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const answer = (mood: AssistantMood, how: "done" | "lost" = "done") =>
  act(async () => decodes.filter(({ src }) => src.includes(`-${mood}`)).forEach((each) => each[how]()));
const shown = () => [...document.querySelectorAll<HTMLElement>('[data-assistant-sheet][data-shown="true"]')].map((each) => each.dataset.assistantSheet);
const running = () => turnings.filter(({ state }) => state === "running");
const face = () => screen.queryByTestId("face") !== null;

describe("비서의 움직임", () => {
  it("움직임이 있는 비서만이다", () => {
    expect((["muse", "dots", "grokbot", "pickle", "hermes", "claude", null] as const).map(assistantMoves)).toEqual([true, true, true, true, true, false, false]);
  });

  it("그림이 풀리기 전에는 원래 얼굴이고, 풀리면 되풀이한다. 상자의 크기는 그대로다", async () => {
    render(motion("calling"));
    const box = screen.getByTestId("assistant-motion");
    expect([box.style.inlineSize, box.style.blockSize]).toEqual(["48px", "48px"]);
    await settle();
    expect([face(), shown()]).toEqual([true, []]);
    await answer("calling");
    expect([face(), shown()]).toEqual([false, ["calling"]]);
    expect(running().map(({ timing }) => [timing.duration, timing.iterations])).toEqual([[assistantLapMs(ASSISTANT_SHEETS.dots.calling), Infinity]]);
  });

  it("모습이 바뀌면 다음 그림이 풀릴 때까지 하던 것을 하고, 그 뒤에 하나만 돈다", async () => {
    const { rerender } = render(motion("calling"));
    await settle();
    await answer("calling");
    rerender(motion("working"));
    expect([shown(), running().length, face()]).toEqual([["calling"], 1, false]);
    await answer("working");
    expect([shown(), running().length]).toEqual([["working"], 1]);
    expect(document.querySelectorAll("[data-assistant-sheet]")).toHaveLength(1);
  });

  it("빠르게 바뀌면 늦게 풀린 옛 모습이 서지 않는다", async () => {
    const { rerender } = render(motion("calling"));
    await settle();
    await answer("calling");
    rerender(motion("working"));
    rerender(motion("making"));
    await answer("working");
    expect(shown()).toEqual(["calling"]);
    await answer("making");
    expect(shown()).toEqual(["making"]);
  });

  it("답함은 한 번 돌고 끝나면 한 번 알린다. 다시 답하면 다시 알린다", async () => {
    const onDone = vi.fn();
    const { rerender } = render(motion("done", onDone));
    await settle();
    await answer("done");
    expect(running()[0]?.timing.iterations).toBe(1);
    await pass(10_000);
    expect(onDone).not.toHaveBeenCalled();
    act(() => running()[0]?.onfinish?.());
    await pass(10_000);
    expect(onDone).toHaveBeenCalledTimes(1);
    rerender(motion("working", onDone));
    await answer("working");
    rerender(motion("done", onDone));
    await answer("done");
    act(() => running()[0]?.onfinish?.());
    expect(onDone).toHaveBeenCalledTimes(2);
  });

  it("답함에서 다른 모습으로 넘어가는 사이에 옛 답함이 끝나도 알리지 않는다", async () => {
    const onDone = vi.fn();
    const { rerender } = render(motion("done", onDone));
    await settle();
    await answer("done");
    rerender(motion("working", onDone));
    act(() => running()[0]?.onfinish?.());
    await pass(10_000);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("사이의 그림이 오지 않은 채 다시 답해도 처음부터 돌고 다시 알린다", async () => {
    const onDone = vi.fn();
    const { rerender } = render(motion("done", onDone));
    await settle();
    await answer("done");
    act(() => running()[0]?.onfinish?.());
    rerender(motion("working", onDone));
    rerender(motion("done", onDone));
    expect([turnings.length, running().length]).toEqual([2, 1]);
    act(() => running()[0]?.onfinish?.());
    expect(onDone).toHaveBeenCalledTimes(2);
  });

  it("답함의 그림이 늦으면 오래 기다리지 않고, 뒤늦게 와서 돌아도 두 번 알리지 않는다", async () => {
    const onDone = vi.fn();
    render(motion("done", onDone));
    await settle();
    await pass(ASSISTANT_LATE_MS - 1);
    expect(onDone).not.toHaveBeenCalled();
    await pass(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    await answer("done");
    act(() => running()[0]?.onfinish?.());
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("그림을 못 받으면 원래 얼굴이 서고 답함도 끝난다. 다음 모습은 다시 받는다", async () => {
    const onDone = vi.fn();
    const { rerender } = render(motion("done", onDone));
    await settle();
    await answer("done", "lost");
    expect([face(), shown()]).toEqual([true, []]);
    await pass(assistantLapMs(ASSISTANT_SHEETS.dots.done));
    expect(onDone).toHaveBeenCalledTimes(1);
    rerender(motion("working", onDone));
    await answer("working");
    expect([face(), shown()]).toEqual([false, ["working"]]);
  });

  it("하던 모습이 있어도 다음 그림을 못 받으면 옛 모습을 계속하지 않고 원래 얼굴이 선다", async () => {
    const { rerender } = render(motion("calling"));
    await settle();
    await answer("calling");
    rerender(motion("working"));
    await answer("working", "lost");
    expect([face(), shown(), running().length]).toEqual([true, [], 0]);
  });

  it("움직임 줄이기면 첫 칸이 멈춘 채 서 있고, 답함은 한 바퀴만큼 뒤에 끝난다", async () => {
    reduced = true;
    const onDone = vi.fn();
    render(motion("done", onDone));
    await settle();
    await answer("done");
    expect([shown(), turnings.length, face()]).toEqual([["done"], 0, false]);
    await pass(assistantLapMs(ASSISTANT_SHEETS.dots.done) - 1);
    expect(onDone).not.toHaveBeenCalled();
    await pass(1);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("움직임이 없는 비서도 답함이 끝난다", async () => {
    const onDone = vi.fn();
    render(motion("done", onDone, "claude"));
    await pass(ASSISTANT_LATE_MS);
    expect([face(), onDone.mock.calls.length, decodes.length]).toEqual([true, 1, 0]);
  });

  it("화면 밖에서는 멈추고 돌아오면 잇는다", async () => {
    render(motion("working"));
    await settle();
    await answer("working");
    act(() => see(false));
    expect(turnings.map(({ state }) => state)).toEqual(["paused"]);
    act(() => see(true));
    expect(turnings.map(({ state }) => state)).toEqual(["running"]);
  });

  it("여러 번 바뀌고 내려가면 타이머도 도는 것도 남지 않는다", async () => {
    const onDone = vi.fn();
    const { rerender, unmount } = render(motion("calling", onDone));
    await settle();
    for (const mood of ["working", "done", "making", "done", "calling", "done"] as const) {
      rerender(motion(mood, onDone));
      if (mood !== "making") await answer(mood);
    }
    rerender(motion("done", onDone, "pickle"));
    unmount();
    expect([vi.getTimerCount(), running().length]).toEqual([0, 0]);
    await pass(10_000);
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("그림 파일", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const web = join(here, "../../assets/brand/agents/motion");
  const phone = join(here, "../../../../mobile/src/design/brand/agents/motion");
  const names = Object.entries(ASSISTANT_SHEETS).flatMap(([brand, moods]) => Object.keys(moods).map((mood) => `${brand}-${mood}.webp`));

  /** 투명하지 않은 WebP 의 너비와 높이. 손실은 26 바이트부터 둘, 무손실은 21 바이트부터 14비트씩 하나 뺀 값이다. */
  const sizeOf = (bytes: Buffer): readonly [number, number] => {
    const kind = bytes.toString("latin1", 12, 16);
    if (kind === "VP8 ") return [bytes.readUInt16LE(26), bytes.readUInt16LE(28)];
    expect(kind).toBe("VP8L");
    const bits = bytes.readUInt32LE(21);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  };

  it("표에 있는 것만 있고, 웹과 폰의 파일이 같다", () => {
    for (const folder of [web, phone]) expect(readdirSync(folder).sort()).toEqual([...names].sort());
    for (const name of names) expect(readFileSync(join(phone, name)).equals(readFileSync(join(web, name))), name).toBe(true);
  });

  it("크기가 표와 맞고, 비서 하나가 400KB 를 넘지 않는다", () => {
    for (const [brand, moods] of Object.entries(ASSISTANT_SHEETS)) {
      let total = 0;
      for (const [mood, sheet] of Object.entries(moods)) {
        const bytes = readFileSync(join(web, `${brand}-${mood}.webp`));
        total += bytes.length;
        expect(sizeOf(bytes), `${brand} ${mood}`).toEqual([ASSISTANT_COLUMNS * ASSISTANT_CELL, assistantRows(sheet) * ASSISTANT_CELL]);
      }
      expect(total, brand).toBeLessThanOrEqual(400_000);
    }
  });
});
