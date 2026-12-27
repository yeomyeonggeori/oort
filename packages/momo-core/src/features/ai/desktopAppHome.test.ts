import { expect, it } from "vitest";
import { AI_HUB_DESKTOP_APP } from "./aiHubModel";

// 저장소의 서버 글을 vitest에서만 읽는다(`auth/joinPageScripts.test.ts`와 같다).
const nodeModule = <T>(name: string) => import(/* @vite-ignore */ name) as Promise<T>;
const { readFileSync } = await nodeModule<{ readFileSync(path: URL, encoding: "utf8"): string }>("node:fs");
// eslint-disable-next-line no-restricted-syntax
const VIEW = new URL("../../../../../server-rust/bins/momo-server/src/routes/join_page/view.rs", (import.meta as unknown as { url: string }).url);

it("「데스크탑 앱 받기」는 초대 페이지의 「맥 앱」과 같은 곳으로 간다 (#8126)", () => {
  const home = /pub const HOMES: Homes = Homes \{\s*mac: "([^"]+)"/.exec(readFileSync(VIEW, "utf8"))?.[1];
  expect(home).toMatch(/^https:/);
  expect(AI_HUB_DESKTOP_APP.downloadUrl).toBe(home);
});
