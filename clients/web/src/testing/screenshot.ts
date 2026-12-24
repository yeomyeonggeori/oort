import type { Locator, LocatorScreenshotOptions, Page, PageScreenshotOptions } from "playwright";

const NO_PICTURE = "Unable to capture screenshot";
const TRIES = 3;

/**
 * 시험이 값을 읽을 화면을 찍는다. 크로미엄은 붐비는 기계에서 그림을 한 장도 돌려주지 못하고 「Unable to capture screenshot」로 끝날 때가 있다(PR 검사에서
 * 두 번, #8097). 화면이 틀린 것이 아니라 그림이 없는 것이라 **그 오류만** 다시 찍는다. 다른 오류는 바로 던지고, 찍힌 그림의 값은 시험이 그대로 판정한다.
 */
export async function captureShot(target: Page, options?: PageScreenshotOptions): Promise<Buffer>;
export async function captureShot(target: Locator, options?: LocatorScreenshotOptions): Promise<Buffer>;
export async function captureShot(target: Page | Locator, options?: PageScreenshotOptions & LocatorScreenshotOptions): Promise<Buffer> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await target.screenshot(options);
    } catch (error) {
      if (attempt === TRIES || !String(error).includes(NO_PICTURE)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}
