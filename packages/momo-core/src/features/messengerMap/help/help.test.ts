import { describe, expect, it } from "vitest";
import { NEWS_ALIASES } from "./newsAliases";
import { HELP_TOPICS } from "./helpTopics";
import { listReleaseNotes } from "../../releaseNotes/model";
import { RELEASE_NOTES } from "../../releaseNotes/notes";
import { MESSENGER_MAP_SWITCHES } from "../switches";
import type { MessengerMapDocument, HelpTopicDetails, ReleaseNewsDetails } from "../types";

// ADR-0230 증보 2026-12-30 (#8097): what the map says of the basics and of what is new comes from the code and the
// dictionaries. Each test names the check that, taken away, turns it red.

type Extractor = {
  NEWS_VERSIONS_IN_MAP: number;
  generateMessengerMap(options?: { fileOverrides?: Record<string, string> }): { document: MessengerMapDocument };
};
// A build script, not a module of the package: read by its address on disk, as messengerMap.test.ts does.
const nodeModule = async <T>(name: string): Promise<T> => (await import(/* @vite-ignore */ name)) as T;
const { existsSync } = await nodeModule<{ existsSync(path: string): boolean }>("node:fs");
const { join, resolve } = await nodeModule<Record<"join" | "resolve", (...paths: string[]) => string>>("node:path");
const { pathToFileURL } = await nodeModule<{ pathToFileURL(path: string): { href: string } }>("node:url");
const SCRIPT = "packages/momo-core/scripts/lib/messengerMapExtractor.mjs";
const root = [".", "..", "../..", "../../.."].map((up) => resolve(up)).find((dir) => existsSync(join(dir, SCRIPT)));
if (!root) throw new Error("Cannot locate repository root");
const extractor = await nodeModule<Extractor>(pathToFileURL(join(root, SCRIPT)).href);
const committed = (await import("../generated/messengerMap.json")).default as unknown as MessengerMapDocument;

const CHAT = "packages/momo-core/src/i18n/catalogs/ko-KR/timeline.json";
const words = async (): Promise<Record<string, string>> =>
  ({ ...(await import("../../../i18n/catalogs/ko-KR/timeline.json")).default }) as Record<string, string>;
const entry = (doc: MessengerMapDocument, path: string) => {
  const found = doc.entries.find((e) => e.path === path);
  if (!found) throw new Error(`no ${path}`);
  return found;
};

describe("help topics", () => {
  it("every topic is in the map with a name, a place, its code and two languages", () => {
    expect(HELP_TOPICS.length).toBeGreaterThanOrEqual(20);
    for (const topic of HELP_TOPICS) {
      const d = entry(committed, `help/${topic.id}`).details as HelpTopicDetails;
      expect(topic.evidence.length, topic.id).toBeGreaterThan(0);
      expect(d.ko.desktop ?? d.ko.phone, topic.id).toBeTruthy();
      expect(d.en.desktop === null, topic.id).toBe(d.ko.desktop === null);
      expect(d.en.phone === null, topic.id).toBe(d.ko.phone === null);
      expect(JSON.stringify(d), topic.id).not.toContain("{{");
      for (const name of topic.requires) expect(MESSENGER_MAP_SWITCHES).toContain(name);
    }
  });

  it("a button's name is read from the dictionary: renamed there, renamed here; gone there, no map", async () => {
    const renamed = await words();
    renamed["timeline.actions.reply"] = "이어 쓰기";
    const doc = extractor.generateMessengerMap({ fileOverrides: { [CHAT]: JSON.stringify(renamed) } }).document;
    expect((entry(doc, "help/reply").details as HelpTopicDetails).ko.desktop).toContain("「이어 쓰기」");
    const gone = await words();
    delete gone["timeline.actions.reply"];
    expect(() => extractor.generateMessengerMap({ fileOverrides: { [CHAT]: JSON.stringify(gone) } })).toThrow(
      /has no text for timeline.actions.reply/,
    );
  });

  it("a word that is too short, or said twice in one topic, would find anything or nothing", () => {
    const bare = (word: string) => word.toLowerCase().replaceAll(/[^\p{L}\p{N}@]/gu, "");
    for (const list of [NEWS_ALIASES, ...HELP_TOPICS.flatMap((t) => [t.aliases.ko, t.aliases.en])]) {
      for (const word of list) {
        // 「짤」 is the one word of one letter people use; it stands because nothing else holds it.
        if (word !== "짤") expect(bare(word).length, word).toBeGreaterThanOrEqual(2);
      }
      expect(new Set(list).size).toBe(list.length);
    }
  });
});

describe("release news", () => {
  it("the newest versions are pages, in the words the apps show, with what they lean on", () => {
    const newest = listReleaseNotes(RELEASE_NOTES).slice(0, extractor.NEWS_VERSIONS_IN_MAP);
    expect(committed.entries.filter((e) => e.category === "news").map((e) => e.id).sort()).toEqual(
      newest.map((n) => n.version).sort(),
    );
    for (const note of newest) {
      const d = entry(committed, `news/${note.version}`).details as ReleaseNewsDetails;
      expect(d.items.length).toBe(note.items.length);
      expect(d.items.map((i) => i.requires)).toEqual(note.items.map((i) => i.requires ?? []));
    }
    const bring = (entry(committed, "news/0.1.55").details as ReleaseNewsDetails).items.find((i) =>
      i.title.includes("비서"),
    );
    expect(bring?.requires).toEqual(["agentInvites"]);
  });

  it("an item whose text says the server has to turn it on names the switch, or there is no map", async () => {
    const file = "packages/momo-core/src/i18n/catalogs/ko-KR/releaseNotes.json";
    const notes = { ...(await import("../../../i18n/catalogs/ko-KR/releaseNotes.json")).default } as Record<string, string>;
    notes["releaseNotes.v0155.askByVoiceTryIt"] = "마이크를 눌러 보세요. 서버에서 켜 두어야 보여요.";
    expect(() => extractor.generateMessengerMap({ fileOverrides: { [file]: JSON.stringify(notes) } })).toThrow(
      /askByVoice: the text names a server setting/,
    );
  });
});
