import { onDensity } from "./density";
import { buildPerchMesh, createPerchMotion, headShift, pointWarp, PERCH_H, PERCH_PAD, PERCH_W, warpPerch, type PerchPose } from "./perchMotion";

// =============================================================================
// 걸터앉은 코메토를 그리는 쪽 (#8097). 앉은 그림(<img>)을 WebGL 한 장에 옮겨 부위마다 휘고, 눈 층은 DOM 그대로 두어
// 머리와 같은 순간에 옮긴다. 첫 장을 그린 뒤에야 <img>를 감추므로, WebGL이 없거나 끊기면 멈춘 그림이 그대로 선다.
// 첫 화면을 기다리게 하지 않으려고 부품이 뜬 뒤에 따로 받는다(ComettoPerch).
// =============================================================================

/** 얼굴 창(눈 층)의 자리: 그림 칸. entryScene.css의 .entry-cometto-gaze와 같은 값이다. */
const GAZE = { x: 0.0694 * PERCH_W, y: 0.243 * PERCH_H, w: 0.3853 * PERCH_W, h: 0.3732 * PERCH_H };
/** 천천히 흔들리는 동안은 초당 30 ~ 40장, 눈 · 발이 빠른 때만 60장. 늘 60장이면 처리 장치를 두 배 가까이 쓴다. */
const SLOW_FRAME_S = 0.024;
const QUICK_FRAME_S = 0.0145;
const MAX_FRAME_S = 0.05;
/** 꼬리와 모자의 반짝임: 한 번 도는 때와 켜지기 시작하는 자리. */
const SPARK_S = 5.3;
const SPARK_FROM = 0.62;

const VERTEX = `#version 300 es
in vec2 at; in vec2 uv; uniform vec2 low; uniform vec2 size; out vec2 tex;
void main() { tex = uv; vec2 p = (at - low) / size; gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0); }`;
const FRAGMENT = `#version 300 es
precision mediump float; in vec2 tex; uniform sampler2D art; out vec4 color;
void main() { color = texture(art, tex); }`;

function createPainter(canvas: HTMLCanvasElement, art: HTMLImageElement): ((pose: PerchPose) => void) | null {
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: true, powerPreference: "low-power" });
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [kind, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(kind);
    if (!program || !shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);

  const mesh = buildPerchMesh();
  const at = new Float32Array(mesh.count * 2);
  const attribute = (name: string, data: Float32Array, usage: number) => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, usage);
    const slot = gl.getAttribLocation(program, name);
    gl.enableVertexAttribArray(slot);
    gl.vertexAttribPointer(slot, 2, gl.FLOAT, false, 0, 0);
    return buffer;
  };
  attribute("uv", mesh.uv, gl.STATIC_DRAW);
  const moving = attribute("at", at, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.index, gl.STATIC_DRAW);
  gl.uniform2f(gl.getUniformLocation(program, "low"), -PERCH_PAD, -PERCH_PAD);
  gl.uniform2f(gl.getUniformLocation(program, "size"), PERCH_W + PERCH_PAD * 2, PERCH_H + PERCH_PAD * 2);

  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, art);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  return (pose) => {
    warpPerch(mesh.rest, pose, at);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindBuffer(gl.ARRAY_BUFFER, moving);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, at);
    gl.drawElements(gl.TRIANGLES, mesh.index.length, gl.UNSIGNED_SHORT, 0);
  };
}

export interface PerchParts {
  /** 코메토의 상자. 그리기 시작하면 data-live가 선다. */
  box: HTMLElement;
  canvas: HTMLCanvasElement;
  art: HTMLImageElement;
  gaze: HTMLElement;
  sparks: readonly HTMLElement[];
}

