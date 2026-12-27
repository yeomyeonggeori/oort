import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";

// =============================================================================
// 터미널의 글꼴과 칸의 크기 (#8091, ADR-0190 증보 2026-12-26). 대화 옆 · 「작업」의 격자 · 로그인 창 · 남의 화면 보기가 함께 쓴다.
//
// 칸은 어떤 글꼴이든 같은 크기다(기본 7.5 × 21, 글자 크기 설정의 배율을 따른다). 글꼴마다 글자의 폭과 높이가 다르므로 자리(`.term-type`)가 부르는
// 글꼴을 재서, 그 칸에 맞는 글자 크기와 줄 높이를 xterm에 준다. 글꼴의 이름과 부르는 차례는 terminal.css가 정한다.
//
// 캔버스가 아니라 **그려서** 잰다. 맥의 웹뷰는 캔버스에서 사람이 설치한 글꼴을 찾지 못하고 다른 글꼴의 폭을 낸다(글을 그릴 때는 찾는다). xterm은
// 캔버스로 재므로, 설정에서 D2Coding을 고르면 글자는 7.5px인데 칸은 9.3px이 되어 글자 사이가 벌어졌다. `openTerminal`이 xterm도 그려서 재게 한다.
// =============================================================================

/** 칸의 폭과 줄 높이. `.term-type`의 글자 크기를 1로 친 값이다: 15px에서 7.5와 21. */
const CELL_WIDTH = 0.5;
const CELL_HEIGHT = 1.4;

/** 상자 글꼴의 █은 글자 크기의 0.52배까지 칠한다. 글자가 그보다 넓은 글꼴에서는 이웃한 칸 사이가 벌어지므로 1.2배로 넓힌 것을 부른다. */
const BOX_REACH = 0.52;

/** 고정폭이 아닌 글꼴은 W가 아주 넓다. 칸에 다 맞추면 글자가 읽기 어렵게 작아지므로, 여기까지만 줄이고 칸을 넓힌다. */
const WIDEST = 0.65;

/** 글꼴을 기다리는 가장 긴 시간. 그보다 늦으면 이 기기의 글꼴로 먼저 열고, 온 뒤에 다시 잰다. */
const FONT_WAIT_MS = 300;

/** 이어 쓴 글자의 수. xterm이 재는 방법과 같다: 화면의 폭은 정수로 떨어지므로 길게 써서 나눈다. */
const REPEAT = 32;

/** terminal.css가 지은 이름의 앞머리. */
const OURS = "Term ";

interface Sample {
  text: string;
  bold: boolean;
}

/** 부르고 재는 글자. 라틴(xterm이 재는 글자) · 한글 · 세로줄 · 프롬프트의 그림이 저마다 다른 글꼴에서 온다. */
const LATIN = "W";
const HANGUL = String.fromCodePoint(0xd55c);
const BOX = String.fromCodePoint(0x2502);
const ICON = String.fromCodePoint(0xf126);
const SAMPLES: readonly Sample[] = [LATIN, HANGUL, BOX, ICON].flatMap((text) => [{ text, bold: false }, { text, bold: true }]);

/** 글자를 자리 안에 잠깐 그려서 한 글자의 폭과 줄 높이를 잰다. 화면에는 보이지 않는다(terminal.css `.term-ruler`). */
function draw(surface: HTMLElement, fontFamily: string, fontSize: number, samples: readonly Sample[]) {
  const ruler = document.createElement("div");
  ruler.className = "term-ruler";
  ruler.style.setProperty("font-family", fontFamily);
  ruler.style.setProperty("font-size", `${fontSize}px`);
  const marks = samples.map(({ text, bold }) => {
    const mark = document.createElement("span");
    mark.style.setProperty("font-weight", bold ? "bold" : "normal");
    mark.textContent = text.repeat(REPEAT);
    return mark;
  });
  ruler.append(...marks);
  surface.append(ruler);
  const sizes = marks.map((mark) => ({ width: mark.getBoundingClientRect().width / REPEAT, height: mark.offsetHeight }));
  ruler.remove();
  return sizes;
}

