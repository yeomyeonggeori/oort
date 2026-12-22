import { describe, expect, it } from "vitest";
import { WireShapeError } from "../../lib/wire";
import { buildCliApprove, parseCliConsentPreview } from "../cliLogin/consent";
import samples from "./__fixtures__/devAccessPolicy.json";
import {
  buildCreateDevCredentialBody,
  DEV_READ_SCOPES,
  DevCustomScopesError,
  isDevScope,
  parseDevAccessPolicy,
  type DevAccessPolicy,
} from "./devAccess";
import { DEV_PRESETS } from "./devAccessModel";

const work = ["dev:work:read", "dev:work:write", "dev:work:report"];
const read = ["dev:channels:read", "dev:messages:read", "dev:inbox:read"];

describe("developer access across server generations (ADR-0216 D15–16)", () => {
  it("keeps missing policy fields distinct from an effective ceiling and a paused guest", () => {
    for (const wire of Object.values(samples)) {
      const policy: DevAccessPolicy = parseDevAccessPolicy(wire);
      expect(policy).toStrictEqual(wire);
    }
    const legacy = parseDevAccessPolicy(samples.legacy);
    expect(legacy.allowedScopes).toBeUndefined();
    expect(legacy.guestsAllowed).toBeUndefined();
    expect(parseDevAccessPolicy(samples.noChoices).allowedScopes).toEqual(["dev:identity"]);
    expect(parseDevAccessPolicy(samples.guestPaused).guestsAllowed).toBe(false);
    // An empty array from an older peer must never expand to the uncapped default.
    expect(parseDevAccessPolicy({ ...samples.legacy, allowedScopes: [] }).allowedScopes).toEqual([]);
  });

  it.each([
    { allowedScopes: null },
    { allowedScopes: "dev:identity" },
    { allowedScopes: ["dev:identity", false] },
    { guestsAllowed: null },
    { guestsAllowed: "false" },
  ])("refuses malformed policy fields %j", (fields) => {
    expect(() => parseDevAccessPolicy({ ...samples.legacy, ...fields })).toThrow(WireShapeError);
  });

  it("groups three reads as one choice and never counts identity", () => {
    const current = samples.unconfigured;
    const beforeWork = {
      ...current,
      allowedScopes: current.allowedScopes.filter((s) => !work.includes(s)),
    };
    expect(DEV_READ_SCOPES).toEqual(["dev:identity", ...read]);
    const choices = (scopes: string[]) => [
      scopes.filter((s) => read.includes(s)),
      ...scopes.filter((s) => s !== "dev:identity" && !read.includes(s)),
    ];
    const seven = [
      read, "dev:messages:write", "dev:search", "dev:reactions:write",
      "dev:dms:open", "dev:read-state:write", "dev:members:read",
    ];
    expect(choices(parseDevAccessPolicy(beforeWork).allowedScopes ?? [])).toEqual(seven);
    expect(choices(parseDevAccessPolicy(current).allowedScopes ?? [])).toEqual([...seven, ...work]);
  });

  it("keeps both work scopes out of every card preset and browser approval", () => {
    for (const scope of work) expect(isDevScope(scope)).toBe(false);
    expect(DEV_PRESETS.map(({ id }) => id)).toEqual(["read", "read_write"]);
    for (const { id, scopes } of DEV_PRESETS) {
      const card = buildCreateDevCredentialBody({
        name: "test", tool: "cli", preset: id, currentPassword: "test",
      });
      expect(card.scopes ?? DEV_READ_SCOPES).toEqual(scopes);
      for (const scope of work) expect(scopes).not.toContain(scope);
    }

    const preview = (requestedScopes: string[]) => parseCliConsentPreview({
      clientName: "CLI", serverHost: "example.test", workspaceName: "test",
      memberDisplayName: "test", role: "member", requestedScopes,
      approvableScopes: requestedScopes, cappedScopes: [], roleDeniedScopes: [], canSend: true,
      expiresAtMs: 100000, accessMinutes: 15, idleDays: 30, maxDays: 90,
    });
    expect(samples.unconfigured.allowedScopes).toEqual(expect.arrayContaining(work));
    const { requestedScopes } = preview(samples.unconfigured.allowedScopes);
    for (const preset of ["read", "read-send"] as const) {
      const body = buildCliApprove({ request: "test", currentPassword: "test", preset, requestedScopes });
      if (preset === "read") expect(body).not.toHaveProperty("approvedScopes");
      else expect(body.approvedScopes).toContain("dev:messages:write");
      for (const scope of work) expect(body.approvedScopes ?? []).not.toContain(scope);
    }
  });

  it("opens work scopes only beside a project, and then nothing else (ADR-0236 D9)", () => {
    const create = { name: "test", tool: "codex", preset: "read_write", channelIds: ["c1"], projectId: "p1", currentPassword: "test" } as const;
    const policy = parseDevAccessPolicy(samples.unconfigured);
    expect(buildCreateDevCredentialBody({ ...create, policy })).toEqual({
      name: "test", tool: "codex", projectId: "p1", scopes: ["dev:identity", ...work], currentPassword: "test",
    });
    // Unknown or closed ceiling, or a guest: refuse here rather than send a wider or an empty body.
    const closed = { ...policy, allowedScopes: ["dev:identity", "dev:work:write"] };
    for (const input of [{ ...create }, { ...create, policy: closed }, { ...create, policy, isGuest: true }]) {
      expect(() => buildCreateDevCredentialBody(input)).toThrow(DevCustomScopesError);
    }
  });
});
