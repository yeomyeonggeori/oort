import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserLaunchBlocked } from "@/testing/agentSandbox";

/**
 * `scrollHold` 를 진짜 엔진의 배치로 잰다 (#5649, Chromium).
 *
 * 이 모듈은 줄의 실제 위치(`getBoundingClientRect`) · ResizeObserver · 스크롤 이벤트의 순서에 기대므로 jsdom 으로는 잴 수 없다. 번들한
 * `scrollHold.ts` 를 빈 페이지의 평범한 스크롤 상자(`overflow-anchor:none` — 브라우저 앵커링이 대신 지키지 못하게)에 걸고, 손을 걸지
 * 않은 대조와 나란히 잰다: 대조가 120px 밀리는 장면에서 손을 건 쪽은 제자리여야 한다. 가상 목록 규칙(`virtualListHold`)은 가짜 줄
 * 목록으로 「누가 맡는가」만 잰다(위로 올린 직후 · 앞에 붙은 뒤에는 손대지 않고, 아래로 내린 직후에는 지킨다) — 진짜 가상 목록과의
 * 숫자는 `gates/gate-thread-hold.mjs` 가 실제 번들에서 잰다. 이 파일의 다른 Chromium 시험처럼 번들 Chromium 이 없으면 건너뛴다.
 */

const require_ = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(HERE, "../../..");

function detectChromium(): { ok: true } | { ok: false; path: string } {
  const blocked = browserLaunchBlocked();
  if (blocked !== null) return { ok: false, path: blocked };
  try {
    const { chromium } = require_("playwright") as typeof import("playwright");
    const exe = chromium.executablePath();
    return existsSync(exe) ? { ok: true } : { ok: false, path: exe };
  } catch (err) {
    return { ok: false, path: err instanceof Error ? err.message : String(err) };
  }
}
const chromiumAvailability = detectChromium();
const chromiumAvailable = chromiumAvailability.ok;
if (!chromiumAvailable) {
  console.warn(`scrollHold Chromium 시험을 건너뛴다: Playwright Chromium 이 없다 (${chromiumAvailability.path})`);
}

/**
 * `virtualFixing` 은 가상 목록의 위쪽 보정을 흉내 낸다(react-virtuoso 4.18.11 `upwardScrollFixSystem` 을 읽고 옮긴 모형): 줄 크기 변화를
 * **다음 프레임**(rAF)에 처리하고, 그때 스크롤 방향이 「위」이면 바뀐 높이만큼 scrollTop 을 옮긴다. 방향은 스크롤 이벤트마다 정하고
 * (이 모듈이 놓은 스크롤도 센다) 잠시 뒤 지운다(진짜는 50ms — 여기서는 부하로 프레임이 늘어져도 장면이 서게 120ms). 진짜 가상 목록이 아니라 「같은 변화를 한 번 더 보정하는 다른 손」의 모형이다.
 */
type Kind = "plain" | "virtual" | "virtualFixing";
type Probe = {
  /** 보던 줄(창 위 끝에 처음 걸친 줄 아래 둘째 줄)의 위 끝이 장면 동안 움직인 값(px). */
  moved: number;
  scrollTop: number;
  gap: number;
  /** `calm` 단계 뒤(없으면 처음부터) 온 스크롤 이벤트의 수. */
  scrolls: number;
};

declare global {
  interface Window {
    __scrollHold: typeof import("./scrollHold");
    __lab: {
      /**
       * 상자를 새로 짓는다. `rows` 줄(각 50px), 상자 높이 400px. `hold` 가 거짓이면 손을 걸지 않는다(대조). `entering` 이면 진입 첫 그림 전의
       * 상자다(`data-placed` 없음 — `placed:<까닭>` 단계가 단다). 아니면 이미 자리 잡은 상자로 짓는다. `unmeasured` 면 가상 목록이 아직 재지 않은
       * 줄의 몫(240px)을 아래 안쪽 여백으로 안고 있다 — `measured` 단계가 걷는다.
       */
      build: (options: { kind: Kind; rows: number; hold: boolean; entering?: boolean; unmeasured?: boolean }) => void;
      token: number;
      frames: (count?: number) => Promise<void>;
      /**
       * `steps` 를 차례로 하고(각 단계 뒤 두 프레임), 보던 줄의 이동을 돌려준다. 단계는 프레임 사이의 태스크에서 한다 — 사람의 스크롤처럼
       * 스크롤 이벤트가 그 프레임의 ResizeObserver 보다 먼저 온다. `inFrame` 이면 rAF 안에서 한다(스크립트가 그리기 직전에 옮긴 스크롤:
       * 그 프레임의 ResizeObserver 가 스크롤 이벤트보다 먼저 온다).
       */
      run: (steps: string[], inFrame?: boolean) => Promise<Probe>;
      expectBottom: () => void;
      expectScripted: (destination?: "bottom") => void;
    };
  }
}

const PAGE = `<!doctype html><html><head><style>
html, body { margin: 0; }
#box { height: 400px; overflow-y: auto; overflow-anchor: none; }
.row { height: 50px; box-sizing: border-box; }
.row.grow-120 { height: 170px; }
.row.grow-400 { height: 450px; }
.margin-300 { margin-bottom: 300px; }
.row.tall { height: auto; }
.still { height: 100%; }
.unmeasured { padding-bottom: 240px; }
.fold-card { height: 120px; }
.fold-card.folded { height: 0; }
#box.taller { height: 550px; }
#box { width: 384px; }
#box.wider { width: 752px; height: 550px; }
#box.wider .row { height: 40px; }
#box.wider .row.grow-120 { height: 160px; }
#box.wider .row.grow-400 { height: 440px; }
</style></head><body><div id="host"></div></body></html>`;