/**
 * 자리가 부르는 글꼴의 차례. `wide`는 폭이 넓은 글꼴과 함께 쓰는 상자와 그림이다. 고른 글꼴(`--font-user-mono`)은 이름 뒤에 시스템 고정폭이 붙은 한
 * 덩이로 온다. 맥에서는 시스템 고정폭이 한글까지 그려서 그 뒤에 적은 것에는 차례가 오지 않으므로, 채우는 글꼴(그림 · 한글)을 고른 글꼴 바로 뒤로
 * 옮긴다. 이름은 다시 따옴표로 감싼다: 맥의 웹뷰는 계산된 값에서 따옴표를 벗기는데, 숫자로 시작하는 이름은 벗은 채로는 잘못된 값이다.
 */
function stack(surface: HTMLElement, wide: boolean): string {
  const [, letters, ...rest] = getComputedStyle(surface).fontFamily.split(",").map((name) => name.trim().replaceAll('"', ""));
  const [box, icons] = wide ? ["Term Box Wide", "Term Icons Wide"] : ["Term Box", "Term Icons"];
  return [box!, letters!, icons!, "Term KR", ...rest.filter((name) => !name.startsWith(OURS))]
    .map((name) => (/^(ui-)?monospace$/.test(name) ? name : `"${name}"`))
    .join(", ");
}

/** 터미널마다 마지막에 입힌 것. 잰 값까지 같으면 다시 입히지 않는다(화면을 통째로 다시 그리는 일이다). */
const worn = new WeakMap<Terminal, string>();

/**
 * 자리가 부르는 글꼴을 재서 터미널에 입힌다. 자리가 아직 그려지지 않아 잴 수 없으면 거짓이고 터미널은 그대로다. 줄 수와 칸 수는 부른 쪽이 맞춘다.
 */
export function applyTerminalType(terminal: Terminal, surface: HTMLElement): boolean {
  const asked = Number.parseFloat(getComputedStyle(surface).fontSize);
  const em = draw(surface, stack(surface, false), 100, [{ text: LATIN, bold: false }])[0]!.width / 100;
  if (!(asked > 0) || !(em > 0)) return false;
  const fontFamily = stack(surface, em > BOX_REACH);
  const fontSize = (asked * CELL_WIDTH) / Math.min(em, WIDEST);
  const drawn = draw(surface, fontFamily, fontSize, SAMPLES);
  // 줄은 px로 떨어지게 맞춘다(1배 · 2배 화면. 1.25배 같은 배율에서는 화면의 점에 맞추느라 꼭 떨어지지는 않는다). xterm은 줄을 모두 더한 높이를 px로
  // 반올림한 뒤 줄 수로 나눠 한 줄의 높이로 삼는다: 줄이 반 px로 끝나면 그 셈에서 한 줄이 모자라, 끝난 출력의 첫 줄이 밀려나거나 자리의 폭만 바꿔도
  // 줄 수가 흔들린다.
  // xterm은 글자의 높이를 화면의 점으로 올린 뒤 이 값을 곱하고 내린다. 셈의 끝자리 때문에 한 점이 빠지지 않게 아주 조금 더한다: 반 점쯤 더하면 1배
  // 화면에서 연 터미널을 2배 화면으로 옮길 때 줄이 반 px 높아져 맨 아래 줄이 잘린다. 1보다 작은 값은 받지 않으므로(예외를 던진다), 글자가 줄보다
  // 높은 글꼴에서는 줄이 글자만큼 높아진다.
  const dots = window.devicePixelRatio || 1;
  const lineHeight = Math.max(1, (Math.round(Math.round(asked * CELL_HEIGHT) * dots) + 0.1) / Math.ceil(drawn[0]!.height * dots));
  const wear = JSON.stringify([fontFamily, fontSize, lineHeight, drawn.map(({ width }) => width)]);
  if (worn.get(terminal) === wear) return true;
  worn.set(terminal, wear);
  const { options } = terminal;
  // xterm은 글자마다 폭을 한 번 재서 기억하고, 글꼴의 이름이나 크기가 바뀔 때만 버린다. 늦게 온 글꼴은 이름이 그대로라서 한 번 바꿨다 되돌린다.
  options.fontFamily = "monospace";
  options.fontSize = fontSize;
  options.lineHeight = lineHeight;
  options.fontFamily = fontFamily;
  return true;
}

