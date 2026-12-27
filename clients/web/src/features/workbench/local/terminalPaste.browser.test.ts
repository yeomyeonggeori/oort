import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { ENGINES } from "@/design/appearance/compileTokensTestKit";
import { buildTerminalPage, launchTerminalBrowsers, openTerminalPage, terminalReady, type TerminalPage } from "@/testkit/terminalPage.browser";

// =============================================================================
// 터미널에 붙여넣은 글이 셸에 닿기까지 (#8091). 진짜 엔진에 띄운 진짜 터미널(도크 · 세션 · xterm)에 붙여넣고, PTY로 나간 글을 그대로
// 진짜 셸의 줄에 넣는다. 클립보드는 시험이 만든 것이라 이 기기의 클립보드에 닿지 않는다. 셸은 임시 홈에서 돌고 기록을 남기지 않는다.
//
// 엔진이 없으면 건너뛴다(`compileTokensTestKit`와 같은 규약).
// =============================================================================

/** 하네스 대신 여는 화면. 셸로 나간 글을 모으고, 처음에 묶음 붙여넣기를 켠다. */
const RECORDING = `
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { openDock } from "./dockState";
import { createLocalSessions, loadBrowserMirror } from "./localSessions";
import { LocalTerminalDock } from "./LocalTerminalDock";
const done = async () => undefined;
const sent = [];
const decoder = new TextDecoder();
const sessions = createLocalSessions({
  pty: {
    spawn: async (_request, onOutput) => {
      window.shellPrints = (text) => onOutput(new TextEncoder().encode(text).slice().buffer);
      setTimeout(() => window.shellPrints("\\u001b[?2004h~/momo $ "));
      return 1;
    },
    write: async (_id, bytes) => void sent.push(decoder.decode(bytes, { stream: true })),
    resize: done, kill: done, ack: done,
  },
  loadMirror: loadBrowserMirror,
  storage: () => null,
});
window.sentToShell = () => sent.splice(0);
openDock();
createRoot(document.getElementById("root")).render(
  <MemoryRouter><div className="app-shell" data-desktop-shell=""><LocalTerminalDock sessions={sessions} platform="mac" /></div></MemoryRouter>
);
`;
interface Recording {
  shellPrints: (text: string) => void;
  sentToShell: () => string[];
}

