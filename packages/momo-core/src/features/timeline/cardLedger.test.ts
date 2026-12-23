import { expect, expectTypeOf, it } from "vitest";
import { TIMELINE_CARD_LEDGER, type TimelineCardKind } from "./cardLedger";

// Read repository sources in Vitest only, as in channels/model.test.ts.
const nodeModule = (name: string) => import(/* @vite-ignore */ name) as Promise<{
  readFileSync(path: URL, encoding: "utf8"): string;
}>;
const { readFileSync } = await nodeModule("node:fs");
// eslint-disable-next-line no-restricted-syntax
const root = new URL("../../../../../", (import.meta as unknown as { url: string }).url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

function rustArray(source: string, constant: string): string {
  const body = source.match(new RegExp(`\\bconst ${constant}: [^=]+?=\\s*&?\\[([\\s\\S]*?)^\\s*\\];`, "m"))?.[1];
  if (body === undefined) throw new Error(`Cannot read Rust array ${constant}`);
  return body.replace(/\/\/[^\n]*/g, "");
}

function rustString(token: string, source: string): string {
  const literal = token.match(/^"([^"]+)"$/)?.[1];
  if (literal !== undefined) return literal;
  const value = source.match(new RegExp(`\\bconst ${token}: &str =\\s*"([^"]+)";`))?.[1];
  if (value === undefined) throw new Error(`Cannot resolve Rust string ${token}`);
  return value;
}

function registryIds(path: string, constant: string, entry: string): string[] {
  const source = read(path);
  const entries = rustArray(source, constant).split(new RegExp(`\\b${entry}\\s*\\{`)).slice(1);
  expect(entries.length, constant).toBeGreaterThan(0);
  return entries.map((entrySource) => {
    const id = entrySource.match(/^\s*id:\s*([^,]+),/)?.[1];
    if (id === undefined) throw new Error(`Cannot read an id in ${constant}`);
    return rustString(id.trim(), source);
  });
}

const { cards, otherServerOnlyPropsKinds } = TIMELINE_CARD_LEDGER;
const agentSource = "server-rust/crates/momo-agent/src/";

it("lists every core timeline card kind once in the components ledger", () => {
  expectTypeOf<keyof typeof cards>().toEqualTypeOf<TimelineCardKind>();
  const section = read("docs/design-system/components.md").split(/^## 카드\s*$/m)[1];
  const table = section?.split(/^#{2,3} /m)[0] ?? "";
  const documentedRows = table.split(/\r?\n/).filter((line) => line.startsWith("| `"));
  const ledgerRows = Object.entries(cards).map(([kind, { writer, web, phone }]) => {
    const author = writer === "server" ? "서버만" : "에이전트 제안";
    return `| \`${kind}\` | ${author} | \`${web}\` | \`${phone}\` |`;
  });
  expect(documentedRows.sort()).toEqual(ledgerRows.sort());
});

it("matches every server-only props.kind reserved in Rust", () => {
  const aliases: Readonly<Record<string, string>> = {
    "momo_agent::approval::LOGIN_HANDOFF_PROPS_KIND": `${agentSource}approval.rs`,
    "momo_messaging::invite_link::PROPS_KIND": "server-rust/crates/momo-messaging/src/invite_link.rs",
    "momo_messaging::DM_SYSTEM_KIND_AGENT_MEMBERSHIP": "server-rust/crates/momo-messaging/src/dm.rs",
    "momo_messaging::DM_SYSTEM_KIND_GROUP_CREATED": "server-rust/crates/momo-messaging/src/dm.rs",
    "momo_messaging::DM_SYSTEM_KIND_MEMBER_LEFT": "server-rust/crates/momo-messaging/src/dm.rs",
    "momo_messaging::DM_SYSTEM_KIND_RENAMED": "server-rust/crates/momo-messaging/src/dm.rs",
    "momo_messaging::DM_SYSTEM_KIND_AGENT_INVITED": "server-rust/crates/momo-messaging/src/dm.rs",
    "crate::routes::agent_runs::CANCEL_PROPS_KIND": "server-rust/bins/momo-server/src/routes/agent_runs.rs",
    "momo_t3::work_notice::PROPS_KIND": "server-rust/crates/momo-t3/src/work_notice.rs",
    "momo_agent::HOSTED_SKIP_NOTICE_KIND": `${agentSource}hosted_notice.rs`,
    "momo_agent::app_icon::CARD_KIND": `${agentSource}app_icon.rs`,
    "momo_messaging::huddle::HUDDLE_RECORD_KIND": "server-rust/crates/momo-messaging/src/huddle.rs",
    "momo_webhook::EVENT_SUBSCRIPTION_CHANNEL_NOTICE_KIND": "server-rust/crates/momo-webhook/src/subscriptions.rs",
    "momo_webhook::WEBHOOK_SETTINGS_NOTICE_KIND": "server-rust/crates/momo-webhook/src/installations.rs",
  };
  const messages = read("server-rust/bins/momo-server/src/routes/messages.rs");
  const reservedKinds = rustArray(messages, "SERVER_ONLY_PROPS_KINDS")
    .trim()
    .replace(/,$/, "")
    .split(",")
    .map((entry) => {
      const token = entry.trim();
      const path = aliases[token];
      return path === undefined ? rustString(token, messages) : rustString(token.split("::").at(-1)!, read(path));
    });
  const cardKinds = Object.values(cards).flatMap((entry) =>
    entry.writer === "server" && "serverOnlyPropsKinds" in entry ? entry.serverOnlyPropsKinds : [],
  );
  expect([...cardKinds, ...otherServerOnlyPropsKinds].sort()).toEqual(reservedKinds.sort());
});

it("uses only registered action and suggestion ids for card buttons", () => {
  const registries = {
    serverAction: new Set(registryIds(`${agentSource}actions.rs`, "ACTIONS", "WorkspaceAction")),
    suggestionCommand: new Set(registryIds(`${agentSource}card_suggest.rs`, "SUGGESTABLE_COMMANDS", "SuggestableCommand")),
  };
  for (const [kind, entry] of Object.entries(cards)) {
    for (const { registry, id } of entry.buttons) {
      expect(registries[registry].has(id), `${kind} → ${id}`).toBe(true);
    }
    if (entry.writer === "agent_suggestion") {
      expect(entry.buttons.map(({ registry, id }) => [registry, id])).toEqual([["suggestionCommand", kind]]);
    }
  }
  // These two surfaces can see any workspace action on their approval record.
  const actionIds = [...registries.serverAction].sort();
  for (const kind of ["approval", "request_bundle"] as const) {
    expect(cards[kind].buttons.map(({ id }) => id).sort(), kind).toEqual(actionIds);
  }
});
