import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CUSTOMIZE_MAP } from "@momo/core/design/customizeMap";
import { titlebarDragProps } from "./sidebarPane";

// =============================================================================
// 데스크탑 셸이 이 번들에 해 줘야 하는 것들 (#2671, #2676).
//
// 같은 번들이 브라우저와 Tauri 셸에서 돈다. 아래 동작은 번들만으로는 서지 않고
// 셸 설정(`clients/desktop/src-tauri`)이 받쳐 줘야 한다. 셸 설정이 빠져도 번들
// 시험은 초록이고 앱 안에서만 조용히 죽는다. 그래서 이 시험이 셸 설정을 읽는다.
//
// 1. 창 끌기. `titlebarDragProps(true)`가 붙이는 `data-tauri-drag-region`을
//    누르면 Tauri의 drag.js가 `plugin:window|start_dragging`을 부른다. 이
//    명령은 `core:default`(→ `core:window:default`)에 없다. capability가
//    `core:window:allow-start-dragging`을 따로 주지 않으면 거부되고
//    (「window.start_dragging not allowed」) 창은 움직이지 않는다.
// 2. 파일 끌어 놓기. 컴포저(`useComposerDropZone`)와 사이드바 재배치
//    (`sidebarDnd.ts`)는 HTML5 `dragover`/`drop`을 쓴다. Tauri의 기본값
//    `dragDropEnabled: true`에서는 셸의 네이티브 처리기가 모든 끌기를 먼저
//    받아(`tauri://drag-drop`) WKWebView가 HTML5 이벤트를 하나도 쏘지 않는다.
// 3. 알림 플러그인의 부팅 확인(#2676). `tauri-plugin-notification`은 모든
//    페이지에 스크립트를 심어 `window.Notification`을 바꾸고, 문서가 열릴 때
//    `plugin:notification|is_permission_granted`를 한 번 부른다. capability에
//    권한이 없으면 거부되고, 실행할 때마다 처리되지 않은 거부가 하나 남는다.
//    배너 자체는 앱 명령(`src/lib/tauri.ts`의 `notification_*`)으로 나가서
//    이 권한과 무관하다. 그래서 읽기 전용 확인 하나만 준다.
// 4. 신호등과 사이드바 토글의 세로 중심선(#2700). 신호등은 셸이 네이티브로
//    그리고(`trafficLightPosition`), 토글은 이 번들의 `app-titlebar` 줄 가운데
//    선다. 둘은 서로를 모른다. 한쪽만 바뀌면 어긋나고, 번들 시험도 셸 시험도
//    각각은 초록이다. 그래서 여기서 두 값을 한 식으로 묶는다.
// 5. 뒤에서도 도는 페이지(#5660). 실시간 소켓·알림 배너·메뉴 막대 점은 모두 이 번들 안에서 돈다. WebKit의
//    기본값(`suspend`)은 치운 창의 페이지를 몇 분 뒤 멈춘다(실측: 약 4분 뒤 멈춤, 8.6분마다 몇 초만 깸. 최소화·가려진 창도
//    WebKit에는 같은 「보이지 않음」이다). 셸이 `backgroundThrottling: "disabled"`로 만들어야 번들의 실시간이 뒤에서도 산다.
// =============================================================================

const desktopDir = new URL("../../../desktop/src-tauri/", import.meta.url);
const tokensCss = readFileSync(
  fileURLToPath(new URL("../design/tokens.css", import.meta.url)),
  "utf8"
);

function readShellJson(path: string): unknown {
  return JSON.parse(readFileSync(fileURLToPath(new URL(path, desktopDir)), "utf8"));
}

interface Capability {
  windows?: string[];
  permissions?: Array<string | { identifier: string }>;
}

interface TauriWindow {
  label?: string;
  dragDropEnabled?: boolean;
  backgroundThrottling?: string;
  titleBarStyle?: string;
  hiddenTitle?: boolean;
  trafficLightPosition?: { x: number; y: number };
}

interface TauriConf {
  app?: { windows?: TauriWindow[]; security?: { csp?: string } };
}

const capability = readShellJson("capabilities/default.json") as Capability;
const conf = readShellJson("tauri.conf.json") as TauriConf;

function permissionIds(cap: Capability): string[] {
  return (cap.permissions ?? []).map((p) => (typeof p === "string" ? p : p.identifier));
}

