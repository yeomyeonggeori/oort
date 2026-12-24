import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// 보관 스위치를 묻는 길(코어 `readChannelArchiveSwitch`, #8126)은 서버가 답하는 **차례**에 기댄다: 스위치(꺼짐 = 404) → 채널 id 의 꼴(400) → DB.
// 차례가 바뀌면 켜진 서버를 꺼졌다고 하거나, 묻는 것만으로 DB 에 닿는다. 코어는 `node:fs` 를 못 써서 이 시험은 웹에 산다(`pluginRoutes.test.ts` 와 같다).
const read = (path: string) => readFileSync(new URL(`../../../../../${path}`, import.meta.url), "utf8");

it("되살리기는 스위치 · id 의 꼴을 DB 보다 먼저 이 차례로 본다", () => {
  const source = read("server-rust/bins/momo-server/src/routes/channels.rs");
  const body = source.slice(source.indexOf("pub async fn unarchive("));
  const order = ["if !state.channel_archive_enabled", 'ApiError::not_found("not found")', 'path_uuid(&channel, "invalid channel id")?', "agent_tenant_tx("].map((step) => body.indexOf(step));
  expect(order.every((at) => at >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  // 그 앞에서 끝나지 않는다: 함수가 하나 더 끼어 있으면 다른 함수의 줄을 본 것이다.
  expect(body.slice(1, order[3]).includes("pub async fn ")).toBe(false);
  expect(read("server-rust/bins/momo-server/src/routes/shared.rs")).toContain("Uuid::parse_str(raw).map_err(|_| ApiError::bad_request(message))");
});

it("되살리기 경로는 POST 로 늘 서 있다(스위치는 핸들러가 본다)", () => {
  expect(read("server-rust/bins/momo-server/src/lib.rs").replace(/\s+/g, " ")).toContain('"/v1/workspaces/{ws}/channels/{ch}/unarchive", post(routes::channels::unarchive)');
});
