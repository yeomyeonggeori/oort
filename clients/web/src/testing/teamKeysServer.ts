// 계약(#8099, `/v1/provider/keys`)대로 답하는 가짜 서버. jsdom 시험과 실제 브라우저 시험이 함께 쓴다. 제품 경로가 아니다.
// 서버의 사실만 흉내 낸다: 키를 바꾸면 번호가 새로 나오고, 확인에 실패해도 저장되고, 쓰이는 키는 이어받기 스위치가 정한다.

type Json = Record<string, unknown>;
type Status = "ok" | "rejected" | "no_credit" | "unknown";

export interface FakeKey {
  id: string;
  linkPosition: number;
  company: string;
  label: string;
  endpointLabel: string;
  last4: string | null;
  enabled: boolean;
  editable: boolean;
  status: Status;
  reason: string | null;
  statusAtMs: number | null;
  keyExpiresAtMs: number | null;
}

export const KEYS_WS = "00000000-0000-7000-8000-000000000001";
export const KEYS_ME = "00000000-0000-7000-8000-000000000101";

const COMPANY: Record<string, [label: string, address: string]> = {
  anthropic: ["Anthropic (Claude)", "https://api.anthropic.com/v1"],
  openai: ["OpenAI", "https://api.openai.com/v1"],
  openrouter: ["OpenRouter", "https://openrouter.ai/api/v1"],
  xai: ["xAI", "https://api.x.ai/v1"],
};
const MODELS: Record<string, [id: string, label: string, isNew?: boolean][]> = {
  anthropic: [["claude-opus-5-6", "Claude Opus 5.6"], ["claude-sonnet-5-6", "Claude Sonnet 5.6"], ["claude-haiku-5-5", "Claude Haiku 5.5"]],
  openai: [["gpt-5.6", "GPT-5.6", true]],
};

let count = 0;
const uuid = () => `0199cccc-0000-7000-8000-${String(++count).padStart(12, "0")}`;

export function fakeKey(company: string, over: Partial<FakeKey> = {}): FakeKey {
  const [label, endpointLabel] = COMPANY[company] ?? ["llm.example.test", "https://llm.example.test/v1"];
  return {
    id: uuid(), linkPosition: 0, company, label, endpointLabel, last4: "k3Qa", enabled: true, editable: true,
    status: "ok", reason: null, statusAtMs: Date.now() - 3_600_000, keyExpiresAtMs: null, ...over,
  };
}

const AGENTS = [
  { id: "00000000-0000-7000-8000-000000000301", displayName: "코메토", handle: "cometto", brain: "instance_default", agentModel: "team-ai-default", defaultIdentity: true },
  { id: "00000000-0000-7000-8000-000000000302", displayName: "기획 담당", handle: "planner", brain: "team_key", agentModel: "claude-opus-5-6" },
  { id: "00000000-0000-7000-8000-000000000303", displayName: "바깥 담당", handle: "outside", brain: "external", agentModel: "hosted-agent" },
];

export interface KeysServerOptions {
  keys?: FakeKey[];
  relayEnabled?: boolean;
  /** `old`: 이 길을 모르는 서버. `member`: 운영자가 아닌 사람. `broken`: 읽지 못함. `slow`: 답하지 않음. */
  mode?: "operator" | "old" | "member" | "broken" | "slow";
  teamModel?: string | null;
  attention?: Json[];
  /** 저장한 키를 확인한 답. */
  verdict?: () => Status;
  /** 공간이 정해 둔 모델. 있으면 그 밖의 이름을 거절한다. */
  allowed?: string[];
}

