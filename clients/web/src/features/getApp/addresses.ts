import { AI_HUB_DESKTOP_APP } from "@momo/core/features/ai/aiHubModel";

// 앱을 받는 주소 (#8092). 칩마다의 파일은 여기에 있다. 내려받기 페이지와 이미 있는 앱을 여는 주소는 코어의 `AI_HUB_DESKTOP_APP` 하나이고,
// 초대 페이지가 말하는 주소와 같은지는 코어의 `desktopAppHome.test.ts`가 본다.

/** 칩을 사람이 고르는 내려받기 페이지. */
export const MAC_APP_PAGE: string = AI_HUB_DESKTOP_APP.downloadUrl;

const LATEST = "https://github.com/yeomyeonggeori/momo-alpha/releases/latest/download/";
/** 늘 가장 새 맥 판. 열쇠는 크로미엄이 말하는 칩 이름이다. */
export const MAC_APP_FILE: Readonly<Record<string, string>> = {
  arm: `${LATEST}oort-macos-aarch64.dmg`,
  x86: `${LATEST}oort-macos-x86_64.dmg`,
};

interface UserAgentData {
  platform?: string;
  getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }>;
}

/**
 * 이 컴퓨터가 받을 주소. 칩을 아는 것은 맥의 크로미엄뿐이고, 윈도우와 리눅스도 칩 이름을 `x86`이라고 하므로 맥인지 함께 본다. 모르면
 * 짐작하지 않고 고르는 페이지다. 브라우저에게 묻는 것이라 바깥으로 나가는 요청은 없다.
 */
export async function macAppUrl(
  data = (navigator as Navigator & { userAgentData?: UserAgentData }).userAgentData
): Promise<string> {
  if (data?.platform !== "macOS" || typeof data.getHighEntropyValues !== "function") return MAC_APP_PAGE;
  try {
    const { architecture = "" } = await data.getHighEntropyValues(["architecture"]);
    return Object.hasOwn(MAC_APP_FILE, architecture) ? MAC_APP_FILE[architecture]! : MAC_APP_PAGE;
  } catch {
    return MAC_APP_PAGE;
  }
}