describe("데스크탑 셸 계약 (#2671, #2676)", () => {
  it("상단 줄의 드래그 영역은 셸의 start_dragging 권한이 받쳐 준다", () => {
    expect(titlebarDragProps(true)).toEqual({ "data-tauri-drag-region": "" });
    expect(capability.windows).toContain("main");
    expect(permissionIds(capability)).toContain("core:window:allow-start-dragging");
  });

  it("main 창은 파일 끌어 놓기를 HTML5 이벤트로 페이지에 넘긴다", () => {
    const main = conf.app?.windows?.find((w) => (w.label ?? "main") === "main");
    expect(main).toBeDefined();
    // 키가 없으면 Tauri 기본값(true)이다. false여야 컴포저의 onDrop이 불린다.
    expect(main?.dragDropEnabled).toBe(false);
  });

  it("main 창의 페이지는 창이 뒤에 있어도 멈추지 않는다 (#5660)", () => {
    const main = conf.app?.windows?.find((w) => (w.label ?? "main") === "main");
    // 키가 없으면 WebKit 기본값(`suspend`)이다: 치운 창의 실시간과 메뉴 막대 점이 몇 분 뒤 멈춘다.
    expect(main?.backgroundThrottling).toBe("disabled");
  });

  it("알림 플러그인에는 부팅 때 묻는 읽기 전용 확인 하나만 허용한다 (#2676)", () => {
    const notification = permissionIds(capability).filter((p) =>
      p.startsWith("notification:")
    );
    // `notification:default`나 `allow-notify`는 페이지 스크립트가 배너를 띄우거나
    // 권한을 묻게 연다. 앱의 알림은 앱 명령으로 나가므로 그 권한은 필요 없다.
    expect(notification).toEqual(["notification:allow-is-permission-granted"]);
  });
});

