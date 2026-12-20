import { afterEach, describe, expect, it, vi } from "vitest";

// #6603: `listDesktopInstalledFonts`는 맥 데스크탑 셸에서만 인자 0개로 `installed_fonts_list`를
// 부르고, 브라우저나 다른 OS에서는 `@tauri-apps/api/core`를 요청하지도 않는다.

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("./env");
  vi.doUnmock("@tauri-apps/api/core");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function load(options: { tauri: boolean; platform?: string; invoke?: Invoke }) {
  vi.resetModules();
  const call = vi.fn<Invoke>(options.invoke ?? (() => Promise.resolve([])));
  const core = vi.fn(() => ({ invoke: call }));
  vi.doMock("@tauri-apps/api/core", core);
  vi.doMock("./env", async (original) => ({
    ...(await original<typeof import("./env")>()),
    IS_TAURI: options.tauri,
  }));
  vi.stubGlobal("navigator", { platform: options.platform ?? "MacIntel", userAgent: "" });
  const tauri = await import("./tauri");
  return { tauri, call, core };
}

describe("listDesktopInstalledFonts (#6603)", () => {
  it("브라우저 탭: unsupported를 돌려주고 Tauri core 모듈을 요청하지 않는다", async () => {
    const { tauri, call, core } = await load({ tauri: false, platform: "MacIntel" });
    expect(await tauri.listDesktopInstalledFonts()).toEqual({ status: "unsupported" });
    expect(core).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it("셸이지만 맥이 아니다: unsupported를 돌려주고 명령을 부르지 않는다", async () => {
    for (const platform of ["Win32", "Linux x86_64"]) {
      const { tauri, call } = await load({ tauri: true, platform });
      expect(await tauri.listDesktopInstalledFonts()).toEqual({ status: "unsupported" });
      expect(call).not.toHaveBeenCalled();
    }
  });

  it("맥 셸: 인자 0개로 installed_fonts_list를 부르고, 안전한 글꼴 이름 · 현지화 이름 · 닫힌 지원 언어 표지만 추려 돌려준다", async () => {
    const { tauri, call } = await load({
      tauri: true,
      invoke: () =>
        Promise.resolve([
          { name: "Menlo", languages: ["en", "kok-Latn"] },
          {
            name: "Apple SD Gothic Neo",
            localizedName: "Apple SD 산돌고딕 Neo",
            languages: ["ko", "kok-Latn"],
          },
          { name: "Menlo", languages: [] },
          {
            name: "나눔고딕",
            localizedName: "Nanum Gothic",
            languages: ["ko-KR", "/etc/passwd"],
          },
          {
            name: "BM Jua",
            localizedName: "배달의민족 주아",
            languages: ["ko"],
          },
          {
            name: "IBM Plex Sans KR",
            localizedName: "/System/Library/Fonts/Bad.ttf",
            languages: ["ko"],
          },
          { name: ".AppleSystemUIFont", languages: ["ko"] },
          { name: "/System/Library/Fonts/Helvetica.ttc", languages: ["en"] },
          { name: 'Evil"; } body { x', languages: ["ko"] },
          { name: "A".repeat(65), languages: ["ko"] },
          { name: "MissingLanguagesField" },
          "raw-string-entry",
          42,
          null,
        ]),
    });
    expect(await tauri.listDesktopInstalledFonts()).toEqual({
      status: "ok",
      families: ["Apple SD Gothic Neo", "BM Jua", "IBM Plex Sans KR", "Menlo", "나눔고딕"],
      fonts: [
        {
          name: "Apple SD Gothic Neo",
          localizedName: "Apple SD 산돌고딕 Neo",
          languages: ["ko"],
        },
        {
          name: "BM Jua",
          localizedName: "배달의민족 주아",
          languages: ["ko"],
        },
        {
          name: "IBM Plex Sans KR",
          languages: ["ko"],
        },
        {
          name: "Menlo",
          languages: [],
        },
        {
          name: "나눔고딕",
          localizedName: "Nanum Gothic",
          languages: ["ko"],
        },
      ],
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]?.[0]).toBe("installed_fonts_list");
    expect(call.mock.calls[0]?.[1]).toBeUndefined();
  });

  it("배열이 아닌 응답이나 셸 거절은 던지지 않고 error로 돌려준다", async () => {
    const nonArray = await load({ tauri: true, invoke: () => Promise.resolve({ bad: true }) });
    expect(await nonArray.tauri.listDesktopInstalledFonts()).toEqual({ status: "error" });

    const rejected = await load({ tauri: true, invoke: () => Promise.reject(new Error("denied")) });
    expect(await rejected.tauri.listDesktopInstalledFonts()).toEqual({ status: "error" });
  });
});