export function createKeysServer(options: KeysServerOptions = {}) {
  const state = {
    keys: options.keys ?? [fakeKey("anthropic")],
    relayEnabled: options.relayEnabled ?? false,
    mode: options.mode ?? "operator",
    attention: options.attention ?? [],
    team: { teamAgent: options.teamModel ?? null, summary: "claude-haiku-5-5" as string | null },
    profiles: new Map<string, Json>([
      [AGENTS[0]!.id, { modelSource: "instance_default", modelOnly: false }],
      [AGENTS[1]!.id, { modelSource: "agent", modelPref: "claude-opus-5-6", modelOnly: false }],
    ]),
    /** 다음 한 번만 하는 거절. `길`은 메서드와 끝 낱말이다(「PUT order」). */
    refuse: null as { on: string; status: number; code: string } | null,
    /** 사람이 말을 걸기 전에 오래 걸리는 답을 붙잡아 둔다. */
    hold: null as Promise<void> | null,
  };
  const calls: { method: string; path: string; body: Json | undefined }[] = [];

  const models = () => {
    const out = new Map<string, Json & { keyIds: string[] }>();
    for (const key of state.keys) {
      for (const [id, label, isNew] of key.status === "unknown" ? [] : (MODELS[key.company] ?? [])) {
        const seen = out.get(key.company + id);
        if (seen) seen.keyIds.push(key.id);
        else out.set(key.company + id, { id, label, company: key.company, keyIds: [key.id], isNew: isNew === true, firstSeenAtMs: Date.now() });
      }
    }
    return [...out.values()];
  };
  const inUse = () => {
    const usable = state.keys.filter((key) => key.enabled);
    if (state.relayEnabled) return usable.find((key) => key.status !== "rejected" && key.status !== "no_credit") ?? usable[0];
    const at = positionOf(state.team.teamAgent);
    return usable.find((key) => key.linkPosition === at);
  };
  const positionOf = (model: string | null) => {
    const id = models().find((one) => one.id === model)?.keyIds[0];
    return state.keys.find((key) => key.id === id)?.linkPosition ?? state.keys[0]?.linkPosition ?? 0;
  };
  const list = (changedKeyId?: string): Json => ({
    schema: "momo.provider.keys.v0",
    relayEnabled: state.relayEnabled,
    ...(changedKeyId ? { changedKeyId } : {}),
    keys: state.keys.map((key) => ({ ...key, format: key.company === "anthropic" ? "anthropic" : "openai", inUse: key === inUse(), retryAtMs: null, modelsReadAtMs: Date.now(), modelsPartial: false })),
    models: models(),
    attention: state.attention,
  });
  const defaultAi = (): Json => {
    const row = (model: string | null) => {
      const linkPosition = positionOf(model);
      return { source: "team_link", linkPosition, endpointLabel: state.keys.find((key) => key.linkPosition === linkPosition)?.endpointLabel ?? "", linkResolved: true, modelId: model };
    };
    return { schema: "momo.provider.default_ai.v0", teamAgent: row(state.team.teamAgent), summary: row(state.team.summary) };
  };
  const no = (status: number, code: string): [number, Json] => [status, { error: { code, message: code } }];
  const settled = (company: string, typed: string, over: Partial<FakeKey>): FakeKey =>
    fakeKey(company, { last4: typed.slice(-4), status: options.verdict?.() ?? "ok", statusAtMs: Date.now(), ...over });

  function answer(method: string, path: string, body: Json | undefined): [number, unknown] {
    const refused = state.refuse;
    if (refused && refused.on === `${method} ${path.split("/").at(-1)}`) {
      state.refuse = null;
      return no(refused.status, refused.code);
    }
    const human = { id: KEYS_ME, workspaceId: KEYS_WS, kind: "human", status: "active", displayName: "한지후", handle: "jihu", role: "owner" };
    const row = { channelCount: 0, channelIds: [], capabilities: [], createdAtMs: 1, updatedAtMs: 1 };
    if (path.endsWith("/roster")) {
      return [200, { members: [{ ...human, ...row }, ...AGENTS.map((agent) => ({ workspaceId: KEYS_WS, kind: "agent", status: "active", role: "member", ...row, ...agent }))] }];
    }
    const profileOf = /\/agents\/([^/]+)\/profile$/.exec(path)?.[1];
    if (profileOf) {
      const stored = state.profiles.get(profileOf);
      if (!stored) return no(404, "not_found");
      if (method === "PUT") {
        const pref = body?.modelPref as string | undefined;
        if (pref && options.allowed && !options.allowed.includes(pref)) return [400, { error: { code: "bad_request", message: "modelPref is not in allowed_agent_models" } }];
        for (const key of ["modelSource", "modelOnly"]) if (body?.[key] !== undefined) stored[key] = body[key];
        stored.modelPref = pref;
      }
      return [200, { profile: { agentMemberId: profileOf, workspaceId: KEYS_WS, instructions: "짧게", enabledTools: ["card_suggest"], triggers: { mention: true }, paused: false, version: 2, updatedBy: KEYS_ME, updatedAtMs: 1, ...stored } }];
    }
    if (path.endsWith("/personal-keys")) return [200, { keys: [] }];
    if (path.endsWith("/settings")) return [200, {}];
    if (!path.startsWith("/v1/provider/")) return no(404, "not_found");
    if (state.mode === "member") return no(403, "forbidden");
    const first = state.keys.find((key) => key.linkPosition === 0);
    if (path === "/v1/provider/link") {
      return [200, { schema: "momo.provider_link.v0", configured: first !== undefined, source: "database", mode: "external-hermes", baseUrl: first?.endpointLabel ?? "", endpointLabel: first?.endpointLabel ?? "",
        bearerConfigured: first !== undefined, bearerLast4: first?.last4 ?? undefined, availability: "ready", keyConfigured: first !== undefined, format: "anthropic", diagnostics: [] }];
    }
    if (path === "/v1/provider/link/chain") return [200, { schema: "momo.provider_link.chain.v0", entries: [] }];
    if (path === "/v1/provider/default-ai") {
      for (const at of ["teamAgent", "summary"] as const) if (method === "PUT" && body && at in body) state.team[at] = (body[at] as Json | null)?.modelId as string ?? null;
      return [200, defaultAi()];
    }
    if (!path.startsWith("/v1/provider/keys") || state.mode === "old") return no(404, "not_found");
    if (state.mode === "broken") return no(500, "internal");
    const tail = path.slice("/v1/provider/keys".length).slice(1);
    if (method === "GET") return [200, list()];
    if (method === "POST" && tail === "") {
      const company = body!.company as string;
      const at = [0, 1, 2, 3, 4, 5, 6, 7, 8].find((place) => !state.keys.some((key) => key.linkPosition === place))!;
      const address = body!.baseUrl as string | undefined;
      const key = settled(company, body!.key as string, { linkPosition: at, ...(address ? { endpointLabel: address, label: new URL(address).host } : {}) });
      state.keys = [...state.keys, key];
      return [201, list(key.id)];
    }
    if (tail === "check") {
      if (body?.again) state.keys = state.keys.map((key) => ({ ...key, statusAtMs: Date.now() }));
      return [200, list()];
    }
    if (tail === "order") {
      const ids = body!.keyIds as string[];
      const mine = state.keys.filter((key) => key.editable);
      if (ids.length !== mine.length || ids.some((id) => !mine.some((key) => key.id === id))) return no(409, "provider_key_order_stale");
      state.keys = [...state.keys.filter((key) => !key.editable), ...ids.map((id) => mine.find((key) => key.id === id)!)];
      return [200, list()];
    }
    const key = state.keys.find((one) => one.id === decodeURIComponent(tail));
    if (!key) return no(404, "provider_key_not_found");
    if (method === "DELETE") {
      state.keys = state.keys.filter((one) => one !== key);
      return [200, list()];
    }
    const next = settled(key.company, body!.key as string, { linkPosition: key.linkPosition, endpointLabel: key.endpointLabel, label: key.label });
    state.keys = state.keys.map((one) => (one === key ? next : one));
    return [200, list(next.id)];
  }

  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://oort.test");
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Json) : undefined;
    calls.push({ method, path: url.pathname, body });
    if (state.mode === "slow" && url.pathname.startsWith("/v1/provider/keys")) await new Promise(() => undefined);
    const held = state.hold;
    const [status, reply] = answer(method, url.pathname, body);
    if (held && url.pathname.endsWith("/check")) await held;
    return new Response(JSON.stringify(reply), { status, headers: { "Content-Type": "application/json" } });
  };
  return { state, calls, fetch, sent: (method: string, end: string) => calls.filter((call) => call.method === method && call.path.endsWith(end)) };
}

export type KeysServer = ReturnType<typeof createKeysServer>;
