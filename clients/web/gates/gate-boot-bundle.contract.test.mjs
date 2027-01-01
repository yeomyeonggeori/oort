import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(readFileSync(resolve(WEB_ROOT, "package.json"), "utf8"));

const LAZY = [
  "common.galleryTabs.narrow580", "Some screens are still in Korean.", "settings-drag-region", "ai-hub-title-row",
  "add-channel-member-dialog", "agent-invite-dialog",
  "memory-browser-list-pane", "onboarding-flow", "local-terminal-start-label", "work-panel-wide", "team-expressions",
  "projects-route", "hosted-agent-wizard", "data-qr-modules", "invite-card-preview", "data-cometto-sprite", "data-assistant-sheet", "data-voice-open", "get-app-window",
  "thread-landing-missing", "agent-work-panel-ledger-error", "terminal-dock-console", "image-lightbox-stage", "picker-react",
  "schedule-dialog-preview", "remind-dialog-preview", "set-status-dialog", "pause-until-dialog", "workspace-leave-dialog",
  "agent-invite-evict-confirm", "decision-stage-scrim", "agent-profile-form", "add-workspace-join-form", "channel-member-now",
  "appearance-suggest-proposed", "ai-connect-card-only-me", "update-card-progress",
  "pin-list-excerpt", "channel-browse-dialog", "create-channel-dialog", "new-dm-dialog", "rename-channel-dialog",
  "channel-memory-dialog", "channel-preview-locked", "agent-payload-withheld", "artifact-diff-raw",
  "attachment-image-reserve", "unfurl-globe", "memory-receipt-digest", "memory-proposal-kind",
  "missed-summary-older", "start-card-ai-action", "data-listbox-group-header", "jpeg-app1-other",
];
const SIGNED_IN = ["workspace-switching-list-skeleton", "surface-unavailable-route"];

/** 결정론적 고엔트로피 문자열(gzip으로도 거의 줄지 않는다). */
function incompressibleText(approxBytes) {
  let out = "";
  for (let i = 0; out.length < approxBytes; i += 1) out += createHash("sha256").update(`boot-${i}`).digest("base64");
  return out;
}

const healthy = {
  "index-main.js": `export const boot = () => import("./shell-1.js");`,
  "shared-1.js": `export const shared = 1;`,
  "shell-1.js": `import { shared } from "./shared-1.js"; export const shell = "sidebar-channel-pane timeline-inset ${SIGNED_IN.join(" ")}" + shared;`,
  "rest-1.js": `export const rest = ${JSON.stringify(LAZY.join(" "))};`,
};

/** 터미널의 글꼴 셋과 그것을 부르는 CSS, 라이선스 글. 값이 `null`이면 그 파일을 두지 않는다. */
const fonts = {
  "D2Coding-Regular-1.woff2": "regular",
  "D2Coding-Bold-1.woff2": "bold",
  "TermBox-1.woff2": "box",
  "D2Coding-OFL.txt": "SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007",
  "terminal-1.css": "@font-face{src:url(/assets/TermBox-1.woff2)}",
  "shell-1.css": ".app-shell{display:grid}",
};
const PRECACHED = ["/index.html", "/assets/index-main.js", "/assets/shell-1.js", "/assets/shell-1.css", "/assets/rest-1.js"];

