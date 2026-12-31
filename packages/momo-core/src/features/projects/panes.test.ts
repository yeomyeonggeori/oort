import { beforeEach, expect, it, vi } from "vitest";
import { createProject } from "./api";
import { listPanes, listProjectGroups, mergePanes, paneActivity, paneDevices, saveProjectGroup, stopPane } from "./panes";
import { WireShapeError } from "../../lib/wire";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", async (load) => ({ ...(await load<object>()), authedRequest: request }));
const respond = (body: unknown) => request.mockResolvedValueOnce({ json: () => body });
const sent = () => request.mock.calls.map(([url, init]) => [url, init?.method, init?.body && JSON.parse(init.body)]);
const pane = {
  id: "a", generation: "run", projectId: null, hostId: "mac", hostAlias: "Home", label: "Review",
  tool: "shell", state: "running", version: 3, startedAtMs: 10,
};
beforeEach(() => { request.mockReset(); });

it("keeps only wire metadata, ignores claimed locality and merges by id before checking visibility", async () => {
  respond({ panes: [{ ...pane, here: true, activity: "done" }, { ...pane, id: "b", projectId: "hidden" }] });
  const server = await listPanes("a/b");
  expect(server[0]).toEqual({ ...pane, here: false, activity: "done" });
  respond({ panes: [{ ...pane, activity: "a word from a newer server" }] });
  expect((await listPanes("ws"))[0]!.activity).toBeNull();
  const here = { ...server[0]!, here: true, hostId: null, activity: "needs_input" as const, label: "Updated" };
  expect(mergePanes(server, [here], new Set())).toEqual([here]);
  expect(mergePanes(server, [{ ...here, projectId: "hidden" }], new Set())).toEqual([]);
  expect(paneActivity([{ ...here, activity: "working" }, here])).toBe("needs_input");
  respond({ panes: [{ ...pane, generation: null }] });
  await expect(listPanes("ws", "x/y")).rejects.toThrow(WireShapeError);
  expect(request.mock.calls.map(([url]) => url)).toEqual(["/v1/workspaces/a%2Fb/panes", "/v1/workspaces/ws/panes", "/v1/workspaces/ws/projects/x%2Fy/panes"]);
});

it("reserves existing numbered aliases when distinguishing hosts, independently of row order", async () => {
  respond({ panes: [pane, { ...pane, id: "b", hostId: "book" }, { ...pane, id: "c", hostId: "desk", hostAlias: "Home (1)" }] });
  const rows = await listPanes("ws");
  const names = paneDevices(rows);
  expect(Object.fromEntries(names)).toEqual({ desk: "Home (1)", book: "Home (2)", mac: "Home (3)" });
  expect(paneDevices(rows.reverse())).toEqual(names);
});

it("posts just generation and request id, and distinguishes a receipt from an exit", async () => {
  const receipt = { nonce: "one", expiresInMs: 30_000 };
  respond(receipt);
  const input = { ...pane, clientRequestId: "same", humanSignature: null };
  expect(await stopPane("ws", "p/q", input)).toEqual(receipt);
  expect(sent()).toEqual([["/v1/workspaces/ws/panes/p%2Fq/stop", "POST", { clientRequestId: "same", generation: "run" }]]);
});

it("sorts groups and preserves the difference between an omitted membership and an empty list", async () => {
  const group = { id: "g", name: "Shop", projectIds: ["a", "b"], position: 1, collapsed: false };
  respond({ groups: [group, { ...group, id: "h", position: 0 }] });
  expect((await listProjectGroups("ws")).map((g) => g.id)).toEqual(["h", "g"]);
  const path = "/v1/workspaces/ws/project-groups";
  const create = { clientRequestId: "1", name: "Shop", position: 1 };
  const fold = { clientRequestId: "2", collapsed: true };
  const clear = { clientRequestId: "3", projectIds: [] };
  for (const change of [create, fold, clear]) {
    respond({ id: "g" });
    await saveProjectGroup("ws", change === create ? null : "g", change);
  }
  expect(sent().slice(1)).toEqual([[path, "POST", create], [path + "/g", "PATCH", fold], [path + "/g", "PATCH", clear]]);
});

it("personal is opt-in and personalOwnerId survives the response", async () => {
  for (const personal of [false, true]) {
    respond({ project: { name: "Shop", id: "p", personalOwnerId: personal ? "me" : null }, members: [], stages: [], milestones: [] });
    const result = await createProject("ws", { name: "Shop", template: "writing", goal: null, personal });
    expect(result.project.personalOwnerId).toBe(personal ? "me" : undefined);
    expect(sent().at(-1)?.[2]).toStrictEqual({ name: "Shop", template: "writing", ...(personal ? { personal: true } : {}) });
  }
});
