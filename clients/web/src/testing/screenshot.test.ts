import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { captureShot } from "./screenshot";

const noPicture = () => new Error("page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot");
const page = (screenshot: () => Promise<Buffer>) => ({ screenshot }) as unknown as Page;

describe("그림을 못 돌려준 찍기만 다시 한다 (#8097)", () => {
  it("한 번 못 찍으면 다시 찍어 그 그림을 준다", async () => {
    const png = Buffer.from("png");
    const screenshot = vi.fn<() => Promise<Buffer>>().mockRejectedValueOnce(noPicture()).mockResolvedValue(png);
    await expect(captureShot(page(screenshot))).resolves.toBe(png);
    expect(screenshot).toHaveBeenCalledTimes(2);
  });

  it("세 번 다 못 찍으면 그 오류로 실패한다", async () => {
    const screenshot = vi.fn<() => Promise<Buffer>>().mockRejectedValue(noPicture());
    await expect(captureShot(page(screenshot))).rejects.toThrow("Unable to capture screenshot");
    expect(screenshot).toHaveBeenCalledTimes(3);
  });

  it("다른 오류는 다시 하지 않는다", async () => {
    const screenshot = vi.fn<() => Promise<Buffer>>().mockRejectedValue(new Error("Target page has been closed"));
    await expect(captureShot(page(screenshot))).rejects.toThrow("closed");
    expect(screenshot).toHaveBeenCalledTimes(1);
  });
});