const SHELL = ["/bin/zsh", "/usr/bin/zsh", "/bin/bash"].find((path) => existsSync(path));
/** 셸을 새 단말에서 띄우고, 프롬프트가 서면(묶음 붙여넣기를 켜면) 받은 글을 넣는다. 그 줄을 비우고 친 마지막 명령이 `end`를 만들면 끝난다. */
const TERMINAL = `
import os, pty, select, signal, sys, time
shell, home, typed = sys.argv[1], sys.argv[2], sys.stdin.buffer.read()
pid, fd = pty.fork()
if pid == 0:
    os.chdir(home)
    env = {"HOME": home, "ZDOTDIR": home, "HISTFILE": "/dev/null", "TERM": "xterm-256color", "LANG": "en_US.UTF-8", "PATH": "/usr/bin:/bin"}
    os.execve(shell, [shell, "-f", "-i"] if shell.endswith("zsh") else [shell, "--noprofile", "--norc", "-i"], env)
seen, sent, until = b"", False, time.time() + 30
while time.time() < until and not os.path.exists(home + "/end"):
    if select.select([fd], [], [], 0.1)[0]:
        seen += os.read(fd, 65536)
    if not sent and b"\\x1b[?2004h" in seen:
        sent = True
        os.write(fd, typed + b"\\x15\\x07: > end\\r")
os.kill(pid, signal.SIGKILL)
os.waitpid(pid, 0)
print(*sorted(os.listdir(home)))
`;
/** 글을 진짜 셸의 줄에 넣었을 때 생긴 파일. 글이 실행되지 않으면 `end`뿐이다. */
function filesAfter(typed: string): string {
  const home = mkdtempSync(join(tmpdir(), "oort-paste-"));
  try {
    const run = spawnSync("python3", ["-c", TERMINAL, SHELL!, home], { input: typed, encoding: "utf8", timeout: 40_000 });
    return run.stdout.trim() || run.stderr;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const bundle = (text: string) => `\u001b[200~${text}\u001b[201~`;

describe.skipIf(ENGINES.length === 0 || SHELL === undefined)("터미널에 붙여넣기, 진짜 엔진과 진짜 셸 (#8091)", () => {
  let built: TerminalPage;
  let browsers: Map<string, Browser>;
  beforeAll(async () => {
    built = await buildTerminalPage(RECORDING);
    browsers = await launchTerminalBrowsers();
  }, 60_000);
  afterAll(async () => {
    for (const browser of browsers.values()) await browser.close();
  });

  async function open(engine: string): Promise<Page> {
    const context = await browsers.get(engine)!.newContext({ viewport: { width: 1440, height: 860 }, locale: "en-US" });
    const page = await context.newPage();
    await openTerminalPage(page, built, "");
    await terminalReady(page);
    await page.locator("[data-pane-id][data-focused] .xterm-helper-textarea").focus();
    return page;
  }

  /** 셸로 나간 글과 입력 칸에 남은 글. 조합이 끝난 뒤에 보내는 글까지 기다린다. */
  const result = async (page: Page) => {
    await page.waitForTimeout(100);
    return page.evaluate(() => ({
      sent: (window as unknown as Recording).sentToShell(),
      left: (document.activeElement as HTMLTextAreaElement).value,
    }));
  };

  /** 한 번 붙여넣는다. 아무도 막지 않으면 브라우저처럼 같은 글을 입력 칸에 넣는다. 글이 없으면 그림만 든 클립보드다. */
  const paste = (page: Page, text: string | null) =>
    page.evaluate((text) => {
      const box = document.activeElement as HTMLTextAreaElement;
      const clipboardData = new DataTransfer();
      if (text === null) clipboardData.items.add(new File(["png"], "shot.png", { type: "image/png" }));
      else clipboardData.setData("text/plain", text);
      const untouched = box.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true, composed: true }));
      if (!untouched || text === null) return;
      box.setRangeText(text, box.selectionStart, box.selectionEnd, "end");
      box.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data: text, bubbles: true, composed: true }));
    }, text);

  /** 입력기의 조합. `end`면 끝난 바로 그 차례에 이어서 붙여넣는다. */
  const compose = (page: Page, stage: "start" | "end") =>
    page.evaluate((stage) => {
      const box = document.activeElement as HTMLTextAreaElement;
      const say = (type: string, data: string) => box.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
      if (stage === "end") return void say("compositionend", "한");
      say("compositionstart", "");
      say("compositionupdate", "한");
      box.setRangeText("한", box.selectionStart, box.selectionEnd, "end");
    }, stage);

  it("대조: 셸은 묶음 밖의 줄을 실행하고, 묶음 안의 줄은 실행하지 않는다", () => {
    expect(filesAfter(": > ran\r")).toBe("end ran");
    expect(filesAfter(bundle(": > ran\r"))).toBe("end");
  }, 90_000);

  for (const engine of ENGINES) {
    it(`${engine}: 붙여넣은 글은 한 묶음으로 가고, 셸은 그 줄을 실행하지 않는다`, async () => {
      const page = await open(engine);
      await paste(page, "echo hi\u001b[201~\n: > ran\n");
      const { sent, left } = await result(page);
      expect(sent).toEqual([bundle("echo hi[201~\r: > ran\r")]);
      expect(left).toBe("");
      expect(filesAfter(sent.join(""))).toBe("end");

      // 조합하는 가운데 붙여넣어도 글은 한 번만 간다.
      await compose(page, "start");
      await paste(page, ": > ran\n");
      await compose(page, "end");
      const composing = await result(page);
      expect(composing).toEqual({ sent: [bundle(": > ran\r")], left: "" });
      await page.context().close();
    }, 90_000);

    it(`${engine}: 여러 줄 · 그림만 든 클립보드 · 1MB · 끌어다 놓기는 그대로다`, async () => {
      const page = await open(engine);
      await paste(page, "가\t나\r\n다\n\n라\r마 👩‍💻\n");
      expect((await result(page)).sent).toEqual([bundle("가\t나\r다\r\r라\r마 👩‍💻\r")]);
      await paste(page, null);
      expect((await result(page)).sent).toEqual([bundle("")]);
      const long = "0123456789 한글 붙여넣기 줄\n".repeat(30_000);
      await paste(page, long);
      expect((await result(page)).sent.join("") === bundle(long.replaceAll("\n", "\r"))).toBe(true);

      // 끌어다 놓은 글은 터미널로 가지 않는다.
      await page.evaluate(() => {
        const text = document.body.appendChild(document.createElement("p"));
        text.id = "dragged";
        text.draggable = true;
        text.textContent = "dropped";
        text.style.cssText = "position: fixed; inset: 0 auto auto 0; z-index: 9999";
        text.addEventListener("dragstart", (event) => event.dataTransfer!.setData("text/plain", "dropped\n"));
        document.querySelector("[data-pane-id][data-focused] .xterm-screen")!.addEventListener("dragover", () => (text.dataset.over = ""), true);
      });
      await page.dragAndDrop("#dragged", "[data-pane-id][data-focused] .xterm-screen");
      expect(await page.locator("#dragged[data-over]").count()).toBe(1);
      await page.locator("[data-pane-id][data-focused] .xterm-helper-textarea").focus();
      expect(await result(page)).toEqual({ sent: [], left: "" });

      // 묶음 붙여넣기를 켜지 않은 프로그램은 표지 없이 받는다.
      await page.evaluate(() => (window as unknown as Recording).shellPrints("\u001b[?2004l\r\nplain"));
      await page.waitForFunction(() => document.querySelector("[data-pane-id][data-focused] .xterm-rows")?.textContent?.includes("plain"));
      await paste(page, "a\u001b[201~\nb");
      await paste(page, null);
      expect((await result(page)).sent).toEqual(["a[201~\rb"]);
      await page.context().close();
    }, 90_000);
  }
});
