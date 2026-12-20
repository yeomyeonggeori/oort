import { afterEach, expect, it, vi } from "vitest";
import { WireShapeError } from "../../lib/wire";
import { getMyPersonalExternalRegistration, personalExternalRegistrationQueryKey } from "./api";

it("keeps registration keys stable and distinct across workspaces and members", () => {
  const original = personalExternalRegistrationQueryKey("ws-1", "member-1");
  const otherMember = personalExternalRegistrationQueryKey("ws-1", "member-2");
  const otherWorkspace = personalExternalRegistrationQueryKey("ws-2", "member-1");

  expect(personalExternalRegistrationQueryKey("ws-1", "member-1")).toEqual(original);
  expect(otherMember).not.toEqual(original);
  expect(otherWorkspace).not.toEqual(original);
  expect(otherMember).not.toEqual(otherWorkspace);
});

it.each([
  ["member", "ws-1", "member-2"],
  ["workspace", "ws-2", "member-1"],
])("does not reuse cached registration permission after a %s change", (_, workspaceId, memberId) => {
  // Compare the string tuple by value, even when the caller builds a fresh array.
  const cache = new Map<string, boolean>();
  cache.set(JSON.stringify(personalExternalRegistrationQueryKey("ws-1", "member-1")), true);

  const same = personalExternalRegistrationQueryKey("ws-1", "member-1");
  const changed = personalExternalRegistrationQueryKey(workspaceId, memberId);
  expect(cache.get(JSON.stringify(same))).toBe(true);
  expect(cache.get(JSON.stringify(changed))).toBeUndefined();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function respondWith(body: unknown) {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body)));
}

it.each([true, false])("returns canRegister = %s unchanged", async canRegister => {
  respondWith({ canRegister });
  await expect(getMyPersonalExternalRegistration("ws-1")).resolves.toBe(canRegister);
});

it.each([{}, { canRegister: "true" }, { canRegister: "false" }])(
  "rejects an invalid registration response %j",
  async body => {
    respondWith(body);
    await expect(getMyPersonalExternalRegistration("ws-1")).rejects.toBeInstanceOf(WireShapeError);
  }
);
