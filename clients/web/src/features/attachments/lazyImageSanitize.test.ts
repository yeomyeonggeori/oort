import { expect, it, vi } from "vitest";
import { sanitizeImageFile } from "./lazyImageSanitize";

// 사진을 정리하는 코드를 받지 못하면 원본이 그대로 나가서는 안 된다 (#8029, #7345).
vi.mock("./imageSanitize", () => {
  throw new TypeError("Failed to fetch dynamically imported module");
});

it("정리하는 코드를 받지 못한 사진은 정리하지 못한 것이다: 원본을 돌려주지 않는다", async () => {
  const photo = new File([new Uint8Array([0xff, 0xd8, 0xff])], "여행.jpg", { type: "image/jpeg" });
  expect(await sanitizeImageFile(photo)).toEqual({ ok: false, reason: "read-failed" });
});
