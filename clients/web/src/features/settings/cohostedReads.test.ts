import { describe, expect, it } from "vitest";
import { autoReload } from "./cohostedReads";

describe("저절로 다시 읽기 (#8182)", () => {
  it("한 번 막힐 때마다 두 번까지이고, 답을 받으면 처음부터 센다", () => {
    const query = { state: { status: "pending", errorUpdateCount: 0, dataUpdateCount: 0 } };
    const fail = () => {
      query.state = { ...query.state, status: "error", errorUpdateCount: query.state.errorUpdateCount + 1 };
      return autoReload(query);
    };
    const answer = () => {
      query.state = { ...query.state, status: "success", dataUpdateCount: query.state.dataUpdateCount + 1 };
      return autoReload(query);
    };
    expect(autoReload(query)).toBe(false);
    expect([fail(), fail(), fail()]).toEqual([3000, 6000, false]);
    expect(answer()).toBe(false);
    expect([fail(), fail(), fail()]).toEqual([3000, 6000, false]);
  });
});