/** 페이지 안의 실험대. 줄은 클래스로 키운다(이 트리의 규칙: 시험도 런타임에 스타일을 쓰지 않는다 — `designSystem.test.ts`). */
function installLab() {
  const frames = (count = 2) =>
    new Promise<void>((done) => {
      const tick = (left: number) => (left === 0 ? done() : requestAnimationFrame(() => tick(left - 1)));
      tick(count);
    });
  let box: HTMLElement;
  let list: HTMLElement;
  let hold: ReturnType<Window["__scrollHold"]["holdScrollPosition"]> | null = null;
  let rowAttribute = "data-row";
  let drawOnScroll: (() => void) | null = null;
  let unmeasuredRow = false;
  let scrolls = 0;
  const rowAt = (index: number) => list.children[index] as HTMLElement;
  /** 줄을 `amount`px 키운다(0 · 120 · 400 가운데 하나). */
  const grow = (row: HTMLElement, amount: number) => {
    if (![0, 120, 400].includes(amount)) throw new Error(`모르는 높이: ${amount}`);
    row.classList.toggle("grow-120", amount === 120);
    row.classList.toggle("grow-400", amount === 400);
  };
  const lab: Window["__lab"] = {
    token: 0,
    frames,
    build: ({ kind, rows, hold: withHold, entering = false, unmeasured = false }) => {
      hold?.stop();
      hold = null;
      lab.token = 0;
      const virtual = kind !== "plain";
      rowAttribute = virtual ? "data-item-index" : "data-row";
      const host = document.getElementById("host") as HTMLElement;
      host.replaceChildren();
      box = document.createElement("div");
      box.id = "box";
      // 가상 목록은 스크롤러 안에 상자 하나, 그 안에 줄 목록을 둔다. 평범한 목록은 줄 목록이 스크롤 상자의 자식이다.
      list = document.createElement("div");
      if (virtual) {
        const viewport = document.createElement("div");
        list.dataset.testid = "virtuoso-item-list";
        viewport.append(list);
        box.append(viewport);
        // 진짜 가상 목록의 상자는 늘 스크롤러만 해서, 줄 목록의 안쪽 여백만 바뀌면 크기가 그대로다.
        viewport.classList.toggle("still", unmeasured);
        list.classList.toggle("unmeasured", unmeasured);
      } else box.append(list);
      for (let i = 0; i < rows; i += 1) {
        const row = document.createElement("div");
        row.className = "row";
        row.setAttribute(rowAttribute, `r${i}`);
        list.append(row);
      }
      host.append(box);
      if (kind === "virtualFixing") {
        // 이 모듈보다 먼저 관찰자를 건다: 진짜 가상 목록처럼 그 rAF 가 이 모듈의 다시 확인보다 앞에 돈다.
        let prevTop = box.scrollTop;
        let prevHeight = list.offsetHeight;
        let direction: "up" | "down" | "none" = "none";
        let timer = 0;
        box.addEventListener("scroll", () => {
          if (box.scrollTop !== prevTop) direction = box.scrollTop < prevTop ? "up" : "down";
          prevTop = box.scrollTop;
          if (timer === 0) {
            timer = window.setTimeout(() => {
              timer = 0;
              direction = "none";
            }, 120);
          }
        });
        new ResizeObserver(() => {
          requestAnimationFrame(() => {
            const change = list.offsetHeight - prevHeight;
            prevHeight = list.offsetHeight;
            if (change !== 0 && direction === "up" && box.scrollTop !== 0) box.scrollTop += change;
          });
        }).observe(list);
      }
      // 가상 목록은 스크롤 이벤트를 이 모듈보다 먼저 듣고 그 자리에서 줄을 더 그린다(`taller` 단계가 건다).
      drawOnScroll = null;
      box.addEventListener("scroll", () => {
        drawOnScroll?.();
        drawOnScroll = null;
      });
      // 아직 재지 않은 줄(`unmeasuredRow` 단계): 바닥에 서면 그 줄을 걷어 어림 높이로 세고(120px 짧다), 짧아진 바닥으로 당겨지면 같은 프레임에 다시
      // 그린다. 걷히지 않은 채 세 프레임을 나야 재어지고, 그 뒤로는 걷어도 높이가 그대로다.
      unmeasuredRow = false;
      scrolls = 0;
      let shownFor = 0;
      box.addEventListener("scroll", () => {
        scrolls += 1;
        if (!unmeasuredRow || !rowAt(1).classList.contains("grow-120") || box.scrollHeight - box.scrollTop - box.clientHeight > 1) return;
        shownFor = 0;
        grow(rowAt(1), 0);
        requestAnimationFrame(() => {
          grow(rowAt(1), 120);
          const watch = () => {
            if (!unmeasuredRow) return;
            shownFor += 1;
            if (shownFor > 3) unmeasuredRow = false;
            else requestAnimationFrame(watch);
          };
          if (shownFor === 0) requestAnimationFrame(watch);
        });
      });
      if (!withHold) return;
      // 진입 판정은 `Timeline.tsx` 와 같다: 상자에 `data-placed` 가 없으면 진입 중(값은 보지 않는다 — 안전판 `timeout` 도 자리 잡은 것).
      const scroller = box;
      if (!entering) scroller.setAttribute("data-placed", "bottom");
      const { holdScrollPosition, plainListHold, virtualListHold } = window.__scrollHold;
      hold = holdScrollPosition(
        scroller,
        virtual ? virtualListHold(() => lab.token, () => !scroller.hasAttribute("data-placed")) : plainListHold(rowAttribute)
      );
    },
    expectBottom: () => hold?.expectBottom(),
    expectScripted: (destination) => hold?.expectScripted(destination),
    run: async (steps, inFrame = false) => {
      const edge = box.getBoundingClientRect().top;
      const rows = [...list.children] as HTMLElement[];
      const first = rows.findIndex((row) => row.getBoundingClientRect().bottom > edge);
      const watch = rows[first + 2] ?? rows[rows.length - 1];
      const before = watch.getBoundingClientRect().top;
      for (const step of steps) {
        if (inFrame) await frames(1);
        else await new Promise((done) => setTimeout(done, 0));
        // `+` 로 이은 동작은 프레임을 넘기지 않고 한 태스크에서 한다(스크롤과 줄 높이 변화가 한 프레임에 겹친다).
        for (const action of step.split("+")) {
          const [name, value] = action.split(":");
          const amount = Number(value);
          if (name === "growAbove") grow(rowAt(1), amount);
          else if (name === "growNext") grow(rowAt(2), amount);
          else if (name === "growLast") grow(rowAt(rows.length - 1), amount);
          else if (name === "scroll") box.scrollTop += amount;
          else if (name === "wheel") {
            // 사람의 손: 휠 이벤트가 먼저 오고 스크롤이 따른다(합성 휠 이벤트는 스스로 스크롤하지 않는다).
            box.dispatchEvent(new WheelEvent("wheel", { deltaY: amount }));
            box.scrollTop += amount;
          }
          else if (name === "expectScripted") hold?.expectScripted(value === "bottom" ? "bottom" : undefined);
          else if (name === "key") box.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
          else if (name === "pointer") box.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
          else if (name === "scrollToEnd") box.scrollTop = box.scrollHeight;
          // 바닥 `amount`px 위에 선다(바닥으로 가던 스크립트 스크롤이 거기서 끊겼다).
          else if (name === "stopShort") box.scrollTop = box.scrollHeight - box.clientHeight - amount;
          else if (name === "measured") list.classList.remove("unmeasured");
          else if (name === "margin") list.classList.add("margin-300");
          // 상자가 400에서 550으로 커진다. 높이를 읽는 순간 브라우저가 스크롤을 바닥까지 당기고, 그 이벤트에서 목록이 `amount`px 을 더 그린다.
          // WebKit 은 그 스크롤 이벤트를 ResizeObserver 보다 먼저 보낸다(맥 앱 실측). Chromium 은 나중이라 여기서 바로 보내 같은 순서로 만든다.
          else if (name === "taller") {
            box.classList.add("taller");
            drawOnScroll = () => grow(rowAt(1), amount);
            box.getBoundingClientRect();
            box.dispatchEvent(new Event("scroll"));
          }
          // 상자가 넓어지고 높아지며(터미널이 오른쪽에서 아래로 갔다) 글이 짧아진다: 줄마다 50에서 40으로. 그 뒤는 `taller`와 같다.
          else if (name === "wider") {
            box.classList.add("wider");
            drawOnScroll = () => grow(rowAt(1), amount);
            box.getBoundingClientRect();
            box.dispatchEvent(new Event("scroll"));
          }
          else if (name === "unmeasuredRow") unmeasuredRow = true;
          else if (name === "calm") scrolls = 0;
          else if (name === "prepend") lab.token += 1;
          // 목록이 새 줄을 그리기 전에 알린다(`Timeline.tsx` 의 레이아웃 효과). `amount` 번 줄부터가 붙은 뒤에도 같은 글이다.
          else if (name === "prepended") {
            lab.token += 1;
            hold?.prepended((key) => Number(key.slice(1)) >= amount);
          }
          else if (name === "append") {
            const row = document.createElement("div");
            row.className = "row";
            row.setAttribute(rowAttribute, `added${list.children.length}`);
            list.append(row);
          } else if (name === "wait") await new Promise((done) => setTimeout(done, amount));
          else if (name === "placed") box.setAttribute("data-placed", value);
          else throw new Error(`모르는 단계: ${action}`);
        }
        await frames(2);
      }
      await frames(4);
      return {
        moved: Math.round((watch.getBoundingClientRect().top - before) * 100) / 100,
        scrollTop: box.scrollTop,
        gap: Math.round(box.scrollHeight - box.scrollTop - box.clientHeight),
        scrolls,
      };
    },
  };
  window.__lab = lab;
}