/** 움직임을 시작하고, 멈추는 함수를 돌려준다. */
export async function startPerch({ box, canvas, art, gaze, sparks }: PerchParts, signal: AbortSignal): Promise<void> {
  await art.decode().catch(() => undefined);
  if (signal.aborted || art.naturalWidth === 0) return;
  const paint = createPainter(canvas, art);
  if (!paint) return;

  const motion = createPerchMotion();
  let unit = 1;
  const measure = () => {
    unit = box.clientHeight / PERCH_H;
    const scale = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round((PERCH_W + PERCH_PAD * 2) * unit * scale));
    canvas.height = Math.max(1, Math.round((PERCH_H + PERCH_PAD * 2) * unit * scale));
  };
  const anchors = sparks.map((spark) => pointWarp(spark.offsetLeft / (box.clientHeight / PERCH_H), spark.offsetTop / (box.clientHeight / PERCH_H)));
  const [faceX, faceY] = [GAZE.x + GAZE.w / 2, GAZE.y + GAZE.h * 0.625];

  let glow = 0;
  const place = (pose: PerchPose, dt: number) => {
    glow += dt;
    const [hx, hy] = headShift(pose, faceX, faceY);
    // 창의 가장자리로 갈수록 두 눈이 조금 좁아진다: 납작한 종이가 밀리는 느낌을 지운다.
    const narrow = 1 - Math.abs(pose.gaze.x) * 0.9;
    gaze.style.transform = `translate(${((hx + pose.gaze.x * GAZE.w) * unit).toFixed(2)}px, ${((hy + pose.gaze.y * GAZE.h) * unit).toFixed(2)}px) rotate(${pose.head.turn.toFixed(4)}rad) scaleX(${narrow.toFixed(4)})`;
    const eyes = gaze.lastElementChild;
    if (eyes instanceof HTMLElement) eyes.style.transform = pose.lid > 0 ? `scaleY(${(1 - pose.lid * 0.94).toFixed(3)})` : "";
    sparks.forEach((spark, n) => {
      const [dx, dy] = anchors[n](pose);
      spark.style.transform = `translate(${(dx * unit).toFixed(2)}px, ${(dy * unit).toFixed(2)}px)`;
      // 세 점이 엇갈려 켜졌다 꺼진다. CSS 반복으로 두면 그것만으로 화면을 초당 120장 다시 합친다.
      const turn = (glow / SPARK_S + n * 0.36) % 1;
      spark.style.opacity = turn < SPARK_FROM ? "0" : Math.sin(((turn - SPARK_FROM) / (1 - SPARK_FROM)) * Math.PI).toFixed(2);
    });
  };

  let frame = 0;
  let last = 0;
  let seen = true;
  let quick = false;
  const draw = (now: number) => {
    frame = requestAnimationFrame(draw);
    const dt = last === 0 ? 0 : (now - last) / 1000;
    if (last !== 0 && dt < (quick ? QUICK_FRAME_S : SLOW_FRAME_S)) return;
    last = now;
    const pose = motion.step(Math.min(MAX_FRAME_S, dt), box.dataset.expression === "idle");
    quick = pose.quick;
    paint(pose);
    place(pose, Math.min(MAX_FRAME_S, dt));
    box.dataset.live = "";
  };
  const sync = () => {
    cancelAnimationFrame(frame);
    last = 0;
    if (seen && !document.hidden) frame = requestAnimationFrame(draw);
  };
  const attend = (event: Event) => {
    if (event.target instanceof HTMLInputElement) motion.attend();
  };
  const lost = () => stop();

  const resized = new ResizeObserver(measure);
  resized.observe(box);
  onDensity(measure, signal);
  const watcher = new IntersectionObserver((entries) => {
    seen = entries[entries.length - 1]?.isIntersecting ?? true;
    sync();
  });
  watcher.observe(box);
  document.addEventListener("visibilitychange", sync);
  document.addEventListener("focusin", attend);
  document.addEventListener("input", attend);
  canvas.addEventListener("webglcontextlost", lost);
  function stop() {
    cancelAnimationFrame(frame);
    resized.disconnect();
    watcher.disconnect();
    document.removeEventListener("visibilitychange", sync);
    document.removeEventListener("focusin", attend);
    document.removeEventListener("input", attend);
    canvas.removeEventListener("webglcontextlost", lost);
    delete box.dataset.live;
    for (const part of [gaze, gaze.lastElementChild, ...sparks]) if (part instanceof HTMLElement) part.style.transform = "";
    for (const spark of sparks) spark.style.opacity = "";
  }
  signal.addEventListener("abort", stop, { once: true });
  measure();
  if (document.activeElement instanceof HTMLInputElement) motion.attend();
}
