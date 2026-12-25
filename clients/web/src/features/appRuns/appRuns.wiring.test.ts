import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// =============================================================================
// 앱이 꺼진 횟수의 이음 자리 (#8174). 부품의 시험이 모두 초록이어도 아래 한 줄이 지워지면 카드가 안 서거나, 아무것도 나가지 않거나, 다른
// 서버의 몫이 된다(소리 없는 실패). 규칙은 다른 시험이 재고, 여기서는 배선과 셸(`clients/desktop/src-tauri`)과의 약속을 잰다.
// =============================================================================

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const shell = (path: string) => source(`../../../../desktop/src-tauri/${path}`);

describe("화면", () => {
  it("앱은 로그인 상태가 정해질 때마다 셸에 말하고, 되살리는 중에는 말하지 않는다", () => {
    expect(source("../../app/App.tsx")).toMatch(
      /useLayoutEffect\(\(\) => \{\s+if \(status !== "restoring"\) noteAppRunsSession\(status === "signed-in"\);\s+\}, \[status\]\);/
    );
  });

  it("앱 셸이 보내는 쪽을, 설정 › 업데이트가 스위치를 꽂는다", () => {
    expect(source("../../app/AppShell.tsx")).toContain(
      "{!stress && <AppRunsSync workspaceId={session.member.workspaceId} />}"
    );
    expect(source("../updates/UpdateSection.tsx")).toMatch(
      /<\/SettingsSection>\s+<AppRunsSettingSection \/>[\s\S]{0,200}<ConnectionDiagSection/
    );
  });

  it("카드는 대화 머리와 찾기 줄 사이에 감싸는 상자 없이 선다", () => {
    expect(source("../chat/ChatShell.tsx")).toMatch(
      /renderChannelHeader\(null\)\s+\)\}\s+\{\/\*[^*]*#8174[^*]*\*\/\}\s+\{stressCount === 0 && \(\s+<AppRunsNotice[\s\S]{0,300}\/>\s+\)\}\s+\{find\.isOpen && \(/
    );
  });
});

describe("셸과의 약속", () => {
  const COMMANDS = [
    "app_runs_switch",
    "app_runs_set_on",
    "app_runs_open_server",
    "app_runs_forget_server",
    "app_runs_drop_unsent",
    "app_runs_unsent",
    "app_runs_seal",
    "app_runs_keep_pending",
  ];

  it("다리가 부르는 이름이 셸의 명령 · 목록 · 권한과 같고, 권한은 맥의 본 화면에만 있다", () => {
    const called = [...source("../../lib/tauri.ts").matchAll(/"(app_runs_\w+)"/g)].map((match) => match[1]);
    expect(called).toEqual(COMMANDS);
    const rust = shell("src/app_runs.rs");
    for (const command of COMMANDS) {
      expect(rust).toContain(`#[tauri::command]\npub fn ${command}(`);
      expect(shell("src/lib.rs")).toContain(`app_runs::${command},`);
      expect(shell("build.rs")).toContain(`"${command}",`);
    }
    expect(JSON.parse(shell("capabilities/app-runs.json"))).toMatchObject({
      webviews: ["main"],
      platforms: ["macOS"],
      permissions: COMMANDS.map((command) => `allow-${command.replaceAll("_", "-")}`),
    });
  });

  it("셸이 재는 규칙의 표는 코어와 폰이 재는 그 표다", () => {
    expect(shell("tests/fixtures/app_run_cases.json")).toBe(
      source("../../../../../packages/momo-core/src/features/appRuns/__fixtures__/runCases.json")
    );
  });
});