/**
 * 줄 수와 칸 수를 자리에 맞춘다. 칸 수는 늘 짝수다: 칸의 폭이 7.5px이라 홀수면 전체 폭이 반 px로 끝나고, xterm은 그 폭을 정수로 올리느라 글자마다
 * 0.01px쯤씩 사이를 벌린다. 그것이 줄마다 다르게 쌓여 표의 세로줄이 화면의 점 하나만큼 어긋난다.
 */
export function fitTerminal(terminal: Terminal, fit: FitAddon): void {
  const size = fit.proposeDimensions();
  // 배치 중인 자리에서는 답이 없거나 수가 아니다.
  if (!size || !(size.cols > 0) || !(size.rows > 0)) return;
  terminal.resize(size.cols - (size.cols % 2), size.rows);
}

/**
 * 자리가 부르는 글꼴을 불러 다 올 때까지 기다린다. 글자마다 따로 부른다: 묶어서 부르면 이 기기에 없는 글꼴 하나 때문에 나머지가 오기 전에
 * 실패로 끝난다. 상자와 그림은 폭을 재기 전이라 어느 것이 쓰일지 모르므로 둘 다 부른다(상자는 같은 파일이라 한 번만 받는다). `arrived`는 글자마다
 * 그 글꼴이 오면 불린다.
 */
export async function loadTerminalFonts(surface: HTMLElement, arrived: () => void = () => undefined): Promise<void> {
  if (!document.fonts?.load) return;
  const { fontSize } = getComputedStyle(surface);
  await Promise.allSettled(
    [false, true].flatMap((wide) =>
      SAMPLES.map(({ text, bold }) => document.fonts.load(`${bold ? "bold " : ""}${fontSize} ${stack(surface, wide)}`, text).then(arrived))
    )
  );
}

/** 터미널을 열기 전에 글꼴을 기다린다. 늦으면 기다리지 않는다. */
export function terminalFontsReady(surface: HTMLElement): Promise<void> {
  return Promise.race([loadTerminalFonts(surface), new Promise<void>((done) => setTimeout(done, FONT_WAIT_MS))]);
}

/**
 * 자리의 글꼴이 바뀔 수 있을 때마다 `changed`를 부른다: 부른 글꼴이 하나 왔을 때, 설정에서 글꼴이나 글자 크기를 바꿨을 때(터미널은 설정 옆에도 서
 * 있다). 다 오기를 기다리지 않는다: 온 글꼴로 글이 바로 바뀌므로, 다른 파일 하나가 늦거나 멈추면 그동안 칸이 글자와 어긋나 표가 틀어진다. 정말
 * 달라졌는지는 `applyTerminalType`이 재서 안다. 돌려주는 것은 그만두는 함수다.
 */
export function watchTerminalType(surface: HTMLElement, changed: () => void): () => void {
  let watching = true;
  const load = () =>
    void loadTerminalFonts(surface, () => {
      if (watching) changed();
    });
  const asked = () => {
    const { fontFamily, fontSize } = getComputedStyle(surface);
    return `${fontSize} ${fontFamily}`;
  };
  let last = asked();
  const settings = new MutationObserver(() => {
    const now = asked();
    if (now === last) return;
    last = now;
    changed();
    load();
  });
  settings.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-font-mono", "data-font-size"] });
  load();
  return () => {
    watching = false;
    settings.disconnect();
  };
}

/**
 * 터미널을 상자에 연다. xterm은 캔버스가 없는 브라우저에서는 글을 그려서 폭을 잰다. 여는 동안만 캔버스를 감춰 그 길을 타게 한다(까닭은 머리말).
 */
export function openTerminal(terminal: Terminal, host: HTMLElement): void {
  const canvas = Object.getOwnPropertyDescriptor(globalThis, "OffscreenCanvas");
  if (canvas?.configurable) Object.defineProperty(globalThis, "OffscreenCanvas", { configurable: true, value: undefined });
  try {
    terminal.open(host);
  } finally {
    if (canvas?.configurable) Object.defineProperty(globalThis, "OffscreenCanvas", canvas);
  }
}