function run(chunks, precached = PRECACHED) {
  const dir = mkdtempSync(resolve(tmpdir(), "momo-boot-bundle-gate-"));
  try {
    mkdirSync(resolve(dir, "assets"), { recursive: true });
    writeFileSync(resolve(dir, "index.html"), `<script type="module" crossorigin src="/assets/index-main.js"></script>`);
    writeFileSync(resolve(dir, "sw.js"), `const SHELL_ASSETS = ${JSON.stringify(precached)};`);
    for (const [name, content] of Object.entries({ ...fonts, ...chunks })) if (content !== null) writeFileSync(resolve(dir, "assets", name), content);
    return spawnSync(process.execPath, ["gates/gate-boot-bundle.mjs"], {
      cwd: WEB_ROOT, encoding: "utf8", env: { ...process.env, DIST: dir },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("boot bundle gate contract (#8029)", () => {
  it("is wired in package.json", () => {
    expect(packageJson.scripts["gate:boot-bundle"]).toBe("npm run build && node gates/gate-boot-bundle.mjs");
  });

  it("passes when the sign-in graph, the channel graph and the lazy screens are apart", () => {
    const res = run(healthy);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("예산 411.0 KB, 청크 1개");
    expect(res.stdout).toContain("예산 1013.8 KB, 청크 3개");
  });

  it.each([
    ["the sign-in graph", { "index-main.js": `import { big } from "./big-1.js"; export const boot = () => import("./shell-1.js");` }, 640_000, "첫 묶음(로그인) gzip"],
    ["the channel graph", { "shell-1.js": `import { big } from "./big-1.js"; export const shell = "sidebar-channel-pane timeline-inset ${SIGNED_IN.join(" ")}";` }, 1_600_000, "채널까지 gzip"],
  ])("fails when %s outgrows its budget through a static import", (_what, change, bytes, message) => {
    const res = run({ ...healthy, ...change, "big-1.js": `export const big = "${incompressibleText(bytes)}";` });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(message);
    expect(res.stderr).toContain("넘는다");
  });

  it.each([
    ["the service worker precaches a font", {}, [...PRECACHED, "/assets/TermBox-1.woff2"], "터미널을 열기 전에 글꼴을 받게 된다"],
    ["the stylesheet on the way to the channel names a font", { "shell-1.css": fonts["terminal-1.css"] }, PRECACHED, "터미널을 열기 전에 글꼴을 받게 된다(/assets/shell-1.css)"],
    ["a font is inlined as data:, which the CSP refuses", { "terminal-1.css": "@font-face{src:url(data:font/woff2;base64,d09GMgAB)}" }, PRECACHED, "배포본의 CSP가 막는다"],
    ["the small font never became a file", { "TermBox-1.woff2": null }, PRECACHED, "assetsInlineLimit"],
    ["a fourth font ships", { "Other-1.woff2": "other" }, PRECACHED, "터미널의 셋"],
    ["the license stays behind", { "D2Coding-OFL.txt": null }, PRECACHED, "라이선스 글"],
    ["the license is the app's own index page", { "D2Coding-OFL.txt": "<!doctype html>" }, PRECACHED, "라이선스 글"],
  ])("fails when %s (#8091)", (_what, change, precached, message) => {
    const res = run({ ...healthy, ...change }, precached);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(message);
  });

  it("fails when the service worker leaves behind what must open offline", () => {
    const res = run(healthy, PRECACHED.filter((path) => path !== "/assets/rest-1.js"));
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("스레드 판(rest-1.js)을 서비스 워커가 미리 받지 않는다");
  });

  it("fails when the shell itself is linked into the sign-in graph", () => {
    const res = run({ ...healthy, "index-main.js": `import "./shell-1.js";` });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("이 첫 묶음에 있다");
  });

  it.each(LAZY)("fails when %s is on the way to the channel, and when it is nowhere", (marker) => {
    const leaked = run({ ...healthy, "shared-1.js": `export const shared = ${JSON.stringify(marker)};` });
    expect(leaked.status).toBe(1);
    expect(leaked.stderr).toContain("채널까지 가는 길(shared-1.js)에 있다");
    const gone = run({ ...healthy, "rest-1.js": `export const rest = ${JSON.stringify(LAZY.filter((other) => other !== marker).join(" "))};` });
    expect(gone.status).toBe(1);
    expect(gone.stderr).toContain("어느 청크에도 없다");
  });

  it.each(SIGNED_IN)("fails when %s is in the sign-in graph, and when it is nowhere", (marker) => {
    const leaked = run({ ...healthy, "index-main.js": `import { shared } from "./shared-1.js"; export const boot = () => import("./shell-1.js");`, "shared-1.js": `export const shared = ${JSON.stringify(marker)};` });
    expect(leaked.status).toBe(1);
    expect(leaked.stderr).toContain("로그인 화면이 기다리는 첫 묶음(shared-1.js)에 있다");
    const gone = run({ ...healthy, "shell-1.js": healthy["shell-1.js"].replace(marker, "") });
    expect(gone.status).toBe(1);
    expect(gone.stderr).toContain("어느 청크에도 없다");
  });
});
