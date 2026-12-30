import { describe, expect, it } from "vitest";
import { MAC_APP_FILE, MAC_APP_PAGE, macAppUrl } from "./addresses";

const says = (platform: string, architecture?: string) => ({ platform, getHighEntropyValues: () => Promise.resolve({ architecture }) });
const LATEST = "https://github.com/yeomyeonggeori/momo-alpha/releases/latest/download/";

describe("맥 앱을 받는 주소 (#8092)", () => {
  it("맥의 크로미엄이 말한 칩의 파일로 곧장 간다", async () => {
    expect(await macAppUrl(says("macOS", "arm"))).toBe(`${LATEST}oort-macos-aarch64.dmg`);
    expect(await macAppUrl(says("macOS", "x86"))).toBe(`${LATEST}oort-macos-x86_64.dmg`);
    expect(Object.keys(MAC_APP_FILE)).toEqual(["arm", "x86"]);
  });

  it("칩을 모르면 짐작하지 않고 고르는 페이지로 간다", async () => {
    expect(MAC_APP_PAGE).toBe("https://app.oor7.com/");
    const unknown = {
      "사파리 · 파이어폭스": undefined,
      "값을 묻는 길이 없는 브라우저": { platform: "macOS" },
      "비어 있는 답": says("macOS", ""),
      "칸이 없는 답": says("macOS"),
      "처음 보는 칩": says("macOS", "riscv"),
      "물려받은 이름": says("macOS", "constructor"),
      "묻기를 거절": { platform: "macOS", getHighEntropyValues: () => Promise.reject(new Error("denied")) },
    };
    for (const [who, data] of Object.entries(unknown)) expect(await macAppUrl(data), who).toBe(MAC_APP_PAGE);
  });

  it("맥이 아닌 컴퓨터는 칩 이름이 같아도 맥 파일을 받지 않는다", async () => {
    for (const platform of ["Windows", "Linux", "Chrome OS", ""]) expect(await macAppUrl(says(platform, "x86")), platform).toBe(MAC_APP_PAGE);
    expect(await macAppUrl(says("Windows", "arm"))).toBe(MAC_APP_PAGE);
  });
});
