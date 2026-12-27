import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// ADR-0190 D3-q 2 (#8080): 명령을 여는 자리는 단추 셋뿐이다. 딥링크 · 서버 이벤트 · 앱 시작 · 온보딩 · 트레이 · 대화 글이 부르려면 아래 이름 가운데
// 하나를 적어야 하고, 그러면 여기서 빨개진다. 셸 쪽은 `shell_contract.rs`의 `nothing_in_the_shell_attaches_a_repository_by_itself`.

const SRC = path.resolve(__dirname, "../../..");
const HERE = "features/projects/repoAttach";
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && !file.startsWith("testing/"))
  .map((file) => [file, readFileSync(path.join(SRC, file), "utf8")] as const);
/** 그 낱말을 적은 파일. 주석은 세지 않는다. */
const naming = (word: string) =>
  files
    .filter(([, text]) => new RegExp(`(?<![\\w])${word}(?![\\w])`).test(text.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, "")))
    .map(([file]) => file)
    .sort();

/** 단추를 그리는 화면. 「내 컴퓨터」가 서면 그 파일 하나를 적는다. */
const SCREENS = [`${HERE}/MyComputer.tsx`];

describe("붙이는 명령을 부르는 자리 (D3-q 2)", () => {
  it("파일을 정말 읽었다", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(naming("agentPortRetireLegacy")).toEqual(["features/welcome/harnessLogin/LegacyAgentPortCleanup.tsx", "lib/tauri.ts"]);
  });

  it("셸 명령의 이름은 다리 파일에만 있다", () => {
    for (const command of ["list", "prepare", "hold", "run", "detach", "stop", "codex_placed", "leftovers", "ended"]) {
      expect(naming(`repo_attach_${command}`), command).toEqual(["lib/tauriRepoAttach.ts"]);
    }
    expect(naming("repo_attach_forget")).toEqual(["lib/tauri.ts"]);
  });

  it("명령을 여는 다리 둘은 흐름만, 흐름은 손잡이만 부른다", () => {
    expect(naming("runAttach")).toEqual([`${HERE}/repoAttach.ts`, "lib/tauriRepoAttach.ts"]);
    expect(naming("detachRow")).toEqual([`${HERE}/repoAttach.ts`, "lib/tauriRepoAttach.ts"]);
    const importers = files.filter(([, text]) => /from "[^"]*\/repoAttach"|import\("[^"]*\/repoAttach"\)/.test(text)).map(([file]) => file).sort();
    expect(importers).toEqual([`${HERE}/RepoAttachLeftovers.tsx`, `${HERE}/attachedList.ts`, `${HERE}/useRepoAttach.ts`]);
    const [, reading] = files.find(([file]) => file === `${HERE}/attachedList.ts`)!;
    expect(reading).toContain('import { isSignedIn, readAttached, type AttachPerson } from "./repoAttach";');
  });

  it("로그인했을 때 도는 것은 남은 연결 끊기 하나다", () => {
    const text = files.find(([file]) => file === `${HERE}/RepoAttachLeftovers.tsx`)![1];
    expect(text).toContain('import("./repoAttach").then(({ endWrittenDown }) => endWrittenDown(');
    expect(text).not.toMatch(/\b(attach|again|detach)\(/);
    expect(naming("RepoAttachLeftovers")).toEqual(["app/AppShell.tsx", `${HERE}/RepoAttachLeftovers.tsx`]);
  });

  it("손잡이를 쥐는 것은 단추를 그리는 화면뿐이다", () => {
    // 파일 이름이 아니라 손잡이의 이름이다. 말과 종류만 가져오는 파일은 아무것도 돌리지 못한다.
    expect(naming('useRepoAttach(?!")')).toEqual([`${HERE}/useRepoAttach.ts`, ...SCREENS].sort());
  });
});