describe("전체 화면 상태 읽기 (#4591)", () => {
  it("main 창은 core:default를 든다(전체 화면 읽기와 크기 변화 구독이 거기 있다). 전체 화면을 바꾸는 권한은 주지 않는다", () => {
    const ids = permissionIds(capability);
    expect(ids).toContain("core:default");
    // 페이지는 읽기만 한다: `set_fullscreen`·`set_simple_fullscreen` 같은 쓰기 권한이 한 줄이라도 생기면 붉어진다.
    expect(ids.filter((id) => /fullscreen/.test(id))).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// #2700·#4591 — 신호등 중심선 = 토글 중심선 = 잡기 띠의 가운데
//
// 실측(2026-09-25, macOS 27.0 26A428, tauri-runtime-wry 2.11.4 / tao 0.35.3,
// Retina 2x, `screencapture -l` 창 캡처의 픽셀 경계 ÷ 2), 2026-10-26 #4591에서 이 트리의 디버그
// 빌드로 다시 쟀다:
//   trafficLightPosition.y = 14   → 신호등 원 5.0–19.0pt, 중심 12.0pt
//   trafficLightPosition.y = 21.5 → 신호등 원 12.5–26.5pt, 중심 19.5pt
//   trafficLightPosition.y = 22   → 신호등 원 14.0–26.0pt, 중심 20.0pt
// 점들이 기울기 1로 이어진다: 신호등 중심 = y − 2. tao는 버튼 컨테이너의 높이를
// 「버튼 높이 + y」로 늘릴 뿐 버튼의 y를 직접 두지 않으므로, 이 2pt는 설정이
// 아니라 AppKit 배치에서 나온 값이다. OS가 신호등을 다시 그리면 다시 잰다.
//
// 토글: `app-titlebar`는 border-box 높이 `--spacing-control-lg`(40)이고 아래 테두리가 없다(#4591).
// 내용 상자가 40px이고 `align-items: center`라 토글 중심은 20.0px, 곧 잡기 띠의 가운데다. 예전에는 투명
// 1px 테두리가 내용 상자를 39로 줄여 토글과 신호등이 19.5(띠 가운데보다 0.5pt 위)에서 만났다. 그때
// 허용 오차 1pt는 그 어긋남도 통과시켰다: 이제 띠 가운데에 맞추므로 0.25pt로 조인다(y 21.5로 되돌리면
// 이 시험이 붉어진다). 수정 전(y=14)에는 7.5pt 어긋나 있었다(owner 스크린샷과 같은 모양).
// -----------------------------------------------------------------------------

/** 신호등 중심 − `trafficLightPosition.y` (pt). 음수 = 중심이 y보다 위. 위 실측. */
const LIGHT_CENTER_MINUS_Y = -2;

function pxToken(name: string): number {
  const match = tokensCss.match(new RegExp(`${name}:\\s*(\\d+(?:\\.\\d+)?)px;`));
  if (!match) throw new Error(`${name} not found in tokens.css`);
  return Number(match[1]);
}

function utilityBlock(name: string): string {
  const start = tokensCss.indexOf(`@utility ${name} {`);
  if (start < 0) throw new Error(`@utility ${name} not found`);
  const end = tokensCss.indexOf("\n}", start);
  return tokensCss.slice(start, end);
}

describe("타이틀바 신호등과 사이드바 토글의 세로 정렬 (#2700)", () => {
  const main = conf.app?.windows?.find((w) => (w.label ?? "main") === "main");
  const titlebar = utilityBlock("app-titlebar");

  it("신호등이 웹 콘텐츠 위에 떠 있는 Overlay 타이틀바다", () => {
    // Overlay가 아니면 신호등은 네이티브 제목줄 안에 있고 웹 줄은 그 아래에서
    // 시작한다. 아래 정렬 계산이 성립하는 전제다.
    expect(main?.titleBarStyle).toBe("Overlay");
    expect(main?.hiddenTitle).toBe(true);
  });

  it("app-titlebar 줄은 control-lg 높이에 아래 테두리가 없고, 토글은 세로 가운데", () => {
    expect(titlebar).toMatch(/block-size:\s*var\(--spacing-control-lg\);/);
    // 테두리가 한 줄이라도 있으면 내용 상자가 줄어 토글 중심이 띠 가운데에서 벗어난다.
    expect(titlebar).not.toMatch(/border-block-end|border-bottom|border-block:/);
    expect(titlebar).toMatch(/align-items:\s*center;/);
  });

  it("신호등 중심과 토글 중심(= 띠 가운데)이 0.25pt 안에서 맞는다", () => {
    const rowHeight = pxToken("--spacing-control-lg");
    const toggleCenter = rowHeight / 2;
    const y = main?.trafficLightPosition?.y;
    expect(typeof y).toBe("number");
    const lightsCenter = (y as number) + LIGHT_CENTER_MINUS_Y;
    expect(Math.abs(lightsCenter - toggleCenter)).toBeLessThanOrEqual(0.25);
  });
});

// 5. 셸 IPC 전송로(#2701 R1, 보안 검수 H-1). Tauri 2 의 invoke 는 먼저
//    `fetch(ipc://localhost/<cmd>)`(Windows·Android 는 `http://ipc.localhost`)
//    로 간다. `connect-src` 가 그것을 막으면 콘솔 경고 한 줄과 함께 postMessage
//    JSON 경로로 조용히 내려앉고, 그 경로는 raw 본문(`Uint8Array`)을 싣지 못한다.
//    JSON 인자만 쓰던 명령은 그래도 돌아서 아무도 몰랐고, raw 본문을 쓰는 첫
//    명령(`open_pdf_attachment`)이 출하 번들에서 「expected raw bytes」로 죽었다.
//    이 두 출처는 새 콘텐츠 출처가 아니라 셸 자신의 명령 전송로다.
function cspDirective(csp: string, name: string): string[] {
  const directive = csp
    .split(";")
    .map((part) => part.trim().split(/\s+/))
    .find(([key]) => key === name);
  return directive ? directive.slice(1) : [];
}

describe("셸 IPC 전송로 (#2701 R1)", () => {
  it("출하 CSP 의 connect-src 가 Tauri 커스텀 프로토콜 IPC 를 허용한다", () => {
    const csp = conf.app?.security?.csp ?? "";
    const connect = cspDirective(csp, "connect-src");
    expect(connect).toContain("ipc:");
    expect(connect).toContain("http://ipc.localhost");
  });

  it("IPC 를 연 것 말고는 콘텐츠 출처가 넓어지지 않았다", () => {
    const csp = conf.app?.security?.csp ?? "";
    // 임베드·워커·스크립트 경계는 그대로다. PDF 를 이 경로로 열지 않는 이유가
    // 여기 있다(content.ts PDF 절).
    expect(cspDirective(csp, "frame-src")).toEqual(["'none'"]);
    expect(cspDirective(csp, "object-src")).toEqual(["'none'"]);
    expect(cspDirective(csp, "worker-src")).toEqual(["'none'"]);
    expect(cspDirective(csp, "script-src")).toEqual(["'self'"]);
    expect(cspDirective(csp, "img-src")).toEqual(["'self'", "data:"]);
  });
});

// -----------------------------------------------------------------------------
// #5193 — 메뉴 막대 아이콘: 페이지의 길은 명령 하나뿐이다
//
// 아이콘과 메뉴는 Rust가 만든다(`src/tray.rs`). 페이지는 `tray_status_set` 하나로 상태를 보낼 뿐이다. 그런데 tauri의
// `tray-icon` 기능을 켜면 `core:default`가 품고 있는 `core:tray:default`(「모든 명령」)가 살아난다 — 페이지가 자기
// 상태 항목을 만들고 아이콘·메뉴를 바꿀 수 있게 된다. 그래서 capability가 `core:tray` 명령을 하나도 빠짐없이 막는다.
// 셸 시험(`shell_contract.rs`)이 tauri 자신의 해석기로 같은 것을 재고, 이 시험은 CI가 도는 웹 쪽에서 파일을 읽어 지킨다.
// 명령 목록은 tauri 2.11의 `core:tray`다. 이 목록에 없는 명령이 새로 생기면 셸 시험이 붉어진다(목록을 매니페스트에서 읽는다).
// -----------------------------------------------------------------------------

const TRAY_PLUGIN_COMMANDS = [
  "new",
  "get-by-id",
  "remove-by-id",
  "set-icon",
  "set-menu",
  "set-tooltip",
  "set-title",
  "set-visible",
  "set-temp-dir-path",
  "set-icon-as-template",
  "set-icon-with-as-template",
  "set-show-menu-on-left-click",
];

describe("메뉴 막대 아이콘의 권한 (#5193)", () => {
  const ids = permissionIds(capability);

  it("main 창은 상태 명령 하나를 받는다", () => {
    expect(ids).toContain("allow-tray-status-set");
  });

  it("tauri의 JS 트레이 API(core:tray)는 명령마다 막혀 있고, 허용하는 줄은 하나도 없다", () => {
    const tray = ids.filter((id) => id.startsWith("core:tray:"));
    expect(tray.slice().sort()).toEqual(TRAY_PLUGIN_COMMANDS.map((c) => `core:tray:deny-${c}`).sort());
  });
});

// -----------------------------------------------------------------------------
// #6603 — 설치된 글꼴 이름 목록 명령(`installed_fonts_list`):
// 인자 0개, 이름 문자열만, macOS 로컬 main 웹뷰 전용(`capabilities/fonts.json`).
// -----------------------------------------------------------------------------

interface WebviewCapability extends Capability {
  webviews?: string[];
  platforms?: string[];
  remote?: unknown;
}

describe("설치된 글꼴 목록 명령 계약 (#6603)", () => {
  const fontsCap = readShellJson("capabilities/fonts.json") as WebviewCapability;
  const buildRs = readFileSync(fileURLToPath(new URL("build.rs", desktopDir)), "utf8");
  const installedFontsRs = readFileSync(
    fileURLToPath(new URL("src/installed_fonts.rs", desktopDir)),
    "utf8"
  );

  it("fonts.json은 macOS 로컬 main 웹뷰에만 allow-installed-fonts-list 하나를 연다", () => {
    expect(fontsCap.webviews).toEqual(["main"]);
    expect(fontsCap.windows).toBeUndefined();
    expect(fontsCap.platforms).toEqual(["macOS"]);
    expect(fontsCap.remote).toBeUndefined();
    expect(permissionIds(fontsCap)).toEqual(["allow-installed-fonts-list"]);
  });

  it("default.json은 글꼴 목록 권한을 중복 부여하지 않고, build.rs 매니페스트에 등록돼 있다", () => {
    expect(permissionIds(capability)).not.toContain("allow-installed-fonts-list");
    expect(buildRs).toContain('"installed_fonts_list"');
  });

  it("Rust 명령은 받는 인자 0개이고 이름 · 지원 언어 표지만 담은 닫힌 구조체 목록을 돌려준다", () => {
    expect(installedFontsRs).toContain(
      "pub async fn installed_fonts_list() -> Result<Vec<InstalledFont>, String>"
    );
    expect(installedFontsRs).toContain("pub struct InstalledFont");
    expect(installedFontsRs).toContain("pub name: String");
    expect(installedFontsRs).toContain("pub localized_name: Option<String>");
    expect(installedFontsRs).toContain("pub languages: Vec<String>");
    const prodCode = installedFontsRs.split("#[cfg(test)]")[0] ?? "";
    expect(prodCode).not.toContain("kCTFontURLAttribute");
    expect(prodCode).not.toContain("CFURL");
    expect(prodCode).not.toContain("std::fs");
  });
});

describe("앱 아이콘 명령 계약 (#8158)", () => {
  it("app-icon.json은 macOS 로컬 main 웹뷰에만 명령 다섯을 연다", () => {
    const cap = readShellJson("capabilities/app-icon.json") as WebviewCapability;
    expect(cap.webviews).toEqual(["main"]);
    expect(cap.windows).toBeUndefined();
    expect(cap.platforms).toEqual(["macOS"]);
    expect(cap.remote).toBeUndefined();
    expect(permissionIds(cap)).toEqual([
      "allow-app-icon-read", "allow-app-icon-set", "allow-app-icon-undo", "allow-app-icon-add", "allow-app-icon-made",
    ]);
  });

  it("화면이 고르는 이름과 차례가 셸이 아는 이름과 같다", () => {
    const rust = readFileSync(fileURLToPath(new URL("src/app_icon.rs", desktopDir)), "utf8");
    const body = /pub enum Icon \{([\s\S]*?)\n\}/.exec(rust)?.[1] ?? "";
    const names = [...body.matchAll(/^ {4}([A-Z]\w*),$/gm)].map((hit) => hit[1].toLowerCase());
    expect(names).toEqual([...CUSTOMIZE_MAP.appIcon.shape.options]);
  });
});
