import { afterEach, describe, expect, it, vi } from "vitest";
import words from "../../../desktop/src-tauri/tests/fixtures/repo_attach.json";
import type { AttachAnswer, AttachStep, PreparedAttach } from "./tauriRepoAttach";

// #8080: 저장소 붙이기의 웹 쪽 다리. 셸과 맞물리는 글자는 두 쪽이 함께 읽는 한 파일(`repo_attach.json`)에 있다. Rust 쪽은 `repo_attach/tests.rs`의
// `the_page_and_the_shell_use_the_same_words`가 같은 파일로 잰다. 이름이 어긋나면 앱 안에서만 조용히 죽는다.

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("./env");
  vi.doUnmock("@tauri-apps/api/core");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function load(options: { tauri?: boolean; platform?: string; invoke?: Invoke } = {}) {
  vi.resetModules();
  vi.stubGlobal("navigator", { platform: options.platform ?? "MacIntel", userAgent: "" });
  const call = vi.fn<Invoke>(options.invoke ?? (() => Promise.resolve(null)));
  vi.doMock("@tauri-apps/api/core", () => ({ invoke: call, Channel: class { onmessage = () => {}; } }));
  vi.doMock("./env", async (original) => ({ ...(await original<typeof import("./env")>()), IS_TAURI: options.tauri ?? true }));
  return { shell: await import("./tauriRepoAttach"), forget: (await import("./tauri")).repoAttachForget, call };
}
type Shell = Awaited<ReturnType<typeof load>>["shell"];
const { requests } = words;
const nothing = () => {};
const each = (shell: Shell, forget: () => Promise<void>): Promise<unknown>[] => [
  shell.listAttached(),
  shell.prepareAttach({ ...requests.prepare, tool: "codex" }),
  shell.holdAttachValue(requests.hold),
  shell.runAttach(requests.run.prepared, nothing),
  shell.detachRow(requests.connection.connectionId),
  shell.stopAttach(),
  forget(),
  shell.codexLinesPlaced(),
  shell.listAttachLeftovers(),
  shell.attachLeftoverEnded(requests.connection.connectionId),
];

describe("셸과 웹의 말", () => {
  it("닫힌 낱말은 두 쪽이 같다", async () => {
    const { shell } = await load();
    expect(shell.ATTACH_TOOLS).toEqual(words.tools);
    expect(shell.ATTACH_BLOCKS).toEqual(words.blocks);
    expect(shell.ATTACH_REACHES).toEqual(words.reaches);
    expect(shell.ATTACH_OUTCOMES).toEqual(words.outcomes);
    expect(shell.ATTACH_STEPS).toEqual(words.steps);
  });

  it("답의 칸은 두 쪽이 같다", () => {
    const step: Required<AttachStep> = { step: "attach", state: "running", line: words.step.line };
    expect(words.step).toEqual(step);
    const row = { ...words.answer.list.rows[0]!, tool: "claude_code", state: "on" } as const;
    const ready: PreparedAttach = { outcome: "ready", prepared: "p", reach: "below", rows: [row] };
    expect(words.ready).toEqual(ready);
    const { waiting, leftovers, oort, changing } = words.answer.list;
    const answer: Required<AttachAnswer> = {
      outcome: "tool_failed", reason: "no_claude", exit: 1, byHand: words.answer.byHand,
      list: { oort, blocked: "move_app", readable: true, rows: [row], changing, claude: "here", codex: "elsewhere", waiting: [{ ...waiting[0]!, tool: "codex" }], leftovers },
    };
    expect(words.answer).toEqual(answer);
  });
});

describe("맥 셸", () => {
  it("명령마다 이름과 인자가 셸이 읽는 그대로다. 프로그램 · 인자 · 환경 · 주소를 실을 칸은 없다", async () => {
    const { shell, forget, call } = await load();
    await Promise.all(each(shell, forget));
    const sent = Object.fromEntries(call.mock.calls.map(([command, args]) => [command, args?.request ?? args]));
    expect(sent).toEqual({
      repo_attach_list: undefined,
      repo_attach_prepare: requests.prepare,
      repo_attach_hold: requests.hold,
      repo_attach_run: requests.run,
      repo_attach_detach: requests.connection,
      repo_attach_stop: undefined,
      repo_attach_forget: undefined,
      repo_attach_codex_placed: undefined,
      repo_attach_leftovers: undefined,
      repo_attach_ended: requests.connection,
    });
  });

  it("도는 단계는 통로로 온다", async () => {
    const heard: AttachStep[] = [];
    const { shell } = await load({
      invoke: async (_command, args) => {
        (args!.onStep as { onmessage: (step: unknown) => void }).onmessage(words.step);
        return { outcome: "attached" };
      },
    });
    expect(await shell.runAttach("p", (step) => heard.push(step))).toEqual({ outcome: "attached" });
    expect(heard).toEqual([words.step]);
  });

  it("셸이 거절하면 던지지 않고, 거절한 글을 로그에 옮기지 않는다: 값을 되읊을 수 있다", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { shell, forget } = await load({ invoke: () => Promise.reject(new Error(`invalid value ${requests.hold.value}`)) });
    expect(await Promise.all(each(shell, forget))).toEqual([null, null, false, null, null, null, undefined, null, [], null]);
    expect(warned).toHaveBeenCalled();
    expect(warned.mock.calls.join()).not.toContain(requests.hold.value);
  });
});

it.each([
  ["맥의 브라우저 탭", { tauri: false }],
  ["윈도우 셸", { platform: "Win32" }],
])("%s: 셸을 부르지 않는다", async (_name, options) => {
  const { shell, forget, call } = await load(options);
  expect(await Promise.all(each(shell, forget))).toEqual([null, null, false, null, null, null, undefined, null, [], null]);
  expect(call).not.toHaveBeenCalled();
});