describe("scrollHold — 진짜 엔진의 배치 (#5649, Chromium)", () => {
  let browser: import("playwright").Browser | null = null;
  let page: import("playwright").Page;

  beforeAll(async () => {
    if (!chromiumAvailable) return;
    const { chromium } = await import("playwright");
    const esbuild = await import("esbuild");
    const bundled = await esbuild.build({
      absWorkingDir: WEB_ROOT,
      entryPoints: [join(HERE, "scrollHold.ts")],
      bundle: true,
      write: false,
      format: "iife",
      globalName: "__scrollHold",
      platform: "browser",
      alias: { "@": join(WEB_ROOT, "src"), "@momo/core": join(WEB_ROOT, "../../packages/momo-core/src") },
      logLevel: "silent",
    });
    const js = bundled.outputFiles[0]?.text;
    if (!js) throw new Error("esbuild 가 scrollHold 번들을 내지 않았다");
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(PAGE);
    await page.addScriptTag({ content: js });
    await page.evaluate(installLab);
  }, 40_000);
  afterAll(async () => {
    await browser?.close();
  });

  /** 장면 하나: 상자를 짓고, 자리를 잡고, 단계를 돌린다. */
  async function scene(options: { kind: Kind; rows?: number; hold: boolean; entering?: boolean; unmeasured?: boolean; startTop: number | "bottom"; before?: string[]; steps: string[]; inFrame?: boolean }) {
    return page.evaluate(async ({ kind, rows = 40, hold, entering = false, unmeasured = false, startTop, before = [], steps, inFrame = false }) => {
      const lab = window.__lab;
      lab.build({ kind, rows, hold, entering, unmeasured });
      const box = document.getElementById("box") as HTMLElement;
      box.scrollTop = startTop === "bottom" ? box.scrollHeight : startTop;
      // 처음 자리 잡는 스크롤이 「방금 한 사람의 스크롤」이 아니게 기다린다(가상 목록 규칙의 150ms 창).
      await new Promise((done) => setTimeout(done, 250));
      if (before.length > 0) await lab.run(before);
      return lab.run(steps, inFrame);
    }, options);
  }

  it.skipIf(!chromiumAvailable)("평범한 목록: 위를 읽는 중 위 밖 줄이 120px 자라고 줄어도 보던 줄은 제자리다 — 손이 없으면 120px 밀린다", async () => {
    const control = await scene({ kind: "plain", hold: false, startTop: 500, steps: ["growAbove:120"] });
    expect(control.moved).toBe(120);
    const grown = await scene({ kind: "plain", hold: true, startTop: 500, steps: ["growAbove:120"] });
    expect(Math.abs(grown.moved)).toBeLessThanOrEqual(1);
    expect(grown.scrollTop).toBe(620);
    const shrunk = await scene({ kind: "plain", hold: true, startTop: 500, before: ["growAbove:120"], steps: ["growAbove:0"] });
    expect(Math.abs(shrunk.moved)).toBeLessThanOrEqual(1);
    expect(shrunk.scrollTop).toBe(500);
  });

  it.skipIf(!chromiumAvailable)("가상 목록: 바닥에 서면 재지 않은 줄을 걷었다가 같은 프레임에 다시 그려도 바닥에 남고, 되풀이는 멎는다 (#8448)", async () => {
    // 리눅스 WebKit 을 막 켠 첫 열기에서 잡은 차례다. 크기가 그대로라 ResizeObserver 가 오지 않아 137px 위에 굳었고, 프레임마다 다시 붙이자 끝없이 되풀이됐다.
    const held = await scene({ kind: "virtual", hold: true, startTop: "bottom", before: ["growAbove:120"], steps: ["unmeasuredRow+growLast:120", "wait:900", "calm", "wait:300"] });
    expect(held.gap).toBe(0);
    expect(held.scrolls).toBe(0);
  }, 15_000);

  it.skipIf(!chromiumAvailable)("가상 목록: 그 사이 위로 옮긴 사람은 바닥으로 끌어내리지 않는다 — 휠도, 손이 없는 이동(찾기)도 (#8448)", async () => {
    const wheel = await scene({ kind: "virtual", hold: true, startTop: "bottom", before: ["growAbove:120"], steps: ["unmeasuredRow+growLast:120", "wheel:-90", "wait:900"] });
    expect(wheel.gap).toBeGreaterThanOrEqual(80);
    const found = await scene({ kind: "virtual", hold: true, startTop: "bottom", before: ["growAbove:120"], steps: ["unmeasuredRow+growLast:120", "scroll:-600", "wait:900"] });
    expect(found.gap).toBeGreaterThanOrEqual(480);
  }, 15_000);

  it.skipIf(!chromiumAvailable)("평범한 목록: 스크롤과 같은 프레임에 줄이 자라도 보던 줄은 스크롤한 만큼만 움직인다", async () => {
    // 스크롤 이벤트가 그 프레임의 ResizeObserver 보다 먼저 온다: 거기서 자리를 다시 적으면 자람이 섞여 사라진다(대조 = 손 없음 90px).
    const steps = ["scroll:30", "growAbove:120+scroll:30"];
    const control = await scene({ kind: "plain", hold: false, startTop: 500, steps });
    expect(control.moved).toBe(60);
    const held = await scene({ kind: "plain", hold: true, startTop: 500, steps });
    expect(Math.abs(held.moved - -60)).toBeLessThanOrEqual(1);
    expect(held.scrollTop).toBe(680);
    // 스크립트가 그리기 직전에 옮긴 스크롤(스크롤 이벤트가 아직 오지 않았다)도 뜻한 이동이다: 되돌리지 않고 자람만 바로잡는다.
    const scripted = await scene({ kind: "plain", hold: true, startTop: 500, steps: ["growAbove:120+scroll:200"], inFrame: true });
    expect(Math.abs(scripted.moved - -200)).toBeLessThanOrEqual(1);
    expect(scripted.scrollTop).toBe(820);
  });

  it.skipIf(!chromiumAvailable)("평범한 목록: 스크롤해 내려와 닿은 바닥은 줄이 자라고 새 줄이 붙어도 바닥이다", async () => {
    const control = await scene({ kind: "plain", hold: false, startTop: "bottom", steps: ["growLast:120", "append:1"] });
    expect(control.gap).toBe(170);
    const held = await scene({ kind: "plain", hold: true, startTop: "bottom", steps: ["growLast:120", "append:1"] });
    expect(held.gap).toBeLessThanOrEqual(1);
  });

  it.skipIf(!chromiumAvailable)("평범한 목록: 지켜보는 상자의 크기는 그대로인 채 내용 높이만 바뀐 뒤에도, 바닥에 닿으면 다시 바닥으로 안다", async () => {
    // 바깥 여백은 줄 목록 상자의 크기를 바꾸지 않아 ResizeObserver 가 오지 않는다. 그 변화를 스크롤 이벤트에서 「맡겨 둔」 채로 붙들면
    // 그 뒤 스크롤해 내려와도 바닥으로 읽지 못해 새 줄을 따라가지 않는다.
    const held = await scene({ kind: "plain", hold: true, startTop: 500, steps: ["margin:300+scroll:30", "scrollToEnd:1", "append:1+append:1"] });
    // 붙은 두 줄(100px)은 바닥 여유(64px)보다 크다: 바닥으로 알고 있어야만 따라간다.
    expect(held.gap).toBeLessThanOrEqual(1);
  });

  it.skipIf(!chromiumAvailable)("평범한 목록: 한 화면에 다 들어와 맨 위에 선 목록은 넘치게 자라도 맨 위다(맨 위에 선 채로는 바닥이 아니다)", async () => {
    const held = await scene({ kind: "plain", rows: 6, hold: true, startTop: 0, steps: ["growLast:400", "append:1"] });
    expect(held.scrollTop).toBe(0);
    expect(held.gap).toBeGreaterThan(300);
  });

  it.skipIf(!chromiumAvailable)("평범한 목록: 위를 읽던 중 「이제 바닥」을 알리면 바닥으로 가고, 그 뒤 자람에도 바닥이다", async () => {
    const result = await page.evaluate(async () => {
      const lab = window.__lab;
      lab.build({ kind: "plain", rows: 40, hold: true });
      const box = document.getElementById("box") as HTMLElement;
      box.scrollTop = 500;
      await lab.frames(3);
      lab.expectBottom();
      await lab.frames(3);
      const gapAfterSignal = box.scrollHeight - box.scrollTop - box.clientHeight;
      const after = await lab.run(["append:1", "growLast:120"]);
      return { gapAfterSignal, gap: after.gap };
    });
    expect(result.gapAfterSignal).toBeLessThanOrEqual(1);
    expect(result.gap).toBeLessThanOrEqual(1);
  });

  it.skipIf(!chromiumAvailable)("가상 목록 규칙: 사람이 휠로 내린 직후의 자람은 지키고, 위로 올린 직후 · 스크립트가 옮긴 직후 · 앞에 붙은 뒤의 자람은 목록의 몫으로 둔다", async () => {
    // 가만히: 지킨다(이 칸 전부터).
    const still = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["growAbove:120"] });
    expect(Math.abs(still.moved)).toBeLessThanOrEqual(1);
    // 휠로 아래로 내린 직후(150ms 안): 가상 목록은 방향이 「위」일 때만 스스로 보정한다 — 이 모듈이 지킨다(#5649, 수리 전 120px).
    const down = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["wheel:30", "growAbove:120"] });
    expect(Math.abs(down.moved - -30)).toBeLessThanOrEqual(1);
    // 휠로 내리는 것과 같은 프레임.
    const downSameFrame = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["wheel:30", "growAbove:120+wheel:30"] });
    expect(Math.abs(downSameFrame.moved - -60)).toBeLessThanOrEqual(1);
    // **스크립트가** 아래로 옮긴 스크롤(메시지로 이동)과 같은 프레임의 자람: 손대지 않는다 — 목록이 자리를 다시 놓는 중에 붙들면 이동을 무른다.
    const scripted = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["scroll:30+growAbove:120"] });
    expect(scripted.moved).toBe(90);
    // 위로 올리는 프레임: 손대지 않는다 — 가상 목록의 위쪽 보정과 겹치면 두 번 보정된다(이 가짜 목록에는 그 보정이 없어 그대로 밀린다).
    const up = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["scroll:-30+growAbove:120"] });
    expect(up.moved).toBe(150);
    // 위로 올리고 150ms 가 지난 뒤: 다시 지킨다.
    const upLater = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["scroll:-30", "wait:220", "growAbove:120"] });
    expect(Math.abs(upLater.moved - 30)).toBeLessThanOrEqual(1);
    // 알림 없이 번호(`firstItemIndex`)만 바뀌었으면 목록의 몫이다 — 손대지 않는다.
    const prepended = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["prepend:1+growAbove:120"] });
    expect(prepended.moved).toBe(120);
  });

  it.skipIf(!chromiumAvailable)("가상 목록 규칙: 옛 쪽이 앞에 붙는다고 알리면, 목록이 멎을 때까지 보던 줄은 사람이 옮긴 만큼만 움직인다 (#5641)", async () => {
    const attach = (steps: string[], options: { startTop?: number | "bottom"; inFrame?: boolean; entering?: boolean } = {}) =>
      scene({ kind: "virtual", hold: true, startTop: 500, ...options, steps });
    const still = await attach(["prepended:3+growAbove:120"]);
    expect(Math.abs(still.moved)).toBeLessThanOrEqual(1);
    // 목록은 몇 프레임에 걸쳐 스스로 스크롤을 옮긴다(rAF). 크기가 그대로인 프레임도 되돌린다.
    const listMoves = await attach(["prepended:3", "scroll:100", "growAbove:120+scroll:240"], { inFrame: true });
    expect(Math.abs(listMoves.moved)).toBeLessThanOrEqual(1);
    // 사람이 위로 올리는 중이다: 평소에는 목록의 몫이지만(위 시험, 150), 이 동안은 올린 30px 만 남는다.
    const climbing = await attach(["prepended:3+scroll:-30", "growAbove:120+scroll:-30", "wheel:-30"]);
    expect(Math.abs(climbing.moved - 90)).toBeLessThanOrEqual(1);
    // 멎고 나면 여느 때로 돌아온다.
    const after = await attach(["prepended:3", "wait:400", "scroll:-30+growAbove:120"]);
    expect(after.moved).toBe(150);
    // 붙은 뒤에도 같은 글을 고른다: 맨 위(1번 줄)가 구분선이면 그 줄이 자라도 그 아래 글이 기준이다.
    const divider = await attach(["prepended:2+growAbove:120"], { startTop: 50 });
    expect(Math.abs(divider.moved)).toBeLessThanOrEqual(1);
    // 바닥 · 진입 중 · 방금 다른 글로 보낸 목록은 잡지 않는다.
    expect((await attach(["prepended:3+growAbove:120"], { startTop: "bottom" })).gap).toBeLessThanOrEqual(1);
    expect((await attach(["prepended:3+growAbove:120"], { entering: true })).moved).toBe(120);
    expect((await attach(["expectScripted:1+prepended:3+growAbove:120"])).moved).toBe(120);
    // 붙는 동안 「최신 메시지로 이동」을 누르면 놓는다.
    const jumped = await attach(["prepended:3", "expectScripted:bottom+scrollToEnd:1"]);
    expect(jumped.gap).toBeLessThanOrEqual(1);
  }, 20_000);

  it.skipIf(!chromiumAvailable)("가상 목록 규칙: 휠 직후에 스크립트가 옮긴 스크롤(「최신 메시지로 이동」)은 손대지 않는다 — `expectScripted` 가 없으면 사람의 스크롤로 오해해 붙든다(#5649 검수 H1)", async () => {
    // 휠 30px 뒤 곧바로 스크립트가 30px 옮기며 위 밖 줄이 120px 자란다(같은 프레임). 알렸으면 목록의 몫: 손대지 않는다(보던 줄 −30 −30 +120 = +60).
    const scripted = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["wheel:30", "expectScripted:1", "scroll:30+growAbove:120"] });
    expect(scripted.moved).toBe(60);
    // 알리지 않으면 휠 직후의 스크롤이라 사람의 손으로 쳐 붙든다 — 스크립트의 이동을 무르는 길이다(H1 의 원인).
    const unannounced = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["wheel:30", "scroll:30+growAbove:120"] });
    expect(Math.abs(unannounced.moved - -60)).toBeLessThanOrEqual(1);
    // 알린 뒤 휠이 끼어들어도 창은 닫히지 않는다(검수 2회차): 「최신 메시지로 이동」 뒤 휠이 이어져도 그 스크롤은 스크립트의 것이라 붙들지 않는다.
    const wheelDuring = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["expectScripted:1", "wheel:30", "growAbove:120+wheel:30"] });
    expect(wheelDuring.moved).toBe(60);
    // 휠 직후 누른 키보드 End · PageDown 도 사람의 손(휠)이 아니다: 휠 기억을 지워 붙들지 않는다. 키 없이는 휠 직후의 스크롤이라 붙든다.
    const keyboard = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["wheel:30", "key:End", "scroll:30+growAbove:120"] });
    expect(keyboard.moved).toBe(60);
    const noKey = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["wheel:30", "scroll:30+growAbove:120"] });
    expect(Math.abs(noKey.moved - -60)).toBeLessThanOrEqual(1);
  });

  it.skipIf(!chromiumAvailable)("가상 목록 규칙: 키보드로 내리는 중 위 밖 줄이 자랐다 되돌아오면, 되돌아온 때가 빨라도 늦어도 읽던 자리는 키가 옮긴 만큼만 움직인다", async () => {
    const down = ["wheel:30", "key:End", "scroll:30"];
    for (const grown of [[...down, "growAbove:120"], ["wheel:30", "key:End", "scroll:30+growAbove:120"]]) {
      for (const late of [[], ["wait:300"]]) {
        const back = await scene({ kind: "virtual", hold: true, startTop: 500, steps: [...grown, ...late, "growAbove:0"] });
        expect(back.moved).toBe(-60);
        expect(back.scrollTop).toBe(560);
      }
    }
    // 되돌아온 몫은 한 번만 쓴다: 멎은 뒤 또 자라면 읽던 줄을 지킨다.
    const again = await scene({ kind: "virtual", hold: true, startTop: 500, steps: [...down, "growAbove:120", "wait:300", "growAbove:0", "growAbove:120"] });
    expect(again.moved).toBe(-60);
    expect(again.scrollTop).toBe(680);
  }, 20_000);

  it.skipIf(!chromiumAvailable)("가상 목록 규칙: 바닥으로 가는 스크립트 이동(「최신 메시지로 이동」)이 못 미쳐 멈추면 조용해진 뒤 바닥으로 마무리한다 — 사람이 넘겨받았거나 다른 목적지면 그대로 둔다(#5649 검수 3회차)", async () => {
    // WebKit 실측: 이동 중 ⋯ 단추로 넘어간 초점이 부드러운 스크롤을 끊어 바닥 64px 위에 섰다. 바닥으로 알렸으면 조용해진 뒤 바닥이다.
    const short = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["expectScripted:bottom", "stopShort:64", "wait:300"] });
    expect(short.gap).toBeLessThanOrEqual(1);
    // 바닥 여유(64px) 밖이어도 목적지는 바닥이다(가장 새 줄이 두 줄이면 단추가 더 위에 있다).
    const far = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["expectScripted:bottom", "stopShort:120", "wait:300"] });
    expect(far.gap).toBeLessThanOrEqual(1);
    // 이동 뒤에도 아래로 굴린 휠은 같은 방향이다: 걷지 않는다(게이트 L7).
    const wheelDown = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["expectScripted:bottom", "stopShort:64", "wheel:6", "wait:300"] });
    expect(wheelDown.gap).toBeLessThanOrEqual(1);
    // 사람이 넘겨받았다 — 위로 굴린 휠 · 키 · 누름(스크롤 막대 끌기): 그 자리를 둔다(삼키지 않는다).
    const wheelUp = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["expectScripted:bottom", "stopShort:20", "wheel:-30", "wait:300"] });
    expect(wheelUp.gap).toBe(50);
    const key = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["expectScripted:bottom", "stopShort:20", "key:End", "wait:300"] });
    expect(key.gap).toBe(20);
    const pointer = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["expectScripted:bottom", "stopShort:20", "pointer:1", "wait:300"] });
    expect(pointer.gap).toBe(20);
    // 다른 목적지(메시지로 이동 · 안 읽은 곳으로)는 마무리하지 않는다. 바닥으로 알린 뒤 다른 목적지로 다시 알려도 걷힌다.
    const elsewhere = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["expectScripted:1", "stopShort:50", "wait:300"] });
    expect(elsewhere.gap).toBe(50);
    const retargeted = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["expectScripted:bottom", "expectScripted:1", "stopShort:50", "wait:300"] });
    expect(retargeted.gap).toBe(50);
    // 바닥에 닿았으면 끝이다: 그 뒤 사람이 아닌 스크롤로 올라가도 끌어내리지 않는다.
    const arrived = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["expectScripted:bottom", "stopShort:0", "scroll:-40", "wait:300"] });
    expect(arrived.gap).toBe(40);
  }, 20_000);

  it.skipIf(!chromiumAvailable)("가상 목록 규칙: 목록이 같은 변화를 한 번 더 보정해도 그리기 전에 되돌린다 — 가만히, 그리고 아래로 내리는 중", async () => {
    // 위 밖 줄이 줄면 이 모듈이 위로 바로잡고, 그 스크롤이 목록에는 「위」로 보여 다음 프레임에 같은 높이를 한 번 더 옮긴다(#5575: 127.5px).
    const still = await scene({ kind: "virtualFixing", hold: true, startTop: 500, before: ["growAbove:120"], steps: ["growAbove:0"] });
    expect(Math.abs(still.moved)).toBeLessThanOrEqual(1);
    expect(still.scrollTop).toBe(500);
    // 아래로 내리는 것과 같은 프레임에 줄었다: 사람의 스크롤(30px)은 그대로 두고, 목록의 두 번째 보정만 되돌린다.
    const scrolling = await scene({ kind: "virtualFixing", hold: true, startTop: 500, before: ["growAbove:120"], steps: ["growAbove:0+wheel:30"] });
    expect(Math.abs(scrolling.moved - -30)).toBeLessThanOrEqual(1);
    expect(scrolling.scrollTop).toBe(530);
    // 앞의 확인이 아직 도는 동안(3프레임) 다른 줄이 또 줄었다, 이번에는 스크롤과 같은 프레임에: 두 번째 변화도 관찰자가 바로잡고
    // 확인을 다시 걸어야 목록의 두 번째 보정을 본다(확인이 rAF 에서 먼저 바로잡거나, 먼저 걸린 채로 두면 120px 이 남는다).
    const twice = await scene({
      kind: "virtualFixing",
      hold: true,
      startTop: 500,
      before: ["growAbove:120+growNext:120"],
      steps: ["growAbove:0", "growNext:0+wheel:30"],
    });
    expect(Math.abs(twice.moved - -30)).toBeLessThanOrEqual(1);
    // 모형이 정말 한 번 더 보정한다는 대조: 위로 올리는 프레임의 자람은 이 모듈이 손대지 않고 모형이 메운다(보던 줄은 스크롤한 만큼만).
    const upward = await scene({ kind: "virtualFixing", hold: true, startTop: 500, steps: ["scroll:-30+growAbove:120"] });
    expect(Math.abs(upward.moved - 30)).toBeLessThanOrEqual(1);
  });

  it.skipIf(!chromiumAvailable)("가상 목록 규칙: 진입 중(`data-placed` 전)에는 보던 줄을 붙잡지 않고, 자리 잡은 뒤에는(안전판으로 보인 뒤도) 붙잡는다 (#5717)", async () => {
    // 가만히 위 밖 줄이 자란다: 진입 중이면 목록의 몫이라 손대지 않는다(120px 밀림), 자리 잡은 뒤면 지킨다.
    const entering = await scene({ kind: "virtual", hold: true, entering: true, startTop: 500, steps: ["growAbove:120"] });
    expect(entering.moved).toBe(120);
    const placed = await scene({ kind: "virtual", hold: true, entering: true, startTop: 500, steps: ["placed:bottom", "growAbove:120"] });
    expect(Math.abs(placed.moved)).toBeLessThanOrEqual(1);
    const timedOut = await scene({ kind: "virtual", hold: true, entering: true, startTop: 500, steps: ["placed:timeout", "growAbove:120"] });
    expect(Math.abs(timedOut.moved)).toBeLessThanOrEqual(1);
    // 맨 위 진입의 길: 줄 12개(넘침 200px)가 맨 위(scrollTop 0)에서 붙고, 목록이 그리기 직전에 줄을 재고 바닥으로 간다(스크롤 이벤트는 다음
    // 프레임 — 그 프레임의 ResizeObserver 가 먼저 돈다). 진입 중이면 바닥에 남는다.
    const opening = await scene({ kind: "virtual", rows: 12, hold: true, entering: true, startTop: 0, steps: ["growLast:120+scrollToEnd:1"], inFrame: true });
    expect(opening.gap).toBeLessThanOrEqual(1);
    expect(opening.scrollTop).toBe(320);
    // 대조: 자리 잡은 상자에서 같은 움직임은 붙을 때의 맨 위 줄을 지켜 맨 위로 되돌린다 — 수리 전 진입이 맨 위에서 열린 까닭이다.
    const heldTop = await scene({ kind: "virtual", rows: 12, hold: true, startTop: 0, steps: ["growLast:120+scrollToEnd:1"], inFrame: true });
    expect(heldTop.scrollTop).toBe(0);
  });

  it.skipIf(!chromiumAvailable)("바닥: 줄이 여러 프레임에 걸쳐 자라도(펴지는 카드) 앞 프레임에 놓은 스크롤의 이벤트가 「바닥이었다」를 지우지 않는다 (#8095)", async () => {
    // 앞 프레임에 바닥으로 놓은 스크롤의 이벤트는 다음 프레임에, 그 프레임의 새 높이와 함께 온다. 거기서 다시 적으면 바닥이 아닌 것이 되어
    // 관찰자가 붙이지 않는다(수리 전: 280px 위에 선 채로 남았다).
    const gaps = (kind: Kind, hold: boolean) =>
      page.evaluate(
        async ({ kind, hold }) => {
          const lab = window.__lab;
          lab.build({ kind, rows: 40, hold });
          const box = document.getElementById("box") as HTMLElement;
          box.scrollTop = box.scrollHeight;
          await new Promise((done) => setTimeout(done, 250));
          const last = [...box.querySelectorAll(".row")].at(-1) as HTMLElement;
          const seen: number[] = [];
          for (const size of ["grow-120", "grow-400"]) {
            last.classList.add(size);
            await lab.frames(1);
            await new Promise((done) => setTimeout(done, 0));
            seen.push(Math.round(box.scrollHeight - box.scrollTop - box.clientHeight));
          }
          return seen;
        },
        { kind, hold }
      );
    expect(await gaps("plain", false)).toEqual([120, 400]);
    expect(await gaps("plain", true)).toEqual([0, 0]);
    expect(await gaps("virtual", true)).toEqual([0, 0]);
  });

  it.skipIf(!chromiumAvailable)("바닥: 목록 상자가 커지며 브라우저가 당긴 스크롤은 사람이 바닥을 떠난 것이 아니다 — 그 이벤트에서 목록이 줄을 더 그려도 바닥이다 (#8091)", async () => {
    // 대화 아래의 터미널이 오른쪽으로 옮겨 가면 상자가 커지고 좁아진다. 자란 120px은 바닥 여유(64px)보다 커서 「바닥이었다」를 잃으면 돌아오지 않는다.
    const control = await scene({ kind: "virtual", hold: false, startTop: "bottom", steps: ["taller:120"] });
    expect(control.gap).toBe(120);
    const held = await scene({ kind: "virtual", hold: true, startTop: "bottom", steps: ["taller:120"] });
    expect(held.gap).toBeLessThanOrEqual(1);
    const followed = await scene({ kind: "virtual", hold: true, startTop: "bottom", steps: ["taller:120", "append:1+append:1"] });
    expect(followed.gap).toBeLessThanOrEqual(1);
    // 같은 프레임에 사람이 휠로 위로 올렸으면 그 자리를 둔다: 옛 내용의 끝이 화면 밖이다.
    const left = await scene({ kind: "virtual", hold: true, startTop: "bottom", steps: ["wheel:-300+taller:120"] });
    expect(left.gap).toBe(270);
  });

  it.skipIf(!chromiumAvailable)("바닥: 목록 상자의 폭이 함께 바뀌어 글이 짧아져도 바닥이다 — 당겨진 끝이 옛 내용의 끝보다 한참 위여도 사람이 떠난 것이 아니다 (#8091)", async () => {
    // 창을 좁히면서 높이면 오른쪽의 터미널이 아래로 가고 대화가 넓어진다. 2000이던 내용이 1600으로 짧아지고, 그 이벤트에서 120이 더 그려진다.
    const control = await scene({ kind: "virtual", hold: false, startTop: "bottom", steps: ["wider:120"] });
    expect(control.gap).toBe(120);
    const held = await scene({ kind: "virtual", hold: true, startTop: "bottom", steps: ["wider:120"] });
    expect(held.gap).toBeLessThanOrEqual(1);
    const followed = await scene({ kind: "virtual", hold: true, startTop: "bottom", steps: ["wider:120", "append:1+append:1"] });
    expect(followed.gap).toBeLessThanOrEqual(1);
    // 짧아진 만큼 더 그려져 내용의 높이가 전과 같아도(2000) 바닥이다: 폭이 바뀐 것만으로 다시 붙인다.
    const same = await scene({ kind: "virtual", hold: true, startTop: "bottom", steps: ["wider:400"] });
    expect(same.gap).toBeLessThanOrEqual(1);
    // 같은 프레임에 사람이 휠로 올렸으면 그 자리를 둔다.
    const left = await scene({ kind: "virtual", hold: true, startTop: "bottom", steps: ["wheel:-900+wider:120"] });
    expect(left.gap).toBe(470);
    // 다른 글로 가는 이동(메시지로 이동)이 폭과 함께 바뀌어도 무르지 않는다.
    const jumped = await scene({ kind: "virtual", hold: true, startTop: "bottom", steps: ["expectScripted:1+scroll:-900+wider:120"] });
    expect(jumped.gap).toBe(470);
    // 위를 읽던 사람은 데려가지 않는다.
    const reading = await scene({ kind: "virtual", hold: true, startTop: 500, steps: ["wider:120"] });
    expect(reading.gap).toBeGreaterThan(400);
  });

  /**
   * 접히는 카드(#8095)의 실험대. `cards` 의 줄마다 글(50px) 아래에 카드를 둔다: 펴지면 120px, 접히면 0px. `steps` 는 차례로
   * `fold:<줄>` · `unfold:<줄>`(카드가 알리고 바꾼다. `+` 로 이으면 한 프레임), `quiet:<줄>`(알리지 않고 접는다), `rest`(붙드는 시간이 지난다),
   * `grow`(맨 끝 줄이 120px 자란다 — 새 글). 단계마다 `watch` 줄의 위가
   * 처음에서 움직인 값을 돌려준다.
   */
  const foldScene = (options: { kind: Kind; cards: { row: number; open: boolean }[]; marked?: boolean; top: number | { fromBottom: number }; watch: number; steps: string[] }) =>
    page.evaluate(async ({ kind, cards, marked = true, top, watch, steps }) => {
      const lab = window.__lab;
      const { HOLD_BELOW_ATTRIBUTE, FOLD_HOLD_MS, foldInPlace, holdScrollPosition, plainListHold, virtualListHold } = window.__scrollHold;
      lab.build({ kind, rows: 40, hold: false });
      const box = document.getElementById("box") as HTMLElement;
      const rows = [...box.querySelectorAll<HTMLElement>(".row")];
      const cardOf = new Map<number, HTMLElement>();
      for (const { row, open } of cards) {
        const card = document.createElement("div");
        card.className = "fold-card";
        card.classList.toggle("folded", !open);
        if (marked) card.setAttribute(HOLD_BELOW_ATTRIBUTE, "");
        const text = document.createElement("div");
        text.className = "row";
        rows[row].classList.add("tall");
        rows[row].append(text, card);
        cardOf.set(row, card);
      }
      box.scrollTop = typeof top === "number" ? top : box.scrollHeight - box.clientHeight - top.fromBottom;
      const hold = holdScrollPosition(box, kind === "plain" ? plainListHold("data-row") : virtualListHold(() => 0));
      const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
      await pause(200);
      const start = rows[watch].getBoundingClientRect().top;
      const moved: number[] = [];
      const above: boolean[] = [];
      for (const step of steps) {
        for (const action of step.split("+")) {
          const [name, value] = action.split(":");
          const card = cardOf.get(Number(value));
          if (name === "rest") await pause(FOLD_HOLD_MS + 100);
          else if (name === "grow") rows[39].classList.add("grow-120");
          else {
            if (name !== "quiet") above.push(foldInPlace(card as HTMLElement));
            card?.classList.toggle("folded", name !== "unfold");
          }
        }
        await lab.frames(4);
        moved.push(Math.round(rows[watch].getBoundingClientRect().top - start));
      }
      const gap = Math.round(box.scrollHeight - box.scrollTop - box.clientHeight);
      hold.stop();
      return { moved, above, gap };
    }, options);

  it.skipIf(!chromiumAvailable)("접히는 카드: 카드의 위가 잘렸을 때만 카드 아래를 지키고, 글의 위만 잘렸으면 읽던 글을 지킨다 (#8095)", async () => {
    // 10번째 줄(글 500~550px, 카드 550~670px) 바로 아래 줄을 본다. 글만 잘렸으면(20px) 그 글이 제자리라 아랫글이 올라온다.
    const read = (top: number, marked = true) => foldScene({ kind: "virtual", cards: [{ row: 10, open: true }], marked, top, watch: 11, steps: ["fold:10", "rest", "unfold:10"] });
    expect(await read(520)).toMatchObject({ moved: [-120, -120, 0], above: [false, false] });
    // 카드가 20px 잘렸다: 아랫글이 제자리고 카드는 한 번에 바뀐다. 표식이 없으면 줄의 위를 지켜 아랫글이 딸려 올라간다.
    expect(await read(570)).toMatchObject({ moved: [0, 0, 0], above: [true, true] });
    expect(await read(570, false)).toMatchObject({ moved: [-120, -120, 0] });
  });

  it.skipIf(!chromiumAvailable).each(["plain", "virtual"] as const)("접히는 카드(%s): 줄어든 높이로 바닥이 가까워져도 읽던 글이 제자리고, 되돌리면 처음 자리로 온다 (#8095)", async (kind) => {
    const near = (fromBottom: number, steps: string[]) => foldScene({ kind, cards: [{ row: 36, open: true }], top: { fromBottom }, watch: 35, steps });
    // 바닥에서 160px 위: 접히면 40px 위라 바닥 여유(64px) 안이다. 되돌리기는 접힌 직후에도, 한참 뒤에도 제자리다.
    expect(await near(160, ["fold:36", "unfold:36"])).toMatchObject({ moved: [0, 0], gap: 160 });
    expect(await near(160, ["fold:36", "rest", "unfold:36"])).toMatchObject({ moved: [0, 0, 0], gap: 160 });
    // 바닥에서 100px 위: 접히면 바닥까지 100px뿐이라 20px은 내려올 수밖에 없다. 되돌리면 처음 자리다.
    expect(await near(100, ["fold:36", "rest", "unfold:36"])).toMatchObject({ moved: [20, 20, 0], gap: 100 });
    // 접힌 뒤의 바닥은 여느 바닥이다: 새 글이 오면 따라간다. 그 뒤의 되돌리기는 바닥에 남는다.
    expect((await near(160, ["fold:36", "rest", "grow"])).gap).toBe(0);
    expect((await near(160, ["fold:36", "rest", "grow", "unfold:36"])).gap).toBe(0);
    // 접힌 만큼 다 못 내려와 바닥에 막힌 때도 같다: 못 가는 자리를 붙드느라 기한까지 접히는 중으로 남지 않는다(#8126).
    expect((await near(100, ["fold:36", "rest", "grow"])).gap).toBe(0);
    // 대조: 알리지 않고 접히면 되돌릴 때 바닥으로 딸려 간다.
    expect((await near(160, ["quiet:36", "rest", "unfold:36"])).moved.at(-1)).not.toBe(0);
  }, 20_000);

  it.skipIf(!chromiumAvailable)("접히는 카드: 화면 밖 위의 카드가 펴진 만큼 누른 카드가 접혀 전체 높이가 그대로여도 읽던 글이 제자리다 (#8095)", async () => {
    // 2번째 줄의 카드(화면 위 밖)와 14번째 줄의 카드(화면 안)가 한 프레임에 서로 바뀐다. 13번째 줄은 그 사이에 있다.
    for (const kind of ["plain", "virtual"] as const) {
      const pair = await foldScene({ kind, cards: [{ row: 2, open: false }, { row: 14, open: true }], top: 500, watch: 13, steps: ["unfold:2+fold:14", "rest", "fold:2+unfold:14"] });
      expect(pair, kind).toMatchObject({ moved: [0, 0, 0], above: [true, false, true, false] });
    }
  });

  /**
   * 맨 아래에 붙은 채 마지막 줄의 카드가 접히고 펴진다. 가상 목록의 위쪽 보정(`virtualFixing` 과 같은 모형)은 이 모듈**보다 늦게** 건다: 진짜 목록은 다시
   * 그려질 때 관찰자를 새로 걸어, 그 보정(rAF)이 이 모듈의 다시 확인보다 뒤에 돈다. 돌려주는 값은 그려진 프레임마다의 바닥 거리 가운데 가장 큰 값이다.
   */
  const foldAtBottom = (options: { announce: boolean; then?: "wheelUp" }) =>
    page.evaluate(async ({ announce, then }) => {
      const lab = window.__lab;
      const { HOLD_BELOW_ATTRIBUTE, FOLD_HOLD_MS, foldInPlace, holdScrollPosition, virtualListHold } = window.__scrollHold;
      lab.build({ kind: "virtual", rows: 40, hold: false });
      const box = document.getElementById("box") as HTMLElement;
      const list = box.querySelector('[data-testid="virtuoso-item-list"]') as HTMLElement;
      const last = list.lastElementChild as HTMLElement;
      const card = document.createElement("div");
      card.className = "fold-card";
      card.setAttribute(HOLD_BELOW_ATTRIBUTE, "");
      last.classList.add("tall");
      last.append(card);
      box.scrollTop = box.scrollHeight;
      const hold = holdScrollPosition(box, virtualListHold(() => 0));
      let prevTop = box.scrollTop;
      let prevHeight = list.offsetHeight;
      let up = false;
      box.addEventListener("scroll", () => {
        up = box.scrollTop < prevTop;
        prevTop = box.scrollTop;
      });
      const correct = () => {
        const change = list.offsetHeight - prevHeight;
        prevHeight = list.offsetHeight;
        if (change !== 0 && up) box.scrollTop += change;
      };
      new ResizeObserver(() => requestAnimationFrame(correct)).observe(list);
      await new Promise((done) => setTimeout(done, 200));
      const gap = () => Math.round(box.scrollHeight - box.scrollTop - box.clientHeight);
      const painted = async (until: number) => {
        const gaps: number[] = [];
        while (performance.now() < until) {
          await lab.frames(1);
          await new Promise((done) => setTimeout(done, 0));
          gaps.push(gap());
        }
        return Math.max(...gaps);
      };
      const turn = (folded: boolean) => {
        if (announce) foldInPlace(card);
        card.classList.toggle("folded", folded);
      };
      turn(true);
      if (then === "wheelUp") {
        await lab.frames(6);
        box.dispatchEvent(new WheelEvent("wheel", { deltaY: -90 }));
        box.scrollTop -= 90;
        await lab.frames(4);
        hold.stop();
        return { fold: gap(), unfold: 0 };
      }
      // 붙드는 시간이 지나도 목록이 아직 움직이는 중이면(느린 기기) 놓지 않는다: 프레임마다 위쪽 줄이 바뀌다가 멎고, 그 뒤에 늦은 보정이 온다.
      const until = performance.now() + FOLD_HOLD_MS + 200;
      let fold = 0;
      for (let tall = true; performance.now() < until; tall = !tall) {
        list.children[30].classList.toggle("grow-120", tall);
        fold = Math.max(fold, await painted(performance.now() + 1));
      }
      await lab.frames(1);
      box.scrollTop -= 90;
      fold = Math.max(fold, await painted(performance.now() + FOLD_HOLD_MS));
      turn(false);
      const unfold = await painted(performance.now() + FOLD_HOLD_MS + 200);
      hold.stop();
      return { fold, unfold };
    }, options);

  it.skipIf(!chromiumAvailable)("가상 목록: 재기 전의 여백만 걷혀 글이 한 화면에 들어오면 바닥이다 — 그 뒤 글이 몰려와도 따라간다", async () => {
    const steps = ["measured:0", "growLast:400"];
    // 어림 여백 탓에 넘치는 동안은 바닥이 아니다. 줄의 크기는 그대로이고 여백만 걷히므로, 안쪽 크기만 보면 그 뒤로도 「위를 읽는 중」으로 남아 맨 위에 붙들었다.
    const held = await scene({ kind: "virtual", rows: 7, hold: true, unmeasured: true, startTop: 0, steps });
    expect(held.gap).toBeLessThanOrEqual(1);
    expect(held.scrollTop).toBe(350);
  });

  it.skipIf(!chromiumAvailable)("접히는 카드: 맨 아래에서 접히고 펴지는 동안 가상 목록이 늦게 한 번 더 올려도 모든 프레임이 바닥이다 (#8095)", async () => {
    expect(await foldAtBottom({ announce: true })).toEqual({ fold: 0, unfold: 0 });
    // 대조: 알리지 않으면 목록의 보정이 그대로 남아 바닥을 떠난다.
    expect((await foldAtBottom({ announce: false })).fold).toBeGreaterThan(64);
    // 접히는 동안 사람이 위로 굴리면 바닥으로 되돌리지 않는다.
    expect((await foldAtBottom({ announce: true, then: "wheelUp" })).fold).toBe(90);
  }, 20_000);
});
